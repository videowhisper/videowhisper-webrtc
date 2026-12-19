// VideoWhisper Room Management Module for VideoWhisper Server
// Provides support for unlimited rooms with handling of participants, streams, and messaging

/**
 * Room Module
 * 
 * This module manages rooms for real-time communication, supporting:
 * - Multiple participants in rooms (for video conferencing)
 * - Multiple streams per room (WebRTC, RTMP, HLS, etc.)
 * - Room messaging (chat)
 * - Room actions (kick, private call, etc.)
 * 
 * Room structure maintains both server-side data and client-facing data:
 * Server structures:
 * - sockets: Socket connections of room participants
 * - channels: Stream channels used in this room
 * - params: Room parameters (not visible to clients)
 * 
 * Client-facing structures:
 * - participants: User information visible to other clients
 * - streams: Stream information available to clients
 * - messages: Chat history
 * - meta: Room parameters visible to clients
 * 
 * Server handles calls from clients:
  * - roomJoin({roomName}) : Join a room
  * - roomLeave({roomName}) : Leave a room
  * - roomPublish({roomName, streamId, parameters}) : Publish a stream to the room
  * - roomUnpublish({roomName, streamId}) : Unpublish a stream from the room
  * - roomMessage({roomName, message}) : Send a message to the room
  * - roomAction({roomName, action}) : Perform an action in the room (kick, private call, etc.)
  * 
  * Clients receives update from server:
  * - roomUpdate({roomName, update}) : Receive updates about the room state  * 
 */
const { participantLimit } = require('./stream-properties.cjs');
module.exports = function(io, webrtcModule, connections, channels, stats, DEVMODE, privateCalls, getPlan = () => ({})) {
  // Rooms state management
  let rooms = {};
  let matchQueues = {};
  
  //settings
  const maxMessageHistory = 100; // Max messages to keep in history
  const maxMessageJoin = 10; // Max previous messages for new participants
  const participantPatchFields = new Set([
    'displayName',
    'role',
    'mic',
    'camera',
    'hand',
    'screen',
    'speaking',
    'lastActiveAt',
    'connectionQuality',
  ]);
  const moderationActions = new Set([
    'muteAll',
    'requestMute',
    'removeParticipant',
    'spotlight',
    'lockRoom',
    'unlockRoom',
    'recordingState',
  ]);

  const defaultPermissions = (role = 'guest') => ({
    canPublishAudio: true,
    canPublishVideo: true,
    canShareScreen: true,
    canChat: true,
    canModerate: role === 'host' || role === 'cohost',
    canRecord: role === 'host' || role === 'cohost',
  });

  const sanitizeParticipantPatch = (patch = {}) => {
    const safe = {};
    Object.keys(patch || {}).forEach((key) => {
      if (participantPatchFields.has(key)) safe[key] = patch[key];
    });
    return safe;
  };

  const publicRoomState = (room, messageLimit = maxMessageJoin) => ({
    participants: room.participants,
    streams: room.streams,
    messages: room.messages.slice(-messageLimit),
    meta: room.meta,
  });

  const participantHasPermission = (participant, permission) => {
    if (!participant) return false;
    if (participant.role === 'host' || participant.role === 'cohost') return true;
    return !!participant.permissions?.[permission];
  };

  const emitRoomState = (socket, roomName, type = 'roomState') => {
    const room = rooms[roomName];
    if (!room) return false;

    updateRoomMeta(room);
    socket.emit('roomUpdate', {
      room: roomName,
      type,
      ...publicRoomState(room),
    });
    return true;
  };

  const updateRoomMeta = (room) => {
    if (!room) return;

    const participantCount = Object.keys(room.participants || {}).length;
    const configured = Number(room.params?.maxParticipants || room.initialMax || 0);
    let limit = configured > 0 ? configured : Infinity;
    for (const member of Object.values(room.sockets)) limit = Math.min(limit, participantLimit(getPlan(member.account)));
    const maxParticipants = Number.isFinite(limit) ? limit : 0;

    room.meta = {
      ...room.meta,
      participantCount,
      maxParticipants,
      availableSlots: maxParticipants > 0 ? Math.max(maxParticipants - participantCount, 0) : null,
      occupied: maxParticipants > 0 ? participantCount >= maxParticipants : participantCount > 0,
    };
  };

  const generateRoomName = (prefix = 'Call') => (
    `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  );

  const removeSocketFromQueue = (queueName, socketId) => {
    const queue = matchQueues[queueName];
    if (!queue) return false;

    const nextQueue = queue.filter((entry) => entry.socket.id !== socketId);
    const removed = nextQueue.length !== queue.length;

    if (nextQueue.length > 0) {
      matchQueues[queueName] = nextQueue;
    } else {
      delete matchQueues[queueName];
    }

    return removed;
  };

  const removeSocketFromAllQueues = (socketId) => {
    Object.keys(matchQueues).forEach((queueName) => {
      removeSocketFromQueue(queueName, socketId);
    });
  };

  const hasValue = (value) => value !== undefined && value !== null && value !== '';

  const valuesMatch = (left, right) => {
    if (!hasValue(left) || !hasValue(right)) return true;
    return String(left).trim().toLowerCase() === String(right).trim().toLowerCase();
  };

  const getFilterValue = (entry, key) => {
    if (!entry || !entry.filters || !key) return '';
    return entry.filters[key] ?? '';
  };

  const normalizeFilterDefinitions = (definitions = []) => {
    const seen = new Set();

    return definitions.filter(Boolean).reduce((result, definition) => {
      const key = definition.key || definition.label;
      if (!key || seen.has(key)) return result;
      seen.add(key);
      result.push({
        ...definition,
        key,
      });
      return result;
    }, []);
  };

  const filtersCompatible = (entryA, entryB) => {
    const definitions = normalizeFilterDefinitions([
      ...(entryA?.definitions || []),
      ...(entryB?.definitions || []),
    ]);

    return definitions.every((definition) => {
      const key = definition.key;
      const mirrorKey = definition.mirror;
      const aValue = getFilterValue(entryA, key);
      const bValue = getFilterValue(entryB, key);

      if (mirrorKey) {
        const aMirror = getFilterValue(entryA, mirrorKey);
        const bMirror = getFilterValue(entryB, mirrorKey);
        return valuesMatch(aValue, bMirror) && valuesMatch(bValue, aMirror);
      }

      return valuesMatch(aValue, bValue);
    });
  };

  const queueMatchStatus = (queueName) => {
    const queue = matchQueues[queueName] || [];
    queue.forEach((entry) => {
      entry.socket.emit('matchStatus', {
        queue: queueName,
        queued: true,
        waiting: queue.length,
      });
    });
  };

  const queueForMatch = (socket, payload = {}) => {
    const queueName = payload.queue || 'default';
    const queue = matchQueues[queueName] || [];
    const roomPrefix = payload.roomPrefix || 'Call';

    removeSocketFromQueue(queueName, socket.id);

    const entry = {
      socket,
      user: socket.user || socket.id,
      queuedAt: Date.now(),
      filters: payload.filters || {},
      definitions: normalizeFilterDefinitions(payload.definitions || []),
      roomPrefix,
      roomOptions: {
        maxParticipants: 2,
        privateRoom: true,
        view: payload.view || 'RandomChat',
        ...(payload.roomOptions || {}),
      },
    };

    const matchIndex = queue.findIndex((candidate) => (
      candidate.socket.id !== socket.id && filtersCompatible(entry, candidate)
    ));

    if (matchIndex >= 0) {
      const match = queue[matchIndex];
      const room = generateRoomName(entry.roomPrefix || match.roomPrefix || roomPrefix);

      queue.splice(matchIndex, 1);
      if (queue.length > 0) {
        matchQueues[queueName] = queue;
      } else {
        delete matchQueues[queueName];
      }

      const roomOptions = {
        ...match.roomOptions,
        ...entry.roomOptions,
      };

      socket.emit('matchFound', {
        queue: queueName,
        room,
        peer: { user: match.user },
        roomOptions,
      });
      match.socket.emit('matchFound', {
        queue: queueName,
        room,
        peer: { user: entry.user },
        roomOptions,
      });

      queueMatchStatus(queueName);
      return true;
    }

    matchQueues[queueName] = [...queue, entry];

    socket.emit('matchStatus', {
      queue: queueName,
      queued: true,
      waiting: matchQueues[queueName].length,
    });

    queueMatchStatus(queueName);
    return false;
  };

  const leaveMatchQueue = (socket, queueName = null) => {
    let removed = false;

    if (queueName) {
      removed = removeSocketFromQueue(queueName, socket.id) || removed;
      queueMatchStatus(queueName);
    } else {
      Object.keys(matchQueues).forEach((name) => {
        removed = removeSocketFromQueue(name, socket.id) || removed;
        queueMatchStatus(name);
      });
    }

    socket.emit('matchStatus', {
      queue: queueName || 'default',
      queued: false,
      waiting: 0,
    });

    return removed;
  };

  // Check if user is a participant in a room
  const isRoomParticipant = (socket, roomName) => {
    if (privateCalls && !privateCalls.allow(socket, roomName, 'room')) return false;
    if (!rooms[roomName] || !rooms[roomName].sockets[socket.id]) {
      socket.emit("roomUpdate", {
        room: roomName,
        error: "You are not a participant in this room"
      });
      return false;
    }
    return true;
  };

  // get room (new or existing)
  
  const roomGet = (roomName, params = {}) => {
    if (!rooms[roomName]) {
      if (DEVMODE) console.log(`Creating new room: ${roomName}`);
      
      // Create room with both server structures and client-facing structures
      rooms[roomName] = {
        name: roomName,
        
        // Server-side structures (not exposed directly to clients)
        sockets: {},      // Map of socketId to socket object for broadcasting
        channels: {},     // Map of channelId to usage info (tracks which streams use which channels)
        
        // Client-facing structures (exposed to clients via roomUpdate)
        participants: {}, // Map of socketId to participant info (visible to other clients)
        streams: {},      // Streams published in this room
        messages: [],     // Chat history
        createdAt: Date.now(),
        
        // Room configuration - split into server params and client-visible meta
        params: params,   // Server-side configuration parameters (not shared with clients)
        initialMax: params.meta?.maxParticipants,
        meta: {}          // Client-visible metadata derived from params
      };
      
      // Initialize client-visible metadata from params if provided
      if (params.meta) {
        rooms[roomName].meta = {...params.meta};
        delete params.meta; // Remove from server params to avoid duplication
      }
      
      // Extract allowUsers, allowBroadcasters, and view if provided in params
      if (params.allowUsers) rooms[roomName].meta.allowUsers = params.allowUsers;
      if (params.allowBroadcasters) rooms[roomName].meta.allowBroadcasters = params.allowBroadcasters;
      if (params.view) rooms[roomName].meta.view = params.view;
      if (params.maxParticipants) rooms[roomName].meta.maxParticipants = Number(params.maxParticipants) || 0;
      if (params.privateRoom !== undefined) rooms[roomName].meta.privateRoom = !!params.privateRoom;
    }

    updateRoomMeta(rooms[roomName]);
    
    return rooms[roomName];
  };

  // Get user info for participants (client-facing)
  const getUserInfo = (socket, options = {}, participantCount = 0) => {
    const participantOptions = options.participant || {};
    const role = participantOptions.role || options.role || (participantCount === 0 ? 'host' : 'guest');
    const permissions = {
      ...defaultPermissions(role),
      ...(options.permissions || {}),
      ...(participantOptions.permissions || {}),
    };

    // Return participant info (only public data)
    return {
      id: socket.id,
      name: socket.user,
      displayName: participantOptions.displayName || options.displayName || socket.user,
      role,
      mic: participantOptions.mic !== undefined ? !!participantOptions.mic : true,
      camera: participantOptions.camera !== undefined ? !!participantOptions.camera : true,
      hand: !!participantOptions.hand,
      screen: !!participantOptions.screen,
      speaking: !!participantOptions.speaking,
      connectionQuality: participantOptions.connectionQuality || 'unknown',
      permissions,
      joinedAt: Date.now(),
      lastActiveAt: Date.now(),
    };
  };

  // Send room update to all participants
  const broadcastRoomUpdate = (roomName, data) => {
    const room = rooms[roomName];
    if (!room) return;

    updateRoomMeta(room);

    // include common data
    data.room = roomName; // Include room name in the update
    data.timestamp = Date.now(); // Add timestamp to the update
    data.meta = {
      ...room.meta,
      ...(data.meta || {})
    };

    if (DEVMODE) console.log(`Broadcasting room update for ${roomName}`, data);

    // Send to all participants in the room using Socket.IO's room broadcast mechanism
    io.to(roomName).emit("roomUpdate", data);
  };

  // Join a room
  const roomJoin = (socket, roomName, options = {}) => {
    if (privateCalls && !privateCalls.allow(socket, roomName, 'room')) {
      socket.emit('roomUpdate', { room: roomName, type: 'roomLocked', error: 'Private call access denied.' });
      return false;
    }
    if (privateCalls?.isProtected(roomName)) options = {
      maxParticipants: 2, privateRoom: true, participant: { mic: options?.participant?.mic === true, camera: options?.participant?.camera === true },
    };
    // Authentication already verified in server.js before setting up handlers
    
    // Create room if it doesn't exist
    const room = roomGet(roomName, options);

    updateRoomMeta(room);

    const ceiling = Math.min(room.meta.maxParticipants || Infinity, participantLimit(getPlan(socket.account)));
    const maxParticipants = Number.isFinite(ceiling) ? ceiling : 0;
    const participantCount = Object.keys(room.participants || {}).length;

    if (!room.sockets[socket.id] && room.meta?.locked && !options.bypassLock) {
      socket.emit("roomUpdate", {
        room: roomName,
        error: `Room ${roomName} is locked.`,
        type: "roomLocked",
        meta: room.meta,
      });
      return false;
    }

    if (!room.sockets[socket.id] && maxParticipants > 0 && participantCount >= maxParticipants) {
      const roomError = room.meta?.privateRoom
        ? `Room ${roomName} is currently full. Please retry after another participant leaves.`
        : `Room ${roomName} has reached its participant limit.`;

      socket.emit("roomUpdate", {
        room: roomName,
        error: roomError,
        type: "roomFull",
        meta: {
          ...room.meta,
          participantCount,
          maxParticipants,
          availableSlots: 0,
          occupied: true,
        }
      });

      return false;
    }
    
    // Add user as participant if not already in the room
    if (!room.sockets[socket.id]) {
      // Get user information for client-facing participant data
      const participantInfo = getUserInfo(socket, options, participantCount);
      
      // Store socket for broadcasting and participant info for clients
      room.sockets[socket.id] = socket;  // Store actual socket object for broadcasting
      room.participants[socket.id] = participantInfo;  // Client-facing data (only includes name and join time)
      updateRoomMeta(room);
      
      // Join socket to the room
      socket.join(roomName);
      
      if (DEVMODE) console.log(`User ${socket.user} joined room: ${roomName}`);

      //limit to maximum 10 previous messages for new participants
      const messages = room.messages.slice(-maxMessageJoin);

      // Send public room data to the new participant
      socket.emit("roomUpdate", {
        room: roomName,
        ...publicRoomState(room),
        messages,
        type: "roomJoin"
      });
      
      // Notify other participants about the new join
      broadcastRoomUpdate(roomName, {participantJoin: participantInfo} );
      
      // Subscribe the user to all streams in the room (except their own)
      Object.keys(room.streams).forEach(streamId => {
        const stream = room.streams[streamId];
        // Skip if this is user's own stream
        if (stream.socketId !== socket.id) {
          // Subscribe based on the stream type
          if (stream.type === 'webrtc') {
            // Create subscription using WebRTC module
            webrtcModule.subscribeToChannel(socket, stream.channel);
          }
          // Handle other stream types in the future (RTMP, HLS, etc.)
        }
      });
      
      return true;
    }
    
    return false;
  };

  const roomParticipantUpdate = (socket, roomName, patch = {}) => {
    if (!isRoomParticipant(socket, roomName)) return false;

    const room = rooms[roomName];
    const current = room.participants[socket.id];
    const safePatch = sanitizeParticipantPatch(patch);

    room.participants[socket.id] = {
      ...current,
      ...safePatch,
      id: socket.id,
      name: current.name,
      updatedAt: Date.now(),
      lastActiveAt: Date.now(),
    };

    broadcastRoomUpdate(roomName, {
      participantUpdate: {
        id: socket.id,
        participant: room.participants[socket.id],
      },
      participants: room.participants,
    });

    return true;
  };

  const roomAction = (socket, roomName, action, target = null, payload = {}) => {
    if (privateCalls?.isProtected(roomName)) return false;
    if (!isRoomParticipant(socket, roomName)) return false;
    if (!action) return false;

    const room = rooms[roomName];
    const actor = room.participants[socket.id];
    const needsModeration = moderationActions.has(action);

    if (needsModeration && !participantHasPermission(actor, 'canModerate')) {
      socket.emit("roomUpdate", {
        room: roomName,
        type: "actionDenied",
        error: `Action ${action} requires moderator permissions.`,
      });
      return false;
    }

    const event = {
      action,
      from: socket.id,
      fromUser: socket.user,
      target,
      payload: payload || {},
      timestamp: Date.now(),
    };

    if (action === 'raiseHand' || action === 'lowerHand') {
      return roomParticipantUpdate(socket, roomName, { hand: action === 'raiseHand' });
    }

    if (action === 'muteSelf') {
      return roomParticipantUpdate(socket, roomName, { mic: false });
    }

    if (action === 'reaction') {
      broadcastRoomUpdate(roomName, { roomAction: event });
      return true;
    }

    if (action === 'muteAll') {
      Object.keys(room.participants).forEach((socketId) => {
        if (socketId !== socket.id) {
          room.participants[socketId].mic = false;
          room.participants[socketId].updatedAt = Date.now();
        }
      });
      broadcastRoomUpdate(roomName, { roomAction: event, participants: room.participants });
      return true;
    }

    if (action === 'requestMute' && target && room.sockets[target]) {
      room.sockets[target].emit('roomUpdate', { room: roomName, roomAction: event, type: 'muteRequested' });
      broadcastRoomUpdate(roomName, { roomAction: event });
      return true;
    }

    if (action === 'removeParticipant' && target && room.sockets[target]) {
      room.sockets[target].emit('roomUpdate', { room: roomName, roomAction: event, type: 'removedFromRoom' });
      roomLeave(room.sockets[target], roomName);
      broadcastRoomUpdate(roomName, { roomAction: event });
      return true;
    }

    if (action === 'spotlight') {
      room.meta.spotlighted = target || null;
      broadcastRoomUpdate(roomName, { roomAction: event, meta: room.meta });
      return true;
    }

    if (action === 'lockRoom' || action === 'unlockRoom') {
      room.meta.locked = action === 'lockRoom';
      broadcastRoomUpdate(roomName, { roomAction: event, meta: room.meta });
      return true;
    }

    if (action === 'recordingState') {
      room.meta.recording = !!payload.recording;
      broadcastRoomUpdate(roomName, { roomAction: event, meta: room.meta });
      return true;
    }

    broadcastRoomUpdate(roomName, { roomAction: event });
    return true;
  };

  // Leave a room
  const roomLeave = (socket, roomName) => {
    // Authentication already verified in server.js before setting up handlers
    if (!isRoomParticipant(socket, roomName)) return false;
    
    const room = rooms[roomName];
    const participant = room.participants[socket.id];
    
    // Remove user's streams from the room
    const userStreams = Object.keys(room.streams).filter(
      streamId => room.streams[streamId].socketId === socket.id
    );
    
    userStreams.forEach(streamId => {
      // Handle stream removal based on type
      const stream = room.streams[streamId];
      
      // Remove stream from room
      delete room.streams[streamId];
      
      // Notify participants about stream removal
      broadcastRoomUpdate(roomName, { "streamRemove": streamId } );
      
      // Handle channel cleanup - only remove the channel if it's not used in any other room
      if (stream.type === 'webrtc') {
        // Remove this room from the channel's room list
        if (room.channels[stream.channel]) {
          delete room.channels[stream.channel];
          
          // Check if this channel is used in any other room
          const channelInUse = Object.keys(rooms).some(otherRoomName => {
            const otherRoom = rooms[otherRoomName];
            return otherRoomName !== roomName && otherRoom.channels && otherRoom.channels[stream.channel];
          });
          
          // If channel is not used anywhere else, request unpublish from WebRTC module
          if (!channelInUse) {
            for (const member of Object.values(room.sockets)) webrtcModule.unsubscribe?.(member, member.user, stream.channel);
            webrtcModule.unpublish(socket, socket.user, stream.channel);
          }
        }
      }
      // Handle other stream types in the future (RTMP, HLS, etc.)
    });
    
    // A client may leave while its signaling socket remains connected.
    for (const stream of Object.values(room.streams)) {
      if (stream.type !== 'webrtc') continue;
      const shared = Object.values(rooms).some(other =>
        other !== room && other.sockets[socket.id] && other.channels[stream.channel]);
      if (!shared) webrtcModule.unsubscribe?.(socket, socket.user, stream.channel);
    }
    // Remove participant from both server and client structures
    delete room.sockets[socket.id];
    delete room.participants[socket.id];
    updateRoomMeta(room);
    
    // Leave socket room
    socket.leave(roomName);
    
    if (DEVMODE) console.log(`User ${socket.user} left room: ${roomName}`);
    
    // Notify others about participant leaving
    broadcastRoomUpdate(roomName, { "participantLeft": participant } );
    
    // If room is now empty, remove it
    if (Object.keys(room.sockets).length === 0) {
      roomRemove(roomName);
    }
    
    return true;
  };

  // Remove a room entirely
  const roomRemove = (roomName) => {
    if (rooms[roomName]) {
      if (DEVMODE) console.log(`Removing empty room: ${roomName}`);
      delete rooms[roomName];
      return true;
    }
    return false;
  };

  // Publish a stream to a room
  const roomPublish = (socket, roomName, streamId, parameters) => {
    // Authentication already verified in server.js before setting up handlers
    if (!isRoomParticipant(socket, roomName)) return false;
    if (typeof streamId !== 'string') return false;
    if (privateCalls?.isProtected(roomName) && streamId !== roomName + ':' + socket.user) return false;
    if (privateCalls?.isProtected(streamId) && streamId !== roomName + ':' + socket.user) return false;

    const room = rooms[roomName];

    // Check if stream already exists
    if (room.streams[streamId]) {
      const existingStream = room.streams[streamId];
      if (DEVMODE) console.warn(`Stream ${streamId} already published in room ${roomName}. Replacing stale stream binding.`);

      delete room.streams[streamId];
      broadcastRoomUpdate(roomName, { "streamRemove": streamId });

      if (existingStream.type === 'webrtc' && existingStream.channel && room.channels[existingStream.channel]) {
        room.channels[existingStream.channel].users--;
        if (room.channels[existingStream.channel].users <= 0) {
          delete room.channels[existingStream.channel];
        }
      }
    }

    // TODO: Add permission checks (e.g., based on room.meta.allowBroadcasters)

    // Validate parameters (basic check)
    if (!parameters || typeof parameters !== 'object') {
      socket.emit("roomUpdate", {
        room: roomName,
        error: "Invalid stream parameters for publishing."
      });
      return false;
    }

    // Add stream information to the room
    const streamInfo = {
      ...parameters,
      kind: parameters.kind || 'camera',
      label: parameters.label || parameters.kind || 'camera',
      mutedAudio: !!parameters.mutedAudio,
      mutedVideo: !!parameters.mutedVideo,
      streamId: streamId,
      socketId: socket.id,
      user: socket.user,
      publishedAt: Date.now()
    };

    // If it's a WebRTC stream, call the WebRTC module to handle publishing
    if (parameters.type === 'webrtc') {
      // The channel name for WebRTC module is the streamId itself in this context
      const channel = streamId;
      streamInfo.channel = channel; // Store the WebRTC channel name

      // Call webrtcModule.publish - this emits the 'publish' event handled within webrtc.js
      const published = webrtcModule.publish(socket, socket.user, channel, parameters);

      if (!published) {
        // webrtcModule.publish itself doesn't usually fail unless parameters are missing,
        // actual failure (e.g., plan limits) is handled by the 'publishError' event.
        // We might log this, but the client will get publishError if applicable.
        if (DEVMODE) console.warn(`webrtcModule.publish call initiated for ${streamId} in room ${roomName}, but returned false (check parameters).`);
        // Don't add to room.streams if the initial call fails
        return false;
      }

      // Track channel usage within the room (server-side)
      if (!room.channels[channel]) room.channels[channel] = { users: 0 };
      room.channels[channel].users++; // Increment user count for this channel in this room

    } else {
      // Handle other stream types (e.g., RTMP) in the future
      console.warn(`Unsupported stream type for publishing in room: ${parameters.type}`);
      return false;
    }

    // Store the stream info in the room's state
    room.streams[streamId] = streamInfo;

    if (DEVMODE) console.log(`User ${socket.user} published ${parameters.type} stream ${streamId} in room ${roomName}`);

    // Notify other participants about the new stream
    broadcastRoomUpdate(roomName, { "streamNew": streamInfo } );

    // Existing participants need to subscribe to newly published streams too.
    if (parameters.type === 'webrtc') {
      Object.values(room.sockets).forEach((participantSocket) => {
        if (!participantSocket || participantSocket.id === socket.id) return;
        webrtcModule.subscribeToChannel(participantSocket, streamInfo.channel);
      });
    }

    return true;
  };

  // Unpublish a stream from a room
  const roomUnpublish = (socket, roomName, streamId) => {
    if (!isRoomParticipant(socket, roomName)) return false;

    const room = rooms[roomName];
    const stream = room.streams[streamId];

    // Check if stream exists and belongs to the user
    if (!stream || stream.socketId !== socket.id) {
      if (DEVMODE) console.warn(`Stream ${streamId} not found or does not belong to user ${socket.user} in room ${roomName}.`);
      return false;
    }

    // Remove stream from room state
    delete room.streams[streamId];

    // Notify participants
    broadcastRoomUpdate(roomName, { "streamRemove": streamId });

    // Handle WebRTC unpublishing
    if (stream.type === 'webrtc' && stream.channel) {
      const channel = stream.channel;

      // Decrement channel usage count for this room
      if (room.channels[channel]) {
        room.channels[channel].users--;
        if (room.channels[channel].users <= 0) {
          delete room.channels[channel]; // Remove channel tracking if no longer used in this room
        }
      }

      // Check if the channel is used in any OTHER room
      const channelInUseElsewhere = Object.keys(rooms).some(otherRoomName => {
        const otherRoom = rooms[otherRoomName];
        return otherRoomName !== roomName && otherRoom.channels && otherRoom.channels[channel];
      });

      // If channel is not used anywhere else, request unpublish from WebRTC module
      if (!channelInUseElsewhere) {
        for (const member of Object.values(room.sockets)) webrtcModule.unsubscribe?.(member, member.user, channel);
        webrtcModule.unpublish(socket, socket.user, channel);
      } else {
        if (DEVMODE) console.log(`Channel ${channel} still in use in other rooms, not unpublishing from webrtcModule.`);
      }
    }

    if (DEVMODE) console.log(`User ${socket.user} unpublished stream ${streamId} from room ${roomName}`);

    return true;
  };

  // Add message to room chat
  const roomMessage = (socket, roomName, message) => {
    if (!isRoomParticipant(socket, roomName)) 
      {
        if (DEVMODE) console.warn(`User ${socket.user} not in room ${roomName}, cannot send message.`);
        socket.emit("roomUpdate", {
          room: roomName,
          error: "You are not a participant in this room"
        });
        return false;
      }

    const room = rooms[roomName];

    //override system properties
    message.user = socket.user;
    message.timestamp = Date.now();

    // Add to room messages (limit history if needed)
    room.messages.push(message);
    if (room.messages.length > maxMessageHistory) {
      room.messages.shift();
    }

    // Broadcast the message
    broadcastRoomUpdate(roomName, { "messageNew": message } );

    return true;
  };

  // --- Socket Event Handlers Setup ---
  const setupRoomHandlers = (socket) => {
    if (!socket.user) {
      console.error("Cannot setup room handlers: socket.user is not defined.");
      return;
    }
    if (DEVMODE) console.log(`Room handlers set up for user ${socket.user}`);

    socket.on('roomJoin', ({ room, options }) => {
      if (DEVMODE) console.log(`roomJoin`, socket.user, room, options);
      if (room) roomJoin(socket, room, options || {});
    });

    socket.on('roomLeave', ({ room }) => {
      if (DEVMODE) console.log(`roomLeave`, socket.user, room);
      if (room) roomLeave(socket, room);
    });

    socket.on('roomPublish', ({ room, stream, parameters }) => {
      if (DEVMODE) console.log(`roomPublish`, socket.user, room, stream, parameters);
      if (room && stream && parameters) roomPublish(socket, room, stream, parameters);
    });

    socket.on('roomUnpublish', ({ room, stream }) => {
      if (DEVMODE) console.log(`roomUnpublish`, socket.user, room, stream);
      if (room && stream) roomUnpublish(socket, room, stream);
    });

    socket.on('roomMessage', ({ room, message }) => {
      if (DEVMODE) console.log(`roomMessage`, socket.user, room, message);
      if (room && message) roomMessage(socket, room, message);
    });

    socket.on('participantUpdate', ({ room, patch }) => {
      if (DEVMODE) console.log(`participantUpdate`, socket.user, room, patch);
      if (room && patch) roomParticipantUpdate(socket, room, patch);
    });

    socket.on('roomAction', ({ room, action, target, payload }) => {
      if (DEVMODE) console.log(`roomAction`, socket.user, room, action, target, payload);
      if (room && action) roomAction(socket, room, action, target || null, payload || {});
    });

    socket.on('roomGetState', ({ room }) => {
      if (DEVMODE) console.log(`roomGetState`, socket.user, room);
      if (room && isRoomParticipant(socket, room)) emitRoomState(socket, room);
    });

    socket.on('randomQueueJoin', (payload = {}) => {
      if (DEVMODE) console.log(`randomQueueJoin`, socket.user, payload);
      queueForMatch(socket, payload);
    });

    socket.on('randomQueueLeave', ({ queue } = {}) => {
      if (DEVMODE) console.log(`randomQueueLeave`, socket.user, queue);
      leaveMatchQueue(socket, queue || null);
    });

    // Handle disconnect within room context
    socket.on('disconnect', (reason) => {
      if (DEVMODE) console.log(`User ${socket.user} disconnected (${reason}), cleaning up rooms.`);
      removeSocketFromAllQueues(socket.id);
      // Iterate through rooms the user might be in
      Object.keys(rooms).forEach(roomName => {
        if (rooms[roomName].sockets[socket.id]) {
          roomLeave(socket, roomName); // Use roomLeave for proper cleanup
        }
      });
    });
  };

  // Return public interface
  return {
    revokePrivateRoom(roomName) {
      const room = Object.hasOwn(rooms, roomName) && rooms[roomName];
      if (!room) return;
      for (const socket of Object.values(room.sockets)) socket.leave(roomName);
      roomRemove(roomName);
    },
    setupRoomHandlers,
    // Expose other functions if needed for direct server interaction
    // roomGet,
    // roomRemove,
  };
};

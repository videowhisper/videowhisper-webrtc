const { publishReason } = require('./statistics.cjs');
const { normalizeStreamingProperties, participantLimit, strictMediaLimit } = require('./stream-properties.cjs');
// WebRTC signaling module for VideoWhisper Server
// This module handles WebRTC including signaling, STUN/TURN configuration and testing, SDP limits enforcement, statistics.
const transform = require('sdp-transform');
require('dotenv').config();
// Native ICE diagnostics are optional: browser signaling does not use this engine.
// Keep the operator-supplied probe path compatible with existing installations.
let RTCPeerConnection;
if (process.env.WEBRTC_PROBE_DISABLED !== '1') {
  try {
    const probe = require(process.env.WEBRTC_PROBE_MODULE || 'wrtc');
    if (typeof probe.RTCPeerConnection === 'function') RTCPeerConnection = probe.RTCPeerConnection;
  } catch {
    // Missing packages and unsupported native ABIs must not disable signaling.
    // Never expose loader paths, environment values or raw errors to clients.
  }
}

// peerConfig initialization
module.exports = function(io, connections, channels, stats, DEVMODE, accounts, accountIssues, serverUpdateStatsFn, privateCalls) {
  let peerConfig;
  // Store global reference to serverUpdateStats function if provided
  const serverUpdateStats = serverUpdateStatsFn;

  // Store STUN/TURN test results and last test time
  let lastStunTurnTest = {
    stun: false,
    turn: false,
    error: null,
    timestamp: 0
  };
  
  // Helper function to calculate and update channel duration
  const updateChannelDuration = (channel, channelData) => {
    if (channelData && channelData.durationStart) {
      const sessionDuration = Math.floor((Date.now() - channelData.durationStart) / 1000);
      const totalDuration = (channelData.totalDuration || 0) + sessionDuration;

      if (DEVMODE) console.log(`WebRTC Channel ${channel} session ended: ${sessionDuration}s (total: ${totalDuration}s)`);

      // Attribute private-call channels to their authenticated publisher, never infer from a room name.
      const startTime = channelData.durationStart, endTime = Date.now();
      channelData.durationStart = null;
      if (serverUpdateStats && channelData.account) serverUpdateStats(channelData.account, {
        duration: (endTime - startTime) / 1000, startTime, endTime, protocol: 'webrtc-signaling'
      });

      return totalDuration;
    }
    return 0;
  };

  const initialize = () => {
    // Initialize peerConfig directly here instead of passing it from server.js
    if (process.env.COTURN_SERVER) {
      peerConfig = {
        iceServers: [
          {    
            urls: [ "stun:" + process.env.COTURN_SERVER ]
          }, 
          {   
            username: process.env.COTURN_USER,   
            credential: process.env.COTURN_PASSWORD,   
            urls: [       
              "turn:" + process.env.COTURN_SERVER + "?transport=udp",       
              "turn:" + process.env.COTURN_SERVER + "?transport=tcp",       
            ]
          }
        ]
      };
    } else {
      peerConfig = { 
        iceServers: [{ 
          urls: "stun:stun.l.google.com:19302" 
        }] 
      };
    }
    
    // Add ICE transport policy if configured
    if (process.env.ICE_TRANSPORT_POLICY && process.env.ICE_TRANSPORT_POLICY === 'relay') {
      peerConfig.iceTransportPolicy = 'relay';
      if (DEVMODE) console.log('WebRTC ICE transport policy set to: relay (TURN-only)');
    }

    if (DEVMODE) console.log(`WebRTC module initialized with peer configuration: ${JSON.stringify(peerConfig)}`);

    //check testStunTurn
    testStunTurn()
      .then(result => {
        if (DEVMODE) console.log("WebRTC STUN/TURN test result:", result);
      })
      .catch(error => {
        if (DEVMODE) console.error("WebRTC STUN/TURN test error:", error);
      });

    return peerConfig;
  };

  // Function to test STUN/TURN connectivity
  const testStunTurn = async () => {
    if (!RTCPeerConnection) return {
      stun: false, turn: false, probeAvailable: false,
      error: 'Native ICE probe unavailable. Verify STUN/TURN from a browser.'
    };
    // Check if we have recent test results (within last 5 minutes)
    const now = Date.now();
    const cacheMs = 5 * 60 * 1000; // 5 minutes
    
    if (lastStunTurnTest.timestamp > 0 && now - lastStunTurnTest.timestamp < cacheMs) {
      // Return cached results with information about when they were last tested
      const secondsAgo = Math.round((now - lastStunTurnTest.timestamp) / 1000);
      
      if (DEVMODE) console.log(`Returning cached STUN/TURN test results from ${secondsAgo} seconds ago`);
      
      // Return cached results with timeSinceTested information
      return {
        stun: lastStunTurnTest.stun,
        turn: lastStunTurnTest.turn,
        error: lastStunTurnTest.error,
        timeSinceTested: secondsAgo
      };
    }
    
    // Perform a fresh test
    return new Promise((resolve) => {
      const config = peerConfig;

      if (!config || !config.iceServers || config.iceServers.length === 0) {
        const result = { stun: false, turn: false, error: "No ICE servers configured" };
        // Update cached results
        lastStunTurnTest = {
          ...result,
          timestamp: now
        };
        return resolve(result);
      }

      let stunAvailable = false;
      let turnAvailable = false;
      let gatheringComplete = false;
      let timedOut = false;
      
      if (DEVMODE) console.log("Testing STUN/TURN with config:", JSON.stringify(config));

      const peer = new RTCPeerConnection(config);

      const parseCandidateType = (candidate) => {
        const parts = candidate.split(' ');
        const typIndex = parts.indexOf('typ');
        return typIndex > -1 ? parts[typIndex + 1] : null;
      };

      const isPublicIP = (ip) => {
        if (!ip) return false;
        return !(
          ip.startsWith("10.") ||
          ip.startsWith("192.168.") ||
          ip.startsWith("127.") ||
          ip.startsWith("169.254.") ||
          /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(ip)
        );
      };
      
      const finishTest = (error = null) => {
        if (timedOut) return; // Already resolved
        
        peer.close();
        
        // If we timed out but did find candidates, don't report an error
        if (error === "ICE candidate timeout" && (stunAvailable || turnAvailable)) {
          error = null;
        }
        
        const result = { 
          stun: stunAvailable, 
          turn: turnAvailable, 
          error: error,
          gatheringComplete: gatheringComplete 
        };
        
        if (DEVMODE) console.log("STUN/TURN test results:", result);
        
        // Update cached results
        lastStunTurnTest = {
          ...result,
          timestamp: now
        };
        
        timedOut = true;
        resolve(result);
      };
      
      peer.onicecandidate = (event) => {
        if (event.candidate) {
          const { candidate } = event.candidate;
         // if (DEVMODE) console.log("ICE candidate:", candidate);
          
          const candidateType = parseCandidateType(candidate);

          if (candidateType === "srflx") {
            stunAvailable = true;
         //   if (DEVMODE) console.log("STUN server available (srflx candidate found)");
          }
          if (candidateType === "relay") {
            turnAvailable = true;
          //  if (DEVMODE) console.log("TURN server available (relay candidate found)");
          }
          if (candidateType === "host" && isPublicIP(candidate.split(" ")[4])) {
            stunAvailable = true;
          //  if (DEVMODE) console.log("Public host candidate found");
          }
        }
      };

      peer.onicegatheringstatechange = () => {
        if (DEVMODE) console.log("ICE gathering state changed to:", peer.iceGatheringState);
        
        if (peer.iceGatheringState === "complete") {
          gatheringComplete = true;
          if (DEVMODE) console.log("ICE gathering complete");
          finishTest();
        }
      };

      peer.createDataChannel("test");
      peer.createOffer()
        .then((offer) => peer.setLocalDescription(offer))
        .catch((err) => {
          if (DEVMODE) console.error("Error creating offer:", err);
          finishTest("Error creating offer: " + err.message);
        });

      // Extend timeout to 10 seconds to give more time for ICE gathering
      setTimeout(() => {
        if (!timedOut) {
          if (DEVMODE) console.warn("ICE gathering timed out after 10 seconds");
          finishTest("ICE candidate timeout");
        }
      }, 10000);
    });
  };

  // Function to enforce SDP parameters
  const enforceSdp = (sdp, account) => {
    // Enforce maximum resolution and frame rate
    const maxResolution = 360;
    const maxFrameRate = 15;
    const maxBitrate = 750;

    if (DEVMODE) console.log("transformSdp", account, maxResolution, maxFrameRate, maxBitrate);

    const parsedSdp = transform.parse(sdp);
    const videoMedia = parsedSdp.media.find(media => media.type === 'video');
    
    if (videoMedia) {
      videoMedia.fmtp.forEach((videoFmtp, index) => {
        const videoCodec = videoMedia.rtp[index].codec;
        const codecParameters = transform.parseParams(videoFmtp.config);
      
        codecParameters['max-fs'] = maxResolution;
        codecParameters['max-fr'] = maxFrameRate;
        codecParameters['max-mbps'] = maxResolution * maxFrameRate;

        videoFmtp.config = Object.entries(codecParameters).map(([key, value]) => `${key}=${value}`).join(';');

        // Add bitrate limitation using b=AS attribute
        videoMedia.bandwidth = [{type: 'AS', limit: maxBitrate}];
      });
    }

    return transform.write(parsedSdp);
  };

  // Function to provide current per-account stats (no interval/cooldown/flush logic)
  const updateStats = () => {

    let accountStats = {};
    for (let channel in connections) {
      for (let peerID in connections[channel]) {
        let account = connections[channel][peerID].account;
        let params = channels[channel] || { width: 0, height: 0, bitrate: 0, videoBitrate: 0, frameRate: 0, audioBitrate: 0};

        // Get the video bitrate (support both bitrate and videoBitrate parameters)
        const videoBitrate = params['videoBitrate'] || params['bitrate'] || 0;

        if (account in accountStats) {
          accountStats[account]['connections']++;
          accountStats[account]['bitrate'] += videoBitrate;
          accountStats[account]['audioBitrate'] += params['audioBitrate'];
        } else {
          accountStats[account] = {
            'connections': 1,
            'bitrate': videoBitrate,
            'audioBitrate': params['audioBitrate'],
            'players': 0,
            'broadcasters': 0,
            'connects': 0, // for interval deltas if needed
            'disconnects': 0 // for interval deltas if needed
          };
        }

        if (connections[channel][peerID].type == 'player') accountStats[account]['players']++;
        if (connections[channel][peerID].type == 'broadcaster') accountStats[account]['broadcasters']++;
      }

      // Remove empty channels
      if (connections[channel] && Object.keys(connections[channel]).length == 0) 
      {
        if (DEVMODE) console.log(`Channel ${channel} is empty, removing it.`);
        delete connections[channel];
        if (channels[channel]) {
          updateChannelDuration(channel, channels[channel]);
          delete channels[channel];
        }
      }
      else if (channels[channel]) {
        // Update peer count
        channels[channel]['peers'] = Object.keys(connections[channel]).length;
      }
    }

    // Update the number of peers in each channel
    for (let channel in channels) {
      if (channels[channel]) {
        // Check if the connections object for this channel exists
        if (connections[channel]) {
          channels[channel]['peers'] = Object.keys(connections[channel]).length;
        } else {
          // If the connections object doesn't exist but the channel does,
          // it's a stale channel reference and should be removed
          if (DEVMODE) console.log(`Cleaning up stale channel: ${channel}`);
          updateChannelDuration(channel, channels[channel]);
          delete channels[channel];
        }
      }
    }

    // Add account issues if any
    for (let account in accountIssues)
      for (let issue in accountIssues[account]) {
        if (!accountStats[account]) accountStats[account] = {};
        if (!accountStats[account]['issues']) accountStats[account]['issues'] = {};
        accountStats[account]['issues'][issue] = accountStats[account]['issues'][issue]
          ? accountStats[account]['issues'][issue] + accountIssues[account][issue]
          : accountIssues[account][issue];
      }

    // if (DEVMODE) console.log("webrtc/updateStats");
    return accountStats;
  };

  // Function to update account issues
  const updateIssues = (issues, account) => {
    if (!Array.isArray(issues)) return;
    if (!accountIssues[account]) accountIssues[account] = {};   

    issues.forEach(issue => {
      accountIssues[account][issue] = accountIssues[account][issue] ? accountIssues[account][issue] + 1 : 1;
    });
  };

  // Helper function to calculate and update duration when a channel ends
  const calculateChannelDuration = channel => updateChannelDuration(channel, channels[channel]);
  const finishPlayback = peer => {
    if (peer?.type !== 'player' || !peer.durationStart) return;
    const startTime = peer.durationStart, endTime = Date.now(); peer.durationStart = null;
    serverUpdateStats?.(peer.account, { durationPlay: (endTime - startTime) / 1000, startTime, endTime, protocol: 'webrtc-signaling' });
  };
  const cleanupSocket = socket => {
    for (const [channel, peers] of Object.entries(connections)) {
      for (const [id, peer] of Object.entries(peers)) if (peer.socketId === socket.id) {
        finishPlayback(peer);
        if (channels[channel]?.publisher === id) {
          updateChannelDuration(channel, channels[channel]);
          for (const other of Object.values(peers)) finishPlayback(other);
          delete channels[channel];
        }
        delete peers[id];
      }
      if (!Object.keys(peers).length) { delete connections[channel]; delete channels[channel]; }
      else if (channels[channel]) channels[channel].peers = Object.keys(peers).length;
    }
  };

  // Internal function to handle subscribe logic
  const _handleSubscribe = (socket, peerID, channel) => {
    if (DEVMODE) console.log("_handleSubscribe", peerID, channel);
    if (!channel) channel = 'VideoWhisper';
    if (privateCalls && !privateCalls.allow(socket, channel, 'subscribe')) {
      socket.emit('subscribeError', { message: 'Private call access denied.' });
      return false;
    }
    if (socket.user && socket.user !== peerID) {
      serverUpdateStats?.(socket.account, { operationFailure: 'subscribe_denied' });
      if (DEVMODE) console.warn(`Subscribe mismatch: socket.user=${socket.user}, peerID=${peerID}`);
      socket.emit("subscribeError", { from: "_server_", to: peerID,
        message: `You can not subscribe with different username than you are authenticated with: ${socket.user} != ${peerID}`
      });
      return false;
    }
    if (typeof channel !== 'string' || typeof peerID !== 'string' || !peerID) return false;
    const peers = connections[channel];
    const previousPeer = peers?.[peerID];
    const found = !!previousPeer;
    const rebound = found && previousPeer.socketId !== socket.id;
    const account = accounts[socket.token];
    const params = channels[channel];
    const issues = [];
    // Only a player rebinding its own reservation may reuse an occupied slot.
    if (found && (previousPeer.account !== socket.account || (rebound && previousPeer.type !== 'player'))) issues.push('identity');
    if (!found && account) {
      const strict = strictMediaLimit(account.plan);
      const snapshot = strict !== Infinity ? serverUpdateStats(null, null, true) : null;
      const current = (snapshot || stats)[account.name] || {};
      if ((current.connections || 0) >= strict) issues.push('connections');
      const publisher = params && peers?.[params.publisher];
      const publisherPlan = publisher && publisher.account !== account.name
        ? Object.values(accounts).find(item => item.name === publisher.account)?.plan : account.plan;
      const limit = Math.min(participantLimit(account.plan), participantLimit(publisherPlan));
      if (limit !== Infinity && Object.values(peers || {}).filter(peer => peer.type === 'player').length >= limit) issues.push('roomParticipants');
      if (params && (current.bitrate || 0) + (current.audioBitrate || 0) + (Number(params.bitrate || params.videoBitrate) || 0) +
          (Number(params.audioBitrate) || 0) > account.plan.totalBitrate) issues.push('totalBitrate');
    }
    if (issues.length) {
      socket.emit("subscribeError", { from: "_server_", to: peerID, message: `Unfit: ${issues.join(', ')}.` });
      updateIssues(issues, socket.account);
      serverUpdateStats?.(socket.account, { operationFailure: 'subscribe_denied' });
      return false;
    }
    socket.join(channel);
    if (!peers) connections[channel] = {};
    socket.peerID = peerID;
    socket.channel = channel;
    if (!found) {
      connections[channel][peerID] = { socketId: socket.id, peerID, type: "player", account: socket.account, durationStart: channels[channel] ? Date.now() : null };
    } else if (rebound) {
      finishPlayback(previousPeer);
      if (DEVMODE) console.warn(`WebRTC _handleSubscribe ${peerID} already subscribed in @${channel}. Rebinding socket ${previousPeer.socketId} -> ${socket.id}`);
      connections[channel][peerID] = { socketId: socket.id, peerID, type: "player", account: socket.account, durationStart: channels[channel] ? Date.now() : null };
    }

    if (!found || rebound) {
      const broadcaster = channels[channel]?.publisher;
      if (broadcaster) {
        const bp = connections[channel][broadcaster];
        if (bp) io.to(bp.socketId).emit("message", { type: "peer", from: "_server_", target: broadcaster, peerID, channel });
      }
    }
    if (channels[channel]) channels[channel].peers = Object.keys(connections[channel]).length;

    // Update stats after successful subscription
    serverUpdateStats();

    return true;
  };

  // Setup socket event handlers
  const unsubscribe = (socket, peerID, channel) => {
    const peer = connections[channel]?.[peerID];
    if (peer?.socketId !== socket.id || peer.type !== 'player') return;
    finishPlayback(peer); delete connections[channel][peerID]; socket.leave(channel); serverUpdateStats();
  };

  const setupSocketHandlers = (socket) => {
    // SUBSCRIBE event
    socket.on("subscribe", (peerID, channel) => {
      if (DEVMODE) console.log("socket.on(subscribe", peerID, channel);
      _handleSubscribe(socket, peerID, channel);
    });

    socket.on('unpublish', (peerID, channel) => unpublish(socket, peerID, channel));
    socket.on('unsubscribe', (peerID, channel) => unsubscribe(socket, peerID, channel));
    // PUBLISH event
    socket.on("publish", (peerID, channel, params) => {
      if (DEVMODE) console.log("socket.on(publish", peerID, channel, params);
      _handlePublish(socket, peerID, channel, params);
    });

    // MESSAGE event
    socket.on("message", (message) => {
      if (!message || typeof message !== 'object') return;
      if (DEVMODE) console.log('socket.on(message', message.type, message.from, message.target);

      // Send message to all peers except the sender
      const room = Array.from(socket.rooms)[1];
      if (privateCalls?.isProtected(room) || privateCalls?.isProtected(message.channel)) return;
      socket.to(room).emit("message", message);
    });

    // MESSAGE PEER event 
    socket.on("messagePeer", (message) => {
      const channel = message?.channel || socket.channel || Array.from(socket.rooms)[1];
      if (privateCalls && !privateCalls.allow(socket, channel, 'signal')) return;

      if (!channel) {
        console.log(socket.id, "ERROR socket.on(messagePeer: no channel", socket.rooms);
        return;
      }

      if (!message || !message.target || !connections[channel]) {
        if (DEVMODE) console.warn("messagePeer rejected: missing message target or channel", {
          socket: socket.id,
          channel,
          target: message?.target,
        });
        socket.emit("message", {
          type: "error",
          from: "_server_",
          target: message?.from,
          channel,
          message: `Channel ${channel} is not available`,
        });
        return;
      }

      const senderPeer = connections[channel][message.from];
      if (!senderPeer || senderPeer.socketId !== socket.id) {
        if (DEVMODE) console.warn("messagePeer rejected: sender is not registered in channel", {
          socket: socket.id,
          channel,
          from: message.from,
        });
        socket.emit("message", {
          type: "error",
          from: "_server_",
          target: message.from,
          channel,
          message: `Sender ${message.from} is not registered in ${channel}`,
        });
        return;
      }

      // SDP transform for descriptions
      if (process.env.ENFORCE_SDP) {
        if ((message.type === 'offer' || message.type === 'answer') && message.content?.sdp) {
          message.content.sdp = enforceSdp(message.content.sdp, socket.account);
        }
      }

      if (DEVMODE) console.log('socket.on(messagePeer', message.type, ":", message.from, ">", message.target, "@", channel);

      const { target } = message;
      const targetPeer = connections[channel][target];
      if (targetPeer) {
        io.to(targetPeer.socketId).emit("message", { ...message });
      } else {
        console.log(`Target ${target} not found in ${channel}`);
      }
    });
  };

  // Internal function to handle publish logic directly (pulled from socket.on("publish") handler)
  const _handlePublish = (socket, peerID, channel, params) => {
    const denied = cause => {
      if (socket.account) serverUpdateStats?.(socket.account, { operationFailure: publishReason(cause) });
      return false;
    };
    if (DEVMODE) console.log("_handlePublish", peerID, channel, params);
    if (typeof channel !== 'string' || channel.length > 512 || typeof peerID !== 'string' || !peerID || peerID.length > 255) return denied('invalid');
    if (privateCalls && !privateCalls.allow(socket, channel, 'publish')) {
      // Block republishing the public stream while the performer is away.
      socket.emit('publishError', { message: 'Stream publishing is unavailable.' });
      return denied('private');
    }
    if (params && (typeof params !== 'object' || Array.isArray(params))) return denied('invalid');
    const account = accounts[socket.token];
    const strict = strictMediaLimit(account?.plan);
    const viewerLimit = participantLimit(account?.plan);
    const snapshot = strict !== Infinity ? serverUpdateStats(null, null, true) : null;
    if (params || strict !== Infinity || viewerLimit !== Infinity) {
      params = { ...params };
      for (const key of ['width', 'height', 'frameRate', 'audioBitrate', 'videoBitrate', 'bitrate']) {
        if (params[key] !== undefined && (!Number.isFinite(Number(params[key])) || Number(params[key]) < 0)) return denied('invalid');
        if (params[key] !== undefined) params[key] = Number(params[key]);
      }
      params.bitrate = Math.max(params.bitrate || 0, params.videoBitrate || 0);
      params.videoBitrate = params.bitrate;
    }
    // Verify authentication
    if (socket.user && socket.user !== peerID) {
      denied('identity');
      if (DEVMODE) console.warn(`WebRTC _handlePublish mismatch: socket.user=${socket.user}, peerID=${peerID}`);
      socket.emit("publishError", {
        from: "_server_",
        to: peerID,
        message: `Authentication mismatch: ${socket.user} != ${peerID}`
      });
      return false;
    }
    if (!(channel in connections)) connections[channel] = {};

    let found = false;
    if (peerID in connections[channel]) {
      found = true;
      if (DEVMODE) console.warn(`WebRTC _handlePublish ${peerID} already published in @${channel}. Updating...`);
    }

    if (params) { 
      params['publisher'] = peerID;
      params['time'] = Date.now();


      if (account) {
        if (DEVMODE) console.warn(`WebTC _handlePublish account ${account.name} plan`, account.plan);

        let issues = [];
        
        // Check restrictPublish setting if it exists in account.properties
        if (account.properties && account.properties.restrictPublish) {
          const restrictPublish = account.properties.restrictPublish;
          // Use peerID (the intended publishing username) for restriction checks
          if (DEVMODE) console.log(`Checking restrictPublish=${restrictPublish} for peerID=${peerID} (account=${account.name}) on channel ${channel}`);
          
          if (restrictPublish === 'username' && channel !== peerID) {
            issues.push('nameRestricted');
            if (DEVMODE) console.warn(`Channel name ${channel} doesn't match peerID ${peerID}`);
          } else if (restrictPublish === 'prefix' && !channel.startsWith(peerID)) {
            issues.push('nameRestricted');
            if (DEVMODE) console.warn(`Channel name ${channel} doesn't start with peerID ${peerID}`);
          } else if (restrictPublish === 'suffix' && !channel.endsWith(peerID)) { // Added suffix check
            issues.push('nameRestricted');
            if (DEVMODE) console.warn(`Channel name ${channel} doesn't end with peerID ${peerID}`);
          } else if (restrictPublish === 'contain' && !channel.includes(peerID)) { // Added contain check
            issues.push('nameRestricted');
            if (DEVMODE) console.warn(`Channel name ${channel} doesn't contain peerID ${peerID}`);
          }
        }

        if (params['width'] >= params['height']) {
          if (account.plan.width) if (params['width'] > account.plan.width) issues.push('width');
          if (account.plan.height) if (params['height'] > account.plan.height) issues.push('height');
        } else {
          if (account.plan.width) if (params['height'] > account.plan.width) issues.push('height');
          if (account.plan.height) if (params['width'] > account.plan.height) issues.push('width');                    
          
          if (issues.includes('width') || issues.includes('height')) issues.push('portrait');
        }

        if (account.plan.bitrate) if (params['bitrate'] > account.plan.bitrate) issues.push('bitrate');
        const frameRateLimit = normalizeStreamingProperties(account.plan).frameRate;
        if (frameRateLimit && params.frameRate > frameRateLimit) issues.push('frameRate');
        if (account.plan.audioBitrate) if (params['audioBitrate'] > account.plan.audioBitrate) issues.push('audioBitrate');

        const current = (snapshot || stats)[account.name] || {};
        const existing = connections[channel][peerID];
        const reusing = existing && existing.account === account.name;
        const readers = Object.values(connections[channel]).filter(peer => peer.type === 'player' && peer !== existing);
        if (readers.length > viewerLimit) issues.push('roomParticipants');
        if (existing && !reusing) issues.push('identity');
        // Charge waiting readers when the first publisher arrives. A refresh
        // replaces the previous rate and does not allocate another write.
        const previous = channels[channel];
        const previousRate = (previous?.videoBitrate || 0) + (previous?.audioBitrate || 0);
        const copies = 1 + readers.filter(peer => peer.account === account.name).length;
        const delta = (params.bitrate + (params.audioBitrate || 0) - previousRate) * copies;
        if ((current.bitrate || 0) + (current.audioBitrate || 0) + delta > account.plan.totalBitrate) issues.push('totalBitrate');
        if (!reusing && (current.connections || 0) >= Number(account.plan.connections || account.plan.conections || Infinity)) issues.push('connections');

        if (issues.length > 0) {
          if (DEVMODE) console.warn(`Publish rejected for ${account.name}`, issues, params, account.plan);

          socket.emit("publishError", {
            from: "_server_",
            to: peerID,
            message: `Unfit: ${issues.join(', ')}.`,
          });

          updateIssues(issues, account.name);
          serverUpdateStats?.(account.name, { operationFailure: publishReason(issues[0]) });
          
          // Reject only the proposed replacement. Preserve a valid binding.
          if (!Object.keys(connections[channel]).length) delete connections[channel];
          return false;
        }
      }
    }

    // Finalize the previous publisher interval when a reconnect/republication replaces it.
    if (channels[channel]) updateChannelDuration(channel, channels[channel]);
    for (const peer of Object.values(connections[channel])) if (peer.type === 'player' && !peer.durationStart) peer.durationStart = Date.now();
    channels[channel] = params ? {
      width: params.width || 0,
      height: params.height || 0,
      bitrate: params.bitrate || params.videoBitrate || 0,
      videoBitrate: params.videoBitrate || params.bitrate || 0,
      frameRate: params.frameRate || 0,
      audioBitrate: params.audioBitrate || 0,
      publisher: peerID, account: socket.account,
      time: Date.now(),
      durationStart: Date.now(), // Start tracking duration
      totalDuration: 0, // Total streaming duration in seconds
      peers: 1
    } : {
      width: 0, 
      height: 0, 
      bitrate: 0, 
      videoBitrate: 0,
      frameRate: 0, 
      audioBitrate: 0, 
      publisher: peerID, account: socket.account,
      time: Date.now(),
      durationStart: Date.now(), // Start tracking duration
      totalDuration: 0, // Total streaming duration in seconds
      peers: 1
    };

    socket.join(channel);
    if (!(channel in connections)) connections[channel] = {};

    socket.peerID = peerID;
    socket.channel = channel;

    // Refresh the broadcaster socket binding so reload/reconnect can reclaim the same channel.
    const newPeer = { socketId: socket.id, peerID, type: "broadcaster", account: socket.account };
    connections[channel][peerID] = newPeer;

    // Let broadcaster know about current peers (to send offers)
    let message = { 
      type: "peers", 
      from: "_channel_", 
      target: peerID, 
      channel,
      'peers': Object.values(connections[channel]), 
      'peerConfig': peerConfig 
    };
    if (DEVMODE) console.log("WebRTC _handlePublish message", message);
    socket.emit("message", message);
    //socket.send(message);

    if (channels[channel]) channels[channel]['peers'] = connections[channel] ? Object.keys(connections[channel]).length : 0;

    // Update stats after successful publish
    serverUpdateStats();

    return true;
  };

  // Function to programmatically publish a stream - can be called from other modules
  // Returns true if publishing was successful, false otherwise
  const publish = (socket, peerID, channel, params) => {
    if (DEVMODE) console.log("webrtcModule.publish", peerID, channel, params);
    if (!socket || !peerID || !channel) {
      if (DEVMODE) console.warn("webrtcModule.publish - missing required parameters");
      return false;
    }
    // Call internal handler directly instead of emitting
    return _handlePublish(socket, peerID, channel, params);
  };
  
  // Function to programmatically unpublish a stream - can be called from other modules
  // Returns true if unpublishing was successful, false otherwise
  const unpublish = (socket, peerID, channel) => {
    if (DEVMODE) console.log("webrtcModule.unpublish", peerID, channel);
    
    // Validate required parameters
    if (!socket || !peerID || !channel) {
      if (DEVMODE) console.warn("webrtcModule.unpublish - missing required parameters");
      return false;
    }
    
    // Check if the channel exists and is published by this peerID
    if (!channels[channel] || channels[channel].publisher !== peerID || connections[channel]?.[peerID]?.socketId !== socket.id) {
      if (DEVMODE) console.warn(`webrtcModule.unpublish - Channel ${channel} not found or not published by ${peerID}`);
      return false;
    }
    
    // Use the socket to emit an unpublish event
    socket.emit("unpublish", peerID, channel);
    
    updateChannelDuration(channel, channels[channel]);
    for (const peer of Object.values(connections[channel] || {})) finishPlayback(peer);
    delete channels[channel];
    socket.leave(channel);
    // Remove the peer from the channel's connections
    if (connections[channel] && connections[channel][peerID]) {
      delete connections[channel][peerID];
      
      // If there are no more connections in this channel, remove the channel
      if (Object.keys(connections[channel]).length === 0) {
        if (DEVMODE) console.log(`Channel ${channel} is now empty, removing it in unpublish.`);
        delete connections[channel];
        if (channels[channel]) {
          updateChannelDuration(channel, channels[channel]);
          delete channels[channel];
        }
        if (DEVMODE) console.log(`webrtcModule.unpublish - Channel ${channel} removed (empty)`);
      } else if (channels[channel]) {
        // Update peer count
        channels[channel]['peers'] = Object.keys(connections[channel]).length;
      }
      
      // Update stats after unpublishing
      serverUpdateStats();

      if (DEVMODE) console.log(`webrtcModule.unpublish - ${peerID} unpublished from @${channel}`);
      return true;
    }
    
    return false;
  };
  
  /**
   * Programmatically subscribe a socket to a WebRTC channel.
   * Delegates to shared _handleSubscribe for consistent logic with client-initiated subscribe.
   * @returns {boolean} true if subscription succeeded, false otherwise.
   */
  const subscribeToChannel = (socket, channel) => {
    if (DEVMODE) console.log("webrtcModule.subscribeToChannel called", socket.id, channel);
    // Validate inputs
    if (!socket || !channel) {
      if (DEVMODE) console.warn("webrtcModule.subscribeToChannel - missing socket or channel");
      return false;
    }
    // Determine peerID from authentication or fallback to socket ID
    const peerID = socket.user || socket.peerID || socket.id;
    if (DEVMODE) console.log("webrtcModule.subscribeToChannel delegating to _handleSubscribe", peerID, channel);
    return _handleSubscribe(socket, peerID, channel);
  };

  // Cleanup stale channels periodically
  const cleanupStaleChannels = () => {
    if (DEVMODE) console.log('Running channel cleanup check...');

    let channelsRemoved = 0;

    // Check for channels with no connections or mismatched peer counts
    for (let channel in channels) {
      // Remove channels without connections or with zero peers
      if (!connections[channel] ||
          Object.keys(connections[channel]).length === 0 ||
          !channels[channel] ||
          channels[channel].peers === 0) {

        if (DEVMODE) console.log(`Cleaning up stale channel: ${channel}`);

        // Clean up connections if they exist
        if (connections[channel]) {
          delete connections[channel];
        }

        // Clean up channel
        if (channels[channel]) {
          updateChannelDuration(channel, channels[channel]);
          delete channels[channel];
        }

        channelsRemoved++;
      } else {
        // Update peer count to match reality
        channels[channel].peers = Object.keys(connections[channel]).length;
      }
    }

    if (channelsRemoved > 0 && DEVMODE) {
      console.log(`Cleanup complete: removed ${channelsRemoved} stale channels`);
    }
  };

  // Run channel cleanup every 5 minutes
  setInterval(cleanupStaleChannels, 5 * 60 * 1000)?.unref?.();

  // Initialize peerConfig when module is loaded
  peerConfig = initialize();

  // Return the module's public interface
  function revokePrivateChannels(room) {
    for (const channel of Object.keys(connections)) {
      if (!channel.startsWith(room + ':')) continue;
      if (channels[channel]) updateChannelDuration(channel, channels[channel]);
      for (const peer of Object.values(connections[channel])) {
        finishPlayback(peer);
        io.sockets.sockets.get(peer.socketId)?.leave(channel);
      }
      delete channels[channel];
      delete connections[channel];
    }
    serverUpdateStats();
  }

  return {
    revokePrivateChannels,
    initialize,
    getPeerConfig: () => peerConfig,
    cleanupSocket,
    testStunTurn,
    setupSocketHandlers,
    publish,
    unpublish,
    subscribeToChannel,
    unsubscribe,
    updateStats
  };
};

/* 
# Further Development Ideas 
 * add specific publish/subscribe approval integration API (check web server if user is allowed to publish/subscribe stream/channel) to allow platforms to restrict access to certain WebRTC channels
 - send parameters (peerID, channel, params) to web server for approval
 - receive json response with status and message
 Done:
 + generic user authentication verification implemented based on account/user/pin connection authentication - socket.user must match peerID when available
 + restrictPublish=empty/prefix/suffix/contain/username account setting to restrict publishing to channel with same name as user or prefix (starting with username)
*/

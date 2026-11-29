const { randomBytes } = require('node:crypto');

const prefix = 'vw-private-';
const sessionName = /^(vw-private-[a-f0-9]{32})(?::(.+))?$/;
const validBroadcast = (value) => typeof value === 'string' && /^[\p{L}\p{N}_ .-]{1,150}$/u.test(value) && !value.startsWith(prefix);
const encode = (...parts) => JSON.stringify(parts);
const actor = (socket) => socket?.account && typeof socket.callbackSite === 'string' && socket.callbackSite && socket.user
  ? encode(socket.account, socket.callbackSite, socket.user) : null;

// Free call admission. The existing authenticated Socket.IO socket supplies the identity.
function createPrivateCalls({ io, publisher, revoke, enabled = false, now = Date.now, requestMs = 45_000, disconnectMs = 15_000 }) {
  const broadcasts = new Map();
  const requests = new Map();
  const sessions = new Map();
  const paused = new Set();
  const busy = new Map();
  const cooldown = new Map();
  const watches = new Map();
  const broadcastKey = (socket, channel) => encode(socket.account, socket.callbackSite, channel);
  const isProtected = (value) => typeof value === 'string' && value.startsWith(prefix);
  const publicState = (entry) => ({ phase: entry.active ? 'private' : entry.available ? 'available' : 'unavailable' });
  const privateState = (request, who) => ({
    id: request.id, phase: request.phase,
    role: who === request.host.key ? 'performer' : 'viewer',
    partner: who === request.host.key ? request.viewer.user : request.host.user,
    ...(request.phase === 'connected' ? { room: request.room } : {}),
  });

  function notify(entry) {
    for (const id of entry.watchers) io.to(id).emit('privateCall:availability', { channel: entry.channel, ...publicState(entry) });
  }

  function emit(request) {
    for (const member of [request.host, request.viewer]) {
      if (member.id) io.to(member.id).emit('privateCall:update', {
        channel: request.entry.channel, ...privateState(request, member.key),
      });
    }
  }

  function finish(request, phase) {
    if (!['pending', 'accepted', 'connected'].includes(request.phase)) return;
    request.phase = phase;
    request.expires = now() + 60_000;
    if (request.room) {
      sessions.delete(request.room);
      if (request.entry.active === request) request.entry.active = null;
      paused.delete(request.entry.channel);
      for (const member of [request.host, request.viewer]) {
        if (busy.get(member.key) === request) busy.delete(member.key);
      }
      revoke(request.room);
    }
    emit(request);
    notify(request.entry);
  }

  function sweep() {
    const time = now();
    for (const request of requests.values()) {
      if (request.expires > time) continue;
      if (['pending', 'accepted', 'connected'].includes(request.phase)) {
        finish(request, request.phase === 'pending' ? 'expired' : 'ended');
      } else {
        requests.delete(request.id);
        request.entry.requests.delete(request.id);
      }
    }
    for (const [key, due] of cooldown) if (due <= time) cooldown.delete(key);
    for (const [key, entry] of broadcasts) if (!entry.watchers.size && !entry.requests.size) broadcasts.delete(key);
  }

  function isOwner(socket, channel) {
    const p = publisher(channel);
    return p?.socketId === socket.id && p.account === socket.account;
  }

  function dispatch(socket, input) {
    const self = actor(socket);
    const { action, channel, id } = input || {};
    if (!enabled || !self || !validBroadcast(channel)) return { ok: false, error: 'unavailable' };
    const key = broadcastKey(socket, channel);
    if (action === 'watch') {
      const previous = watches.get(socket.id);
      if (previous && previous.key !== key) return { ok: false, error: 'unavailable' };
      if (!broadcasts.has(key)) broadcasts.set(key, { key, channel, available: false, requests: new Map(), watchers: new Set() });
      const entry = broadcasts.get(key);
      watches.set(socket.id, entry);
      entry.watchers.add(socket.id);
      const mine = [...entry.requests.values()].filter((request) => {
        if (request.expires <= now()) return false;
        const member = self === request.host.key ? request.host : self === request.viewer.key ? request.viewer : null;
        if (!member || (member.id && member.id !== socket.id)) return false;
        member.id = socket.id;
        member.absent = false;
        return true;
      });
      for (const request of mine) if (request.phase === 'connected' && !request.host.absent && !request.viewer.absent) request.expires = request.endsAt;
      return { ok: true, availability: publicState(entry), requests: mine.map((request) => privateState(request, self)) };
    }
    const entry = watches.get(socket.id);
    if (!entry || entry.key !== key) return { ok: false, error: 'unavailable' };
    if (action === 'availability') {
      if (!isOwner(socket, channel) || entry.active || typeof input.available !== 'boolean') return { ok: false, error: 'unavailable' };
      entry.host = { key: self, id: socket.id, user: socket.user };
      entry.available = input.available;
      if (!entry.available) for (const request of entry.requests.values()) if (request.phase === 'pending') finish(request, 'declined');
      notify(entry);
      return { ok: true };
    }
    if (action === 'request') {
      if (!socket.rooms?.has(channel) || !entry.available || entry.active || self === entry.host?.key || busy.has(self) ||
          publisher(channel)?.socketId !== entry.host?.id || requests.size >= 2000) return { ok: false, error: 'unavailable' };
      const pending = [...entry.requests.values()].filter((item) => item.phase === 'pending' && item.expires > now());
      const previous = pending.find((item) => item.viewer.key === self);
      if (previous?.viewer.id === socket.id) return { ok: true, request: privateState(previous, self) };
      if (previous || pending.length >= 8 || (cooldown.get(self) ?? 0) > now()) return { ok: false, error: 'try_later' };
      cooldown.set(self, now() + 2500);
      const request = {
        id: randomBytes(16).toString('hex'), entry, phase: 'pending', expires: now() + requestMs,
        host: { ...entry.host }, viewer: { key: self, id: socket.id, user: socket.user },
      };
      requests.set(request.id, request);
      entry.requests.set(request.id, request);
      emit(request);
      return { ok: true, request: privateState(request, self) };
    }
    const request = entry.requests.get(id);
    const host = request?.host.key === self && request?.host.id === socket.id;
    const viewer = request?.viewer.key === self && request?.viewer.id === socket.id;
    if (!request || (!host && !viewer) || request.expires <= now()) return { ok: false, error: 'unavailable' };
    if (request.phase === 'pending' && ((host && action === 'decline') || (viewer && action === 'cancel'))) {
      finish(request, host ? 'declined' : 'cancelled');
    } else if (host && action === 'accept' && request.phase === 'pending') {
      if (!entry.available || entry.active || !isOwner(socket, channel) || !request.viewer.id ||
          busy.has(request.host.key) || busy.has(request.viewer.key)) return { ok: false, error: 'busy' };
      request.room = prefix + randomBytes(16).toString('hex');
      entry.available = false;
      entry.active = request;
      paused.add(channel);
      request.phase = 'accepted';
      request.expires = now() + 30_000;
      for (const member of [request.host, request.viewer]) busy.set(member.key, request);
      for (const other of entry.requests.values()) if (other !== request && other.phase === 'pending') finish(other, 'declined');
      emit(request);
      notify(entry);
    } else if (host && action === 'stopped' && request.phase === 'accepted') {
      // The publisher closes its public PCs and capture before this acknowledgement.
      if (publisher(channel)) return { ok: false, error: 'broadcast_still_live' };
      request.phase = 'connected';
      request.endsAt = request.expires = now() + 2 * 60 * 60_000;
      sessions.set(request.room, request);
      emit(request);
    } else if (action === 'end' && ['accepted', 'connected'].includes(request.phase)) {
      finish(request, 'ended');
    } else {
      return { ok: false, error: 'unavailable' };
    }
    return { ok: true, request: privateState(request, self) };
  }

  const timer = setInterval(sweep, 2000);
  timer.unref();
  return {
    isProtected,
    allow(socket, value, operation) {
      if (typeof value !== 'string' || !value || value.length > 512) return false;
      if (!isProtected(value)) {
        return operation !== 'publish' || !paused.has(value);
      }
      const match = sessionName.exec(value);
      const request = match && sessions.get(match[1]);
      const self = actor(socket);
      if (!self || !request || request.expires <= now()) return false;
      const member = [request.host, request.viewer].find((m) => m.key === self && m.id === socket.id);
      if (!member) return false;
      if (operation === 'room') return !match[2];
      if (operation === 'publish') return match[2] === member.user;
      return !!match[2] && [request.host.user, request.viewer.user].includes(match[2]);
    },
    setup(socket) {
      if (!enabled || !actor(socket)) return;
      socket.on('privateCall', (input, ack) => {
        if (typeof ack === 'function') ack(dispatch(socket, input));
      });
      socket.on('disconnect', () => {
        const entry = watches.get(socket.id);
        if (!entry) return;
        entry.watchers.delete(socket.id);
        watches.delete(socket.id);
        if (entry.host?.id === socket.id) { entry.available = false; notify(entry); }
        for (const request of entry.requests.values()) {
          const member = [request.host, request.viewer].find((m) => m.id === socket.id);
          if (!member) continue;
          member.id = null;
          member.absent = true;
          if (request.phase === 'connected') request.expires = Math.min(request.expires, now() + disconnectMs);
          else if (['pending', 'accepted'].includes(request.phase)) finish(request, 'cancelled');
        }
      });
    },
    close() { clearInterval(timer); },
  };
}
module.exports = { createPrivateCalls };

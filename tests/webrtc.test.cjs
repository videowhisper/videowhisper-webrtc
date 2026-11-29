'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const vm = require('node:vm'), fs = require('node:fs');
function fixture({ probe = 'available' } = {}) {
  const emitted = [], updates = [], connections = {}, channels = {}, stats = {}, accounts = {
    fixture: { name: 'owned', properties: {}, plan: { bitrate: 500, totalBitrate: 100000, framerate: 15, connections: 5 } }
  };
  const sandbox = { module: { exports: {} }, process: { env: probe === 'disabled' ? { WEBRTC_PROBE_DISABLED: '1' } : {} }, console: { log() {}, warn() {}, error() {} }, Date,
    setInterval() {}, setTimeout() {}, require: name => name === './stream-properties.cjs' ? require('../modules/stream-properties.cjs') : name === 'dotenv' ? { config() {} } : name === 'wrtc' ? (() => {
      if (probe === 'unavailable') throw new Error('Synthetic unsupported native ABI at a private path');
      if (probe === 'disabled') throw new Error('Disabled probe must not be loaded');
      return { RTCPeerConnection: class {
      createDataChannel() {} createOffer() { return Promise.reject(new Error('probe disabled in unit fixture')); } close() {}
    } }; })() : require(name) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../modules/webrtc.js'), 'utf8'), sandbox);
  const module = sandbox.module.exports({ to: id => ({ emit: (event, data) => emitted.push({ id, event, data }) }) }, connections, channels, stats, false, accounts, {}, (...args) => updates.push(args));
  const socket = id => { const handlers = {}, events = []; const s = { id, user: id, account: 'owned', token: 'fixture', rooms: new Set([id]),
    on: (event, fn) => { handlers[event] = fn; }, emit: (event, data) => events.push({ event, data }), join: r => s.rooms.add(r), leave: r => s.rooms.delete(r),
    send: (event, ...args) => handlers[event](...args), events }; module.setupSocketHandlers(s); return s; };
  return { module, socket, emitted, updates, connections, channels, stats, accounts };
}
const profile = { width: 640, height: 360, frameRate: 15, videoBitrate: 180, audioBitrate: 32 };
for (const probe of ['unavailable', 'disabled']) test(`legacy signaling works with ${probe} native ICE probe`, async () => {
  const f = fixture({ probe }), a = f.socket('a'), b = f.socket('b');
  a.send('publish', 'a', 'portable', profile); b.send('subscribe', 'b', 'portable');
  assert.equal(a.events[0].data.type, 'peers'); assert.equal(f.emitted.at(-1).data.type, 'peer');
  const diagnostic = await f.module.testStunTurn();
  assert.equal(diagnostic.probeAvailable, false); assert.equal(diagnostic.stun, false); assert.equal(diagnostic.turn, false);
  assert.ok(!JSON.stringify(diagnostic).includes('private path'));
});
test('legacy publish/subscribe routes offer, answer and ICE without changing event shapes', () => {
  const f = fixture(), a = f.socket('a'), b = f.socket('b');
  a.send('publish', 'a', 'privateCall_a', profile); b.send('subscribe', 'b', 'privateCall_a');
  assert.equal(a.events[0].data.type, 'peers'); assert.equal(f.emitted.at(-1).data.type, 'peer');
  a.send('messagePeer', { type: 'offer', from: 'a', target: 'b', channel: 'privateCall_a', content: { type: 'offer', sdp: 'fixture' } });
  assert.equal(f.emitted.at(-1).id, 'b'); assert.equal(f.emitted.at(-1).data.content.sdp, 'fixture');
  b.send('messagePeer', { type: 'answer', from: 'b', target: 'a', channel: 'privateCall_a' }); assert.equal(f.emitted.at(-1).id, 'a');
  b.send('messagePeer', { type: 'candidate', from: 'b', target: 'a', channel: 'privateCall_a', candidate: {} }); assert.equal(f.emitted.at(-1).data.type, 'candidate');
});
test('bitrate aliases and framerate limits reject once; refreshed account object is used', () => {
  const f = fixture(), a = f.socket('a');
  a.send('publish', 'a', 'limited', { ...profile, videoBitrate: 999 }); assert.equal(a.events.at(-1).event, 'publishError');
  assert.equal(f.updates.filter(x => x[1]?.operationFailure).length, 1);
  a.send('publish', 'a', 'limited', { ...profile, frameRate: 30 }); assert.equal(a.events.at(-1).event, 'publishError');
  f.accounts.fixture.plan.bitrate = 1200; a.send('publish', 'a', 'limited', { ...profile, videoBitrate: 1000 }); assert.equal(f.channels.limited.bitrate, 1000);
});
test('normal unpublish and interrupted sockets clean all channels and attribute private-call duration', () => {
  const f = fixture(), a = f.socket('a'), b = f.socket('b');
  for (const channel of ['private_A', 'private_B']) { a.send('publish', 'a', channel, profile); b.send('subscribe', 'b', channel); f.channels[channel].durationStart -= 2000; f.connections[channel].b.durationStart -= 2000; }
  a.send('unpublish', 'a', 'private_A'); assert.ok(!f.channels.private_A);
  f.module.cleanupSocket(a); f.module.cleanupSocket(b);
  assert.equal(Object.keys(f.connections).length, 0); assert.equal(Object.keys(f.channels).length, 0);
  const durations = f.updates.filter(x => x[1]?.duration); assert.equal(durations.length, 2); assert.ok(durations.every(x => x[0] === 'owned'));
  assert.equal(f.updates.filter(x => x[1]?.durationPlay).length, 2);
  f.module.cleanupSocket(a); assert.equal(f.updates.filter(x => x[1]?.duration).length, 2);
});
test('malformed signaling does not crash and unrelated sockets cannot unpublish', () => {
  const f = fixture(), a = f.socket('a'), b = f.socket('b'); a.send('publish', 'a', 'x', profile);
  b.send('messagePeer', null); b.send('message', null); b.send('unpublish', 'a', 'x'); assert.ok(f.channels.x);
});
test('native publish enforces canonical, legacy and conflicting positive frame-rate ceilings consistently',()=>{
 for(const [plan,denied] of [[{frameRate:15},true],[{framerate:15},true],[{frameRate:30,framerate:15},true],[{frameRate:15,framerate:30},true],[{frameRate:30},false]]){
  const f=fixture(),a=f.socket('a');delete f.accounts.fixture.plan.framerate;Object.assign(f.accounts.fixture.plan,plan);
  a.send('publish','a','frameRateCase',{...profile,frameRate:20});assert.equal(a.events.at(-1).event==='publishError',denied);
 }
});

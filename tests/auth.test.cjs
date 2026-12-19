'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createAuthentication } = require('../modules/auth.cjs');
function fixture(extra = {}) {
  const a = { name: 'owned', id: 1, token: 'synthetic-token', properties: { loginURL: 'https://callback.invalid' }, plan: { connections: 2 } };
  const records = [];
  const auth = createAuthentication({ getAccounts: () => ({ [a.token]: a }), getAccountsByName: () => ({ owned: a }),
    callback: async () => ({ login: true }), record: (...args) => records.push(args), ...extra });
  function socket(id, namespace = '/', data = { account: 'owned', user: id, pin: 'fixture' }) {
    const socket = new EventEmitter(); socket.id = id; socket.nsp = { name: namespace }; socket.handshake = { auth: data };
    socket.conn = new EventEmitter(); socket.conn.readyState = 'open'; return socket;
  }
  const login = s => new Promise(resolve => auth.authenticate(s, resolve));
  return { a, auth, records, socket, login };
}
test('accepted only after connection; disconnect counts once across both close events', async () => {
  const f = fixture(), s = f.socket('one'); assert.equal(await f.login(s), undefined);
  assert.equal(f.records.filter(x => x[1] === 'connects').length, 0);
  s.markAccepted(); s.emit('disconnect'); s.conn.emit('close');
  assert.equal(f.records.filter(x => x[1] === 'connects').length, 1);
  assert.equal(f.records.filter(x => x[1] === 'disconnects').length, 1); assert.equal(f.auth.count('owned'), 0);
});
test('concurrent callback admissions cannot oversubscribe sockets awaiting connection', async () => {
  const f = fixture(); const sockets = [1, 2, 3, 4].map(x => f.socket(String(x)));
  const results = await Promise.all(sockets.map(f.login)); assert.equal(results.filter(x => !x).length, 2);
  assert.equal(f.auth.count('owned'), 2); assert.equal(f.records.filter(x => x[3] === 'connection_limit').length, 2);
});
test('callback false, malformed, timeout, HTTP denial and network errors have bounded reasons', async () => {
  for (const [response, reason] of [[false, 'callback_denied'], [null, 'callback_error'], ['timeout', 'callback_timeout'], ['403', 'callback_denied'], ['network', 'callback_network']]) {
    const f = fixture({ callback: async () => {
      if (response === 'timeout') throw Object.assign(new Error('sensitive URL'), { code: 'ECONNABORTED' });
      if (response === '403') throw Object.assign(new Error('private'), { response: { status: 403 } });
      if (response === 'network') throw new Error('private request body');
      return response === false ? { login: false, message: 'private' } : response;
    } });
    const error = await f.login(f.socket('one')); assert.equal(error.message, 'ERROR: Authentication error');
    assert.equal(f.records.at(-1)[3], reason); assert.equal(f.auth.count('owned'), 0);
  }
});
test('unidentified token/name attempts cannot fabricate account statistics', async () => {
  const f = fixture(); await f.login(f.socket('one', '/', { token: 'wrong', account: 'owned' }));
  await f.login(f.socket('two', '/', { token: '__proto__' })); assert.equal(f.records.length, 0);
});
test('missing callback, suspension and bitrate denial remain separate from accepted totals', async () => {
  const f = fixture(); delete f.a.properties.loginURL; await f.login(f.socket('a')); assert.equal(f.records.at(-1)[3], 'missing_callback');
  f.a.properties.loginURL = 'https://callback.invalid'; f.a.properties.suspended = true;
  await f.login(f.socket('b')); assert.equal(f.records.at(-1)[3], 'suspended');
  const g = fixture({ usage: () => ({ bitrate: 90, audioBitrate: 10 }) }); g.a.plan.totalBitrate = 100;
  await g.login(g.socket('c')); assert.equal(g.records.at(-1)[3], 'bitrate_limit');
});
test('conference requires trusted short-lived claims and rejects token auth', async () => {
  const f = fixture(); assert.ok(await f.login(f.socket('a', '/conference')));
  assert.equal(f.records.at(-1)[3], 'invalid_claims');
  assert.ok(await f.login(f.socket('b', '/conference', { token: 'synthetic-token' })));
  const g = fixture({ callback: async () => ({ login: true, conference: { version: 1, room: 'Meeting', role: 'guest', maxParticipants: 4, expires: Math.floor(Date.now() / 1000) + 60 } }) });
  const s = g.socket('a', '/conference'); assert.equal(await g.login(s), undefined); assert.equal(s.conference.role, 'guest');
});
test('account revoked during callback and transport closed before admission are not accepted', async () => {
  const f = fixture({ callback: async () => { f.a.properties.suspended = true; return { login: true }; } });
  assert.ok(await f.login(f.socket('one'))); assert.equal(f.auth.count('owned'), 0);
  const g = fixture(), s = g.socket('gone'); s.conn.readyState = 'closed'; assert.ok(await g.login(s)); assert.equal(g.auth.count('owned'), 0);
});
test('domain rejections cannot be confused with publication attempts', async () => {
  const mismatch = fixture({ domainAllowed: () => false });
  assert.ok(await mismatch.login(mismatch.socket('alice')));
  assert.equal(mismatch.records.at(-1)[3], 'domain_denied');
  const proof = fixture({ accountState: () => ({state: 'active', enforced: true}) });
  proof.a.lifecycle = {policy: {require_domain: true}};
  assert.ok(await proof.login(proof.socket('bob', '/', {token: proof.a.token})));
  assert.equal(proof.records.at(-1)[3], 'domain_proof_required');
  for (const f of [mismatch, proof]) {
    assert.equal(f.records.filter(row => row[1] === 'rejects').length, 1);
    assert.ok(!f.records.some(row => row[1] === 'operationFailures' || row[1] === 'connects'));
  }
});

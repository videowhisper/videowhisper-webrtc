const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createPrivateCalls } = require('../modules/private-calls.cjs');

test('named-pair requests serialize a performer and revoke every route on end', (t) => {
  let clock = 100_000, owner, endedRoom;
  const events = [];
  const calls = createPrivateCalls({
    io: { to: id => ({ emit: (event, body) => events.push({ id, event, body }) }) },
    publisher: () => owner, revoke: room => { endedRoom = room; }, enabled: true, now: () => clock,
  });
  t.after(() => calls.close());
  function socket(id, user = id, site = 'test.example') {
    const handlers = new Map();
    const client = { id, user, account: 'account', callbackSite: site, rooms: new Set(['live1']), on: (e, f) => handlers.set(e, f),
      act(action, fields = {}) {
        let result;
        handlers.get('privateCall')({ action, channel: 'live1', ...fields }, value => { result = value; });
        return result;
      },
      disconnect: () => handlers.get('disconnect')(),
    };
    calls.setup(client);
    return client;
  }
  const host = socket('host'), viewer = socket('viewer'), rival = socket('rival'), stranger = socket('outside', 'viewer', 'other.example');
  owner = { socketId: 'host', account: 'account' };
  for (const s of [host, viewer, rival, stranger]) assert.ok(s.act('watch').ok);
  assert.ok(!viewer.act('availability', { available: true }).ok);
  assert.ok(host.act('availability', { available: true }).ok);
  assert.ok(!stranger.act('request').ok);
  viewer.rooms.delete('live1');
  assert.equal(viewer.act('request').ok, false);
  viewer.rooms.add('live1');
  const cancelled = viewer.act('request').request;
  assert.equal(viewer.act('request').request.id, cancelled.id);
  assert.equal(viewer.act('cancel', { id: cancelled.id }).request.phase, 'cancelled');
  clock += 3_000;
  const declined = viewer.act('request').request;
  assert.equal(host.act('decline', { id: declined.id }).request.phase, 'declined');
  clock += 3_000;
  const expired = viewer.act('request').request;
  clock += 46_000;
  assert.equal(host.act('accept', { id: expired.id }).ok, false);
  const displaced = viewer.act('request').request;
  const chosen = rival.act('request').request;
  assert.ok(host.act('accept', { id: chosen.id }).ok);
  assert.ok(!host.act('accept', { id: displaced.id }).ok);
  assert.equal(host.act('stopped', { id: chosen.id }).error, 'broadcast_still_live');
  assert.equal(calls.allow(host, 'live1', 'publish'), false);
  owner = null;
  const room = host.act('stopped', { id: chosen.id }).request.room;
  assert.ok(room.startsWith('vw-private-'));
  assert.equal(calls.allow(viewer, room, 'room'), false);
  for (const op of ['subscribe', 'signal', 'publish']) assert.equal(calls.allow(stranger, room + ':host', op), false);
  assert.equal(calls.allow(stranger, [room + ':host'], 'subscribe'), false);
  assert.equal(calls.allow(stranger, [room], 'room'), false);
  assert.equal(calls.allow(host, room + ':host', 'publish'), true);
  assert.equal(calls.allow(host, room + ':rival', 'publish'), false);
  assert.equal(calls.allow(rival, room + ':host', 'subscribe'), true);
  assert.equal(events.some(({ id, body }) => id === 'viewer' && body.room === room), false);
  rival.disconnect();
  assert.equal(calls.allow(rival, room, 'room'), false);
  const rejoin = socket('rival-2', 'rival');
  assert.ok(rejoin.act('watch').requests.find(item => item.room === room));
  assert.ok(calls.allow(rejoin, room, 'room'));
  assert.ok(rejoin.act('end', { id: chosen.id }).ok);
  assert.equal(endedRoom, room);
  assert.ok(!calls.allow(host, room + ':host', 'signal'));
  assert.ok(calls.allow(host, 'live1', 'publish'));
});

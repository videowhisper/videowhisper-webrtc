'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resourceStatus } = require('../modules/status-resources.cjs');

test('active scope filters loaded accounts by live activity before pagination', async () => {
  const idle = Array.from({ length: 30 }, (_, index) => `idle-${String(index).padStart(2, '0')}`);
  const live = ['live-broadcast', 'live-connection', 'live-dash', 'live-hls', 'live-player',
    'live-restream', 'live-rtmp', 'live-socket', 'live-viewer'];
  const options = {
    accounts: Object.fromEntries([...idle, ...live].map(name => [name, { plan: { connections: 10 } }])),
    stats: {
      'idle-00': { connects: 12, rejects: 9, bitrate: 250 },
      'idle-01': { players: 0, nginxHlsViewers: 0 },
      'live-broadcast': { broadcasters: '1' },
      'live-connection': { connections: 1 },
      'live-dash': { nginxDashViewers: 1 },
      'live-hls': { nginxHlsViewers: 1 },
      'live-player': { players: 1 },
      'live-rtmp': { nginxStreams: 1 },
      'live-viewer': { nginxPlayers: 1 },
      'unloaded': { broadcasters: 1 },
    },
    session: new Map([['idle-00', { rejects: 9, operationFailures: 1 }]]),
    admittedSockets: [{ account: 'live-socket' }, { account: 'live-socket' }, { account: 'unloaded' }],
    restream: account => ({ workers: account === 'live-restream' ? 1 : 0, failed: account === 'idle-00' ? 5 : 0 }),
    limits: {}, page: 1, search: '', nginxViewerWindowSeconds: 60,
  };

  const all = await resourceStatus(options);
  assert.equal(all.accounts.scope, 'all');
  assert.equal(all.accounts.total, 39);
  assert.deepEqual(all.accounts.rows.map(row => row.account), idle.slice(0, 25));

  const active = await resourceStatus({ ...options, scope: 'active' });
  assert.equal(active.accounts.scope, 'active');
  assert.equal(active.accounts.total, live.length);
  assert.equal(active.accounts.loadedTotal, 39);
  assert.deepEqual(active.accounts.rows.map(row => row.account), live);
  assert.equal(active.accounts.rows.find(row => row.account === 'live-socket').acceptedSockets, 2);
  assert.equal(active.signaling.events.rejects, 9);
  assert.equal(active.turn.state, 'not_configured');

  const search = await resourceStatus({ ...options, scope: 'active', search: 'LIVE-d', page: 3 });
  assert.equal(search.accounts.page, 1);
  assert.equal(search.accounts.total, 1);
  assert.equal(search.accounts.loadedTotal, 39);
  assert.deepEqual(search.accounts.rows.map(row => row.account), ['live-dash']);
});

test('active pagination retains the later rows when more than 25 accounts are active', async () => {
  const names = Array.from({ length: 26 }, (_, index) => `live-${String(index).padStart(2, '0')}`);
  const result = await resourceStatus({
    accounts: Object.fromEntries(names.map(name => [name, {}])),
    stats: Object.fromEntries(names.map(name => [name, { players: 1 }])),
    restream: () => null, limits: {}, page: 2, search: '', scope: 'active',
  });
  assert.equal(result.accounts.total, 26);
  assert.equal(result.accounts.page, 2);
  assert.deepEqual(result.accounts.rows.map(row => row.account), [names[25]]);
});

test('review scope finds issues on idle accounts and flags measured plan pressure', async () => {
  const now = Date.parse('2026-12-09T08:00:00Z');
  const result = await resourceStatus({
    accounts: {
      'errors-only': {},
      'idle': { plan: { connections: 5 } },
      'near-socket-limit': { plan: { connections: 5 } },
      'restream-failed': {},
      'at-bitrate-limit': { plan: { totalBitrate: 500 } },
      'uncapped': { plan: { connections: 0, totalBitrate: 0 } },
    },
    stats: { 'at-bitrate-limit': { bitrate: 420, audioBitrate: 80 }, 'uncapped': { bitrate: 2000 } },
    admittedSockets: Array.from({ length: 4 }, () => ({ account: 'near-socket-limit' })),
    session: new Map([['errors-only', { rejects: 1 }]]),
    restream: account => ({ workers: 0, failed: account === 'restream-failed' ? 1 : 0 }),
    statisticsHealth: { pendingBatches: 1, oldestPendingAt: '2026-12-09T07:57:59Z', lastError: null, droppedEvents: 0 },
    limits: {}, page: 1, search: '', scope: 'review', now,
  });
  assert.equal(result.accounts.loadedTotal, 6);
  assert.equal(result.accounts.total, 4);
  assert.deepEqual(Object.fromEntries(result.accounts.rows.map(row => [row.account, row.issues])), {
    'at-bitrate-limit': ['bitrate_limit'],
    'errors-only': ['signaling_events'],
    'near-socket-limit': ['socket_limit'],
    'restream-failed': ['restream_errors'],
  });
  assert.equal(result.signaling.acceptedSockets, 4);
  assert.equal(result.statistics.reviewNeeded, true);
  assert.equal(result.statistics.pendingBatches, 1);
});

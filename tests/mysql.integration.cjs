'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { counters, peaks } = require('../modules/statistics.cjs');
test('isolated MySQL: schema, idempotency, rollback, concurrent instances and legacy compatibility', { skip: !process.env.VWS_TEST_DB_PORT }, async () => {
  // Deliberately fixed loopback fixture: never inherit production DB configuration.
  Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_PORT: process.env.VWS_TEST_DB_PORT, DB_USER: 'root', DB_PASSWORD: process.env.VWS_TEST_DB_PASSWORD || '', DB_NAME: 'vws_fixture', NODE_ENV: 'production' });
  const Database = require('../modules/database.js'), db = new Database();
  try {
    await db.schemaReady; await db.ensureStatisticsSchema();
    const start = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString(), end = new Date(Date.parse(start) + 3600000).toISOString();
    const batch = (accountId = 777001, instanceId = randomUUID()) => ({ schemaVersion: 2, batchId: randomUUID(), instanceId, accountId, intervalStart: start, intervalEnd: end,
      metrics: { ...Object.fromEntries([...counters, ...peaks].map(k => [k, 0])), connects: 1, attempts: 1, maxConnections: 2 }, reasons: {} });
    const a = batch();
    a.metrics.operationFailures = 1;
    a.reasons = { publish_denied: 1, publish_identity: 1 };
    await assert.rejects(db.ingestStatistics({ ...batch(), reasons: { publish_unknown: 1 } }), /Invalid reason/);
    await Promise.all([db.ingestStatistics(a), db.ingestStatistics(a), db.ingestStatistics(a)]);
    let rows = await db.query('SELECT connects FROM stats WHERE accountId = ?', [a.accountId]); assert.equal(rows[0].connects, 1);
    const b = batch(a.accountId); await db.ingestStatistics(b);
    const summary = await db.statisticsSummary(a.accountId, 24); assert.equal(summary.intervals[0].metrics.connects, 2); assert.equal(summary.intervals[0].instances, 2);
    rows = await db.query('SELECT connects FROM stats WHERE accountId = ?', [a.accountId]); assert.equal(rows[0].connects, 2);
    assert.equal(summary.intervals[0].metrics.operationFailures, 1);
    assert.deepEqual(summary.intervals[0].reasons, { publish_denied: 1, publish_identity: 1 });
    const fail = batch(777002), original = db.upsertStats;
    db.upsertStats = async () => { throw new Error('Synthetic transaction failure'); };
    await assert.rejects(db.ingestStatistics(fail)); db.upsertStats = original;
    rows = await db.query('SELECT batchId FROM stats_v2_batches WHERE batchId = ?', [fail.batchId]); assert.equal(rows.length, 0);
    await db.ingestStatistics(fail); await db.ingestStatistics(fail);
    rows = await db.query('SELECT connects FROM stats WHERE accountId = ?', [fail.accountId]); assert.equal(rows[0].connects, 1);
    // Historical records retain their original bytes/values, including inaccurate old totals.
    await db.upsertStats({ accountId: 777003, intervalStart: new Date('2025-01-01T00:00:00Z'), intervalEnd: new Date('2025-01-01T01:00:00Z'), connects: 999 });
    await db.ingestStatistics(batch(777003));
    rows = await db.query("SELECT connects FROM stats WHERE accountId = ? AND intervalStart = '2025-01-01 00:00:00'", [777003]); assert.equal(rows[0].connects, 999);
    await assert.rejects(db.ingestStatistics({ ...batch(), intervalEnd: start }));
    assert.equal((await db.statisticsSummary(123456, 24)).intervals.length, 0);
  } finally {
    await db.query('DELETE FROM stats WHERE accountId BETWEEN 777001 AND 777003');
    await db.query('DELETE FROM stats_v2 WHERE accountId BETWEEN 777001 AND 777003');
    await db.query('DELETE FROM stats_v2_batches WHERE accountId BETWEEN 777001 AND 777003');
    await db.close();
  }
});

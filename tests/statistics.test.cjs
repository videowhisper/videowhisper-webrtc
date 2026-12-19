'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Statistics, utcHour } = require('../modules/statistics.cjs');
function fixture(t, extra = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vws-stats-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const seen = new Map(); let count = 0;
  const options = { directory, resolveAccount: name => name === 'owned' ? 7 : null,
    ingest: async batch => { if (!seen.has(batch.batchId)) { seen.set(batch.batchId, batch); count += batch.metrics.connects; } }, ...extra };
  return { stats: new Statistics(options), options, seen, get count() { return count; } };
}
test('flushes only detached deltas; repeats and concurrent calls do not inflate totals', async t => {
  const f = fixture(t); f.stats.add('owned', 'connects');
  await Promise.all([f.stats.flush(), f.stats.flush(), f.stats.flush()]);
  await f.stats.flush(); assert.equal(f.count, 1); assert.equal(f.seen.size, 1);
  f.stats.add('owned', 'connects', 2); await f.stats.flush(); assert.equal(f.count, 3);
});
test('events during ingestion remain in the next batch', async t => {
  let release; const wait = new Promise(resolve => { release = resolve; });
  const f = fixture(t, { ingest: async () => wait }); f.stats.add('owned', 'connects');
  const flush = f.stats.flush(); f.stats.add('owned', 'connects', 4); release(); await flush;
  assert.equal([...f.stats.active.values()][0].metrics.connects, 4);
});
test('uncertain DB result survives process recreation with the same ID', async t => {
  const committed = new Set(); let total = 0, once = true;
  const f = fixture(t, { ingest: async batch => {
    if (!committed.has(batch.batchId)) { committed.add(batch.batchId); total += batch.metrics.connects; }
    if (once) { once = false; throw new Error('Lost COMMIT acknowledgement'); }
  } });
  f.stats.add('owned', 'connects'); await f.stats.flush(); assert.equal(f.stats.files().length, 1);
  const restarted = new Statistics(f.options); assert.equal(restarted.instanceId, f.stats.instanceId);
  await restarted.flush(); assert.equal(restarted.files().length, 0); assert.equal(total, 1);
});
test('UTC boundary, day/DST transitions and clock rollback keep separate hour keys', async t => {
  let now = Date.parse('2026-10-25T00:59:59Z');
  const f = fixture(t, { now: () => now }); f.stats.add('owned', 'connects');
  now += 1000; f.stats.add('owned', 'connects'); now -= 3600000; f.stats.add('owned', 'connects');
  assert.equal(f.stats.active.size, 2); await f.stats.flush(); assert.equal(f.count, 3);
  assert.equal(utcHour(Date.parse('2026-11-11T00:00:00Z')), Date.parse('2026-11-11T00:00:00Z'));
});
test('duration splits at exact UTC boundary; peaks are not event totals', async t => {
  const f = fixture(t); f.stats.duration('owned', 'duration', Date.parse('2026-11-10T23:59:58Z'), Date.parse('2026-11-11T00:00:03Z'));
  assert.deepEqual([...f.stats.active.values()].map(x => x.metrics.duration), [2, 3]);
  f.stats.sample('owned', { maxConnections: 4 }); f.stats.sample('owned', { maxConnections: 2 });
  assert.equal([...f.stats.active.values()].at(-1).metrics.maxConnections, 4);
});
test('capacity is bounded and observable; pending files are never discarded', async t => {
  const f = fixture(t, { maxFiles: 1, maxActive: 1, ingest: async () => { throw new Error('DB down'); } });
  f.stats.add('owned', 'connects'); await f.stats.flush(); f.stats.add('owned', 'connects'); await f.stats.flush();
  assert.equal(f.stats.files().length, 1); assert.equal(f.stats.active.size, 1);
  f.stats.add('owned', 'connects', 1, undefined, Date.now() + 3600000); assert.equal(f.stats.health().droppedEvents, 1);
});
test('unknown accounts and unallowlisted reason text cannot enter durable diagnostics', async t => {
  const f = fixture(t); f.stats.add('unknown', 'rejects'); f.stats.add('owned', 'rejects', 1, 'token=secret; room=private');
  await f.stats.flush(); const text = JSON.stringify([...f.seen.values()]);
  assert.ok(!text.includes('secret')); assert.ok(!text.includes('unknown')); assert.equal(f.seen.size, 1);
});
test('unchanged or zero sampled peaks do not create empty repeated batches', async t => {
  const f = fixture(t); f.stats.sample('owned', { maxConnections: 0 }); assert.equal(f.stats.active.size, 0);
  f.stats.sample('owned', { maxConnections: 3 }); await f.stats.flush();
  f.stats.sample('owned', { maxConnections: 3 }); await f.stats.flush(); assert.equal(f.seen.size, 1);
  f.stats.sample('owned', { maxConnections: 4 }); await f.stats.flush(); assert.equal(f.seen.size, 2);
});
test('publish breakdown is a subset and the existing total survives an outbox retry', async t => {
  const {publishReason} = require('../modules/statistics.cjs');
  const f = fixture(t);
  const retry = new Statistics({...f.options, ingest: async () => { throw Error('offline'); }});
  for (const key of ['identity', 'width', 'height', 'unknown-private-value', '__proto__']) {
    retry.add('owned', 'operationFailures', 1, publishReason(key));
  }
  retry.add('owned', 'operationFailures', 1, 'subscribe_denied');
  retry.add('owned', 'operationFailures', 1, 'publish_denied');
  retry.add('unknown-account', 'operationFailures', 1, 'publish_identity');
  await retry.flush(); assert.equal(retry.health().pendingBatches, 1);
  const reader = new Statistics(f.options);
  await reader.flush(); await reader.flush();
  assert.equal(f.seen.size, 1);
  const [record] = f.seen.values();
  assert.equal(record.metrics.operationFailures, 7);
  assert.deepEqual(record.reasons, {publish_denied: 6, publish_identity: 1, publish_resolution: 2, subscribe_denied: 1});
  assert.equal(reader.health().pendingBatches, 0);
});
test('domain proof and domain mismatch remain admission rejections, separate from publish failures', async t => {
  const f = fixture(t);
  for (const reason of ['domain_denied', 'domain_proof_required']) f.stats.add('owned','rejects',1,reason);
  await f.stats.flush();
  const [record] = f.seen.values();
  assert.equal(record.metrics.rejects, 2);
  assert.equal(record.metrics.operationFailures, 0);
  assert.deepEqual(record.reasons, {domain_denied: 1, domain_proof_required: 1});
});

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const HOUR = 3600000;
const counters = ['attempts', 'connects', 'disconnects', 'rejects', 'operationFailures', 'duration', 'durationPlay'];
const peaks = ['maxConnections', 'maxVideoBitrate', 'maxAudioBitrate', 'maxPlayers', 'maxBroadcasters', 'maxAcceptedSockets'];
const reasons = new Set(['account_unavailable', 'missing_callback', 'domain_denied', 'domain_proof_required', 'callback_denied', 'callback_timeout', 'callback_network', 'callback_error', 'connection_limit', 'bitrate_limit', 'suspended', 'invalid_claims', 'publish_denied', 'subscribe_denied', 'legacy_operation_rejected']);
// One primary cause per denied publication, chosen in validation order. Only
// server-owned labels may enter an aggregate, never a peer, channel or payload.
const publishCauses = new Map([
  ['identity', 'publish_identity'], ['nameRestricted', 'publish_channel_name'],
  ['width', 'publish_resolution'], ['height', 'publish_resolution'],
  ['bitrate', 'publish_video_bitrate'], ['videoBitrate', 'publish_video_bitrate'],
  ['audioBitrate', 'publish_audio_bitrate'], ['frameRate', 'publish_frame_rate'],
  ['totalBitrate', 'publish_total_bitrate'], ['connections', 'publish_connections'],
  ['private', 'publish_private_call'], ['invalid', 'publish_invalid'],
  ['screen', 'publish_screen_disabled'], ['mode', 'publish_media_mode'],
  ['claim', 'publish_stream_claim']
]);
const publishReason = cause => publishCauses.get(cause) || 'publish_denied';
const publishDetails = new Set(publishCauses.values());
for (const key of publishDetails) reasons.add(key);
const utcHour = (now) => Math.floor(now / HOUR) * HOUR;
const blank = () => Object.fromEntries([...counters, ...peaks].map(k => [k, 0]));

// The fsynced outbox is immutable until the DB acknowledges its transaction.
// Active aggregates are in memory: abrupt termination can lose the last sample/flush window.
class Statistics {
  constructor({ directory, resolveAccount, ingest, now = Date.now, maxFiles = 512, maxBytes = 64 * 1024 * 1024, maxActive = 4096 }) {
    this.directory = directory; this.resolveAccount = resolveAccount; this.ingest = ingest; this.now = now;
    this.maxFiles = maxFiles; this.maxBytes = maxBytes; this.maxActive = maxActive;
    this.active = new Map(); this.session = new Map(); this.sampledPeaks = new Map(); this.running = null;
    this.lastSuccess = null; this.lastError = null; this.droppedEvents = 0;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    const instanceFile = path.join(directory, 'instance');
    if (!fs.existsSync(instanceFile)) this.atomicWrite(instanceFile, randomUUID());
    this.instanceId = fs.readFileSync(instanceFile, 'utf8').trim();
    if (!/^[a-f0-9-]{36}$/.test(this.instanceId)) throw new Error('Invalid statistics instance identity');
  }
  atomicWrite(file, contents) {
    const temporary = file + '.tmp';
    const fd = fs.openSync(temporary, 'w', 0o600);
    try { fs.writeFileSync(fd, contents); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    const dir = fs.openSync(this.directory, 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
  row(account, at = this.now()) {
    const id = this.resolveAccount(account);
    if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) return null;
    const start = utcHour(at), key = `${id}:${start}`;
    if (!this.active.has(key)) {
      if (this.active.size >= this.maxActive) { this.droppedEvents++; this.lastError = 'active_capacity'; return null; }
      this.active.set(key, { accountId: Number(id), intervalStart: new Date(start).toISOString(), intervalEnd: new Date(start + HOUR).toISOString(), metrics: blank(), reasons: {} });
    }
    return this.active.get(key);
  }
  add(account, field, amount = 1, reason, at) {
    if (!counters.includes(field) || !Number.isFinite(amount) || amount < 0) return;
    const row = this.row(account, at); if (!row) return;
    row.metrics[field] += amount;
    if (field === 'operationFailures' && publishDetails.has(reason)) {
      // Preserve the previous total for old readers. Detail counters are subsets.
      row.reasons.publish_denied = (row.reasons.publish_denied || 0) + amount;
      row.reasons[reason] = (row.reasons[reason] || 0) + amount;
    } else if (reasons.has(reason) && !publishDetails.has(reason)) {
      row.reasons[reason] = (row.reasons[reason] || 0) + amount;
    }
    if (!this.session.has(account)) this.session.set(account, blank());
    this.session.get(account)[field] += amount;
  }
  sample(account, data) {
    const key = `${this.resolveAccount(account)}:${utcHour(this.now())}`;
    const previous = this.sampledPeaks.get(key) || {};
    const changed = peaks.filter(field => Number.isFinite(data[field]) && data[field] > (previous[field] || 0));
    if (!changed.length) return; // Unchanged sampled peaks must not generate a batch every flush.
    const row = this.row(account); if (!row) return;
    for (const field of changed) { row.metrics[field] = Math.max(row.metrics[field], data[field]); previous[field] = data[field]; }
    this.sampledPeaks.set(key, previous);
    // Cache eviction can only repeat a maximum, never an additive event.
    while (this.sampledPeaks.size > this.maxActive) this.sampledPeaks.delete(this.sampledPeaks.keys().next().value);
  }
  duration(account, field, start, end) {
    if (!['duration', 'durationPlay'].includes(field) || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    // Bound malformed callers and divide time over UTC half-open intervals.
    start = Math.max(start, end - 7 * 24 * HOUR);
    while (start < end) {
      const next = Math.min(end, utcHour(start) + HOUR);
      this.add(account, field, (next - start) / 1000, undefined, start); start = next;
    }
  }
  files() { return fs.readdirSync(this.directory).filter(f => /^[a-f0-9-]{36}\.json$/.test(f)).sort(); }
  health() {
    const files = this.files();
    return { schemaVersion: 2, instanceId: this.instanceId, pendingBatches: files.length, activeIntervals: this.active.size,
      oldestPendingAt: files.length ? new Date(Math.min(...files.map(f => fs.statSync(path.join(this.directory, f)).mtimeMs))).toISOString() : null,
      lastSuccess: this.lastSuccess, lastError: this.lastError, droppedEvents: this.droppedEvents,
      activeWindowDurability: 'memory-until-outbox-flush', interval: 'UTC [start,end)', bitrate: 'configured-signaling-estimate' };
  }
  flush() {
    if (this.running) return this.running;
    this.running = this.flushOnce().finally(() => { this.running = null; });
    return this.running;
  }
  async flushOnce() {
    let writeError = null;
    let files = this.files();
    let bytes = files.reduce((sum, f) => sum + fs.statSync(path.join(this.directory, f)).size, 0);
    // Synchronous detach: no event can arrive between durable write and deleting its active row.
    for (const [key, row] of this.active) {
      const batch = { schemaVersion: 2, batchId: randomUUID(), instanceId: this.instanceId, ...row };
      const contents = JSON.stringify(batch);
      if (files.length >= this.maxFiles || bytes + Buffer.byteLength(contents) > this.maxBytes) { writeError = this.lastError = 'outbox_capacity'; break; }
      try { this.atomicWrite(path.join(this.directory, batch.batchId + '.json'), contents); }
      catch { writeError = this.lastError = 'outbox_write_failed'; break; }
      this.active.delete(key); files.push(batch.batchId + '.json'); bytes += Buffer.byteLength(contents);
    }
    for (const file of files) {
      try {
        const batch = JSON.parse(fs.readFileSync(path.join(this.directory, file), 'utf8'));
        if (batch.schemaVersion !== 2 || batch.batchId + '.json' !== file || !batch.metrics) throw new Error('Invalid batch');
        await this.ingest(batch);
        fs.unlinkSync(path.join(this.directory, file));
        this.lastSuccess = new Date(this.now()).toISOString(); this.lastError = writeError;
      } catch { this.lastError = 'ingest_failed'; break; }
    }
  }
}
module.exports = { Statistics, utcHour, counters, peaks, reasons, publishReason };

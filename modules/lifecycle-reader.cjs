'use strict';
const { evaluateLifecycle, normalizeDomain, DEFAULTS } = require('./lifecycle.cjs');
const crypto = require('node:crypto');
const { normalizeStreamingProperties } = require('./stream-properties.cjs');
const ALLOWED = new Set(['legacy', 'plan_changed', 'active', 'warning']);
const SELECT = `SELECT a.id,a.name,a.token,a.properties,a.lastAccess,a.planId,a.contactId,p.properties AS plan FROM accounts a LEFT JOIN plans p ON p.id=a.planId`;
function objectJSON(raw) {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (Array.isArray(value) && value.length === 0) return {}; // Legacy PHP empty property arrays carry no grants.
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid account object');
  return value;
}
function policyJSON(raw) {
  const p = objectJSON(raw);
  if (p.version !== 1 || typeof p.enabled !== 'boolean' || typeof p.require_domain !== 'boolean') throw new Error('Invalid trial policy');
  for (const [key, min, max] of [['initial_days',1,3650],['renewal_days',1,3650],['renewal_limit',0,100],['inactive_days',0,3650],['warning_days',0,365],['legacy_inactive_days',0,3650],['free_limit',0,100],['fallback_plan',0,2147483647]]) {
    if (!Number.isInteger(p[key]) || p[key] < min || p[key] > max) throw new Error('Invalid trial policy');
  }
  return p;
}
class LifecycleReader {
  constructor(db, { clock = () => Math.floor(Date.now()/1000), ttl = 30, capacity = 256, enforce = false } = {}) {
    this.db = db; this.clock = clock; this.ttl = ttl; this.capacity = capacity; this.enforce = enforce;
    this.cache = new Map(); this.pending = new Map(); this.config = null; this.clockOffset = 0;
  }
  async configuration() {
    // No runtime migration: absent ledger is legacy, other database failures remain failures.
    let rows;
    try { rows = await this.db.query('SELECT version,enabled FROM vws_lifecycle_config WHERE id=1'); }
    catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return { enabled:false, prepared:false }; throw e; }
    if (!rows[0]) return {enabled:false,prepared:false};
    if (Number(rows[0].version) !== 1 || ![0,1].includes(Number(rows[0].enabled))) throw new Error('Unsupported lifecycle configuration');
    const stamp = await this.db.query('SELECT UNIX_TIMESTAMP() AS now');
    const now = Number(stamp[0]?.now);
    if (!Number.isSafeInteger(now) || now < 1) throw new Error('Invalid lifecycle clock');
    this.clockOffset = now - this.clock();
    return { prepared:true, enabled:this.enforce && Number(rows[0].enabled) === 1 };
  }
  now() { return this.clock() + this.clockOffset; }
  state(account) {
    if (account.selfControl) {
      if (Number(account.selfControl.contact_id) !== Number(account.contactId) || ![0,1].includes(Number(account.selfControl.paused))) return {state:'unavailable',reason:'ownership_changed',enforced:true};
      if (Number(account.selfControl.paused) === 1) return {state:'paused',reason:'self_paused',enforced:true};
    }
    if (this.config?.enabled && account.lifecycle && Number(account.lifecycle.contact_id) !== Number(account.contactId)) return {state:'unavailable',reason:'ownership_changed',enforced:true};
    return evaluateLifecycle(account.lifecycle || null, account.lifecycle?.policy || DEFAULTS, this.now(), account.planId, Boolean(this.config?.enabled), Boolean(account.properties?.suspended));
  }
  permitted(account) { return ALLOWED.has(this.state(account).state); }
  decode(row, ledger, control) {
    const result = { ...row, properties:objectJSON(row.properties || '{}'), plan:normalizeStreamingProperties(objectJSON(row.plan || '{}')) };
    if (control) result.selfControl = control;
    if (ledger) {
      result.lifecycle = { ...ledger, version:1, policy:policyJSON(ledger.policy), last_activity_at:Number(row.lastActivityAt || 0) };
      if (typeof ledger.domain !== 'string' && Buffer.isBuffer(ledger.domain)) result.lifecycle.domain = ledger.domain.toString('utf8');
    }
    return result;
  }
  async controls(configuration, id = null) {
    try { return await this.db.query('SELECT account_id,contact_id,paused FROM vws_lifecycle_controls' + (id === null ? '' : ' WHERE account_id=?'), id === null ? [] : [id]); }
    catch(e) { if (e.code === 'ER_NO_SUCH_TABLE' && !configuration.enabled) return []; throw e; }
  }
  async load() {
    const configuration = await this.configuration();
    const rows = await this.db.query(configuration.prepared ? SELECT.replace('a.planId,', 'a.planId,a.domain,a.lastActivityAt,') : SELECT);
    const controls = configuration.prepared ? new Map((await this.controls(configuration)).map(r=>[Number(r.account_id),r])) : new Map();
    let records = new Map();
    if (configuration.enabled) records = new Map((await this.db.query('SELECT * FROM vws_lifecycle_records WHERE object_kind="account"')).map(r=>[Number(r.object_id),r]));
    const next = Object.create(null);
    const previous = this.config; this.config = configuration;
    try {
      for (const row of rows) {
        let account;
        try { account = this.decode(row, records.get(Number(row.id)), controls.get(Number(row.id))); } catch { continue; }
        if (typeof account.token === 'string' && account.token && this.permitted(account)) next[account.token] = account;
      }
      this.cache.clear(); return next;
    } catch(e) { this.config = previous; throw e; }
  }
  async resolve(kind, value) {
    if (!['token','name'].includes(kind) || typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_.-]+$/.test(value)) return null;
    // Hash cache keys so credentials are not retained in instrumentation/key dumps.
    const key = crypto.createHash('sha256').update(`${kind}:${value}`).digest('hex');
    const hit = this.cache.get(key);
    if (hit && hit.until > this.now()) return hit.value;
    if (this.pending.has(key)) return this.pending.get(key);
    if (this.pending.size >= 16) return null;
    const work = (async()=> {
      const config = await this.configuration();
      if (!config.prepared) return null;
      const rows = await this.db.query(SELECT.replace('a.planId,','a.planId,a.domain,a.lastActivityAt,') + ` WHERE BINARY a.${kind === 'token' ? 'token' : 'name'}=BINARY ? LIMIT 2`, [value]);
      if (rows.length !== 1) return null;
      const ledger = config.enabled ? (await this.db.query('SELECT * FROM vws_lifecycle_records WHERE object_kind="account" AND object_id=?', [rows[0].id]))[0] : null;
      let account;
      try { account = this.decode(rows[0], ledger, (await this.controls(config, rows[0].id))[0]); } catch { return null; }
      this.config = config;
      // Only a bounded lookup cache, never merged into the normal active map.
      this.cache.delete(key);
      this.cache.set(key, {until:this.now()+this.ttl,value:account});
      while (this.cache.size > this.capacity) this.cache.delete(this.cache.keys().next().value);
      return account;
    })().finally(()=>this.pending.delete(key));
    this.pending.set(key, work); return work;
  }
  async touch(token) {
    if (!this.config?.prepared) return this.db.query('UPDATE accounts SET lastAccess=CURDATE() WHERE BINARY token=BINARY ? AND (lastAccess IS NULL OR lastAccess<>CURDATE())',[token]);
    return this.db.query('UPDATE accounts SET lastAccess=CURDATE(),lastActivityAt=UNIX_TIMESTAMP() WHERE BINARY token=BINARY ? AND lastActivityAt<UNIX_TIMESTAMP()-60',[token]);
  }
  domainAllowed(account, site) {
    const state = this.state(account);
    if (!state.enforced || !account.lifecycle?.policy.require_domain) return true;
    // Callback proof carries the plugin's server-owned site. Browser Origin alone is never proof.
    return normalizeDomain(site) === account.lifecycle.domain;
  }
}
module.exports = { LifecycleReader, ALLOWED, policyJSON };

'use strict';
const { domainToASCII } = require('node:url');
const { isIP } = require('node:net');
const DAY = 86400;
const DEFAULTS = Object.freeze({ version: 1, enabled: false, initial_days: 60, renewal_days: 30, renewal_limit: 2, inactive_days: 30, warning_days: 5, legacy_inactive_days: 90, free_limit: 3, fallback_plan: 0, require_domain: true });

// Syntax is shared with CRM. A canonical host is never domain-ownership proof.
function normalizeDomain(input) {
  if (typeof input !== 'string' || input.length > 2048 || input.trim() !== input || /[\x00-\x20\\]/.test(input)) return null;
  let url;
  try { url = new URL(input.includes('://') ? input : `https://${input}`); } catch { return null; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.port && !['80', '443'].includes(url.port))) return null;
  let host = domainToASCII(url.hostname.replace(/\.+$/, '')).toLowerCase();
  if (host.startsWith('www.')) host = host.slice(4);
  if (!host || host.length > 253 || !host.includes('.') || isIP(host) || /\.\d+$/.test(host) || /\.(?:localhost|local|internal|invalid|test)$/.test(host)) return null;
  if (host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
  return host;
}

function integer(value, fallback = 0) {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^(?:0|[1-9][0-9]*)$/.test(String(value))) return fallback;
  const n = Number(value); return Number.isSafeInteger(n) ? n : fallback;
}

// Admission evaluates canonical, versioned ledger snapshots, not arbitrary client claims.
function evaluateLifecycle(record, policy, now, currentPlan, enforcement = false, otherSuspension = false) {
  const out = { contract: 1, state: 'legacy', reason: '', enforced: false, due_at: 0, remaining_seconds: null, renewable: false, renewals_remaining: 0 };
  if (otherSuspension) return { ...out, state: 'paused', reason: 'other_suspension' };
  if (!enforcement || !record || typeof record !== 'object' || Array.isArray(record) || !Object.keys(record).length || !policy?.enabled) return out;
  if (!Number.isSafeInteger(now) || now < 1 || integer(record.version) !== 1 || integer(record.plan_id) < 1) return { ...out, state: 'unavailable', reason: 'invalid_lifecycle' };
  if (integer(record.plan_id) !== integer(currentPlan)) return { ...out, state: 'plan_changed' };
  out.enforced = true;
  if ([true, 1, '1'].includes(record.self_paused)) return { ...out, state: 'paused', reason: 'self_paused' };
  if (policy.require_domain && !integer(record.verified_at)) return { ...out, state: 'verification_required', reason: 'domain_unverified' };
  const start = integer(record.starts_at), until = integer(record.expires_at);
  if (start < 1 || until <= start || start > now + 300) return { ...out, state: 'unavailable', reason: 'invalid_dates' };
  const used = integer(record.renewals);
  out.renewals_remaining = Math.max(0, integer(policy.renewal_limit) - used);
  const last = integer(record.last_activity_at);
  if (last > now + 300 || integer(record.renewed_at) > now + 300) return { ...out, state: 'unavailable', reason: 'activity_clock_review' };
  const anchor = Math.max(start, last, integer(record.renewed_at));
  const inactive = integer(policy.inactive_days) ? anchor + integer(policy.inactive_days) * DAY : 0;
  const due = inactive ? Math.min(until, inactive) : until;
  out.due_at = due;
  out.remaining_seconds = Math.max(0, due - now);
  if (due <= now) return { ...out, state: 'paused', reason: due === until ? 'trial_expired' : 'inactive', renewable: out.renewals_remaining > 0 };
  return { ...out, state: integer(policy.warning_days) && due - now <= integer(policy.warning_days) * DAY ? 'warning' : 'active' };
}

module.exports = { VERSION: 1, DAY, DEFAULTS, normalizeDomain, evaluateLifecycle };

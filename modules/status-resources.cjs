'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');

const relayLimits = ['min-port', 'max-port', 'user-quota', 'total-quota', 'max-bps', 'bps-capacity'];
const relayOutcomes = ['allocate_success', 'quota_486', 'capacity_508', 'relay_socket_errors'];
const planKeys = ['connections', 'totalBitrate', 'videoBitrate', 'audioBitrate'];
const countKeys = ['connections', 'players', 'broadcasters', 'nginxStreams'];
const maxSnapshotBytes = 8192;
const maxAgeMs = 5 * 60 * 1000;
const pendingStatisticsMaxAgeMs = 2 * 60 * 1000;
const planWarningRatio = 0.8;

function numbers(source, keys) {
  const values = {};
  for (const key of keys) {
    const value = source && Object.hasOwn(source, key) ? source[key] : undefined;
    if ((typeof value === 'string' && value.trim() !== '') || typeof value === 'number') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) values[key] = parsed;
    }
  }
  return values;
}

function nginxCounts(source) {
  const values = numbers(source, ['nginxStreams', 'nginxPlayers', 'nginxHlsViewers', 'nginxDashViewers']);
  const {
    nginxStreams: publishedStreams = 0, nginxPlayers: recentViewers = 0,
    nginxHlsViewers: hlsViewers = 0, nginxDashViewers: dashViewers = 0,
  } = values;
  return { publishedStreams, recentViewers, hlsViewers, dashViewers,
    otherViewers: Math.max(0, recentViewers - hlsViewers - dashViewers) };
}

async function turnSnapshot(file, now) {
  if (!file) return { state: 'not_configured', attribution: 'server' };
  try {
    const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let sample;
    try {
      const stat = await fd.stat();
      if (!stat.isFile() || stat.size < 2 || stat.size > maxSnapshotBytes) throw new Error('invalid snapshot');
      const buffer = Buffer.alloc(maxSnapshotBytes + 1);
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
      if (bytesRead > maxSnapshotBytes) throw new Error('invalid snapshot');
      sample = JSON.parse(buffer.toString('utf8', 0, bytesRead));
    } finally { await fd.close(); }
    const sampledAt = Date.parse(sample.sampledAt);
    if (!Number.isFinite(sampledAt) || sampledAt > now + 5000) throw new Error('invalid timestamp');
    if (now - sampledAt > maxAgeMs) return { state: 'stale', attribution: 'server' };
    const limits = numbers(sample.limits, relayLimits);
    const sockets = numbers(sample.relay_sockets_now, ['udp_endpoints', 'tcp_listeners']);
    const outcomes = numbers(sample.last_24h, relayOutcomes);
    const coverage = sample.last_24h?.coverage;
    if (Object.keys(limits).length !== relayLimits.length || Object.keys(sockets).length !== 2 ||
        !['24h', 'partial', 'unavailable'].includes(coverage) ||
        (coverage !== 'unavailable' && Object.keys(outcomes).length !== relayOutcomes.length)) {
      throw new Error('incomplete snapshot');
    }
    return {
      state: 'available', attribution: 'server', sampledAt: new Date(sampledAt).toISOString(),
      limits, sockets, coverage,
      outcomes: coverage === 'unavailable' ? null : outcomes,
      reviewNeeded: coverage !== '24h' || relayOutcomes.slice(1).some(key => outcomes[key] > 0),
    };
  } catch {
    return { state: 'unavailable', attribution: 'server' };
  }
}

async function resourceStatus({ accounts, stats, session, statisticsHealth, admittedSockets = [], restream, limits, page, search, scope = 'all', turnFile, nginxViewerWindowSeconds, now = Date.now() }) {
  const pageSize = 25;
  const loaded = Object.keys(accounts);
  const query = search.toLowerCase();
  let names = loaded.filter(name => name.toLowerCase().includes(query)).sort();
  const summary = Object.create(null);
  for (const [name, counters] of session || []) {
    if (!Object.hasOwn(accounts, name)) continue;
    for (const [key, value] of Object.entries(numbers(counters, ['rejects', 'operationFailures']))) {
      summary[key] = (summary[key] || 0) + value;
    }
  }
  const nginx = nginxViewerWindowSeconds ? nginxCounts() : null;
  if (nginx) {
    for (const accountStats of Object.values(stats)) {
      for (const [field, count] of Object.entries(nginxCounts(accountStats))) nginx[field] += count;
    }
  }
  const socketsByAccount = new Map();
  for (const { account } of admittedSockets) {
    socketsByAccount.set(account, (socketsByAccount.get(account) ?? 0) + 1);
  }
  const rowFor = account => {
    const accountStats = Object.hasOwn(stats, account) ? stats[account] : {};
    const bitrate = numbers(accountStats, ['bitrate', 'audioBitrate']);
    const configuredBitrateKbps = (bitrate.bitrate || 0) + (bitrate.audioBitrate || 0);
    const plan = numbers(accounts[account]?.plan, planKeys);
    const acceptedSockets = socketsByAccount.get(account) ?? 0;
    const events = session ? { rejects: 0, operationFailures: 0,
      ...numbers(session.get(account), ['rejects', 'operationFailures']) } : null;
    const workers = restream(account);
    const issues = [];
    if (plan.connections > 0 && acceptedSockets >= plan.connections * planWarningRatio) issues.push('socket_limit');
    if (plan.totalBitrate > 0 && configuredBitrateKbps >= plan.totalBitrate * planWarningRatio) issues.push('bitrate_limit');
    if (events?.rejects > 0 || events?.operationFailures > 0) issues.push('signaling_events');
    if (workers?.rejected > 0 || workers?.failed > 0) issues.push('restream_errors');
    return {
      account,
      counts: numbers(accountStats, countKeys),
      acceptedSockets, configuredBitrateKbps, limits: plan, events, issues,
      restream: workers,
      nginx: nginx ? nginxCounts(accountStats) : null,
    };
  };
  const matched = new Map();
  if (scope !== 'all') {
    for (const account of names) {
      const row = rowFor(account);
      const active = row.acceptedSockets > 0 || row.restream?.workers > 0 ||
        Object.values(row.counts).some(count => count > 0) ||
        (row.nginx && Object.values(row.nginx).some(count => count > 0));
      if (scope === 'active' ? active : row.issues.length > 0) {
        matched.set(account, row);
      }
    }
    names = [...matched.keys()];
    page = Math.min(page, Math.max(1, Math.ceil(names.length / pageSize)));
  }
  const sample = process.cpuUsage();
  const rows = names.slice((page - 1) * pageSize, page * pageSize).map(account => matched.get(account) ?? rowFor(account));
  const statistics = statisticsHealth ? {
    ...numbers(statisticsHealth, ['pendingBatches', 'droppedEvents']),
    lastSuccess: statisticsHealth.lastSuccess,
    reviewNeeded: Boolean(statisticsHealth.lastError || statisticsHealth.droppedEvents ||
      (statisticsHealth.oldestPendingAt && now - Date.parse(statisticsHealth.oldestPendingAt) > pendingStatisticsMaxAgeMs)),
  } : null;
  return {
    schema: 1, checkedAt: new Date(now).toISOString(),
    signaling: {
      rssBytes: process.memoryUsage.rss(),
      cpuSeconds: (sample.user + sample.system) / 1e6,
      uptimeSeconds: Math.floor(process.uptime()),
      acceptedSockets: [...socketsByAccount.values()].reduce((total, count) => total + count, 0),
      limits: numbers(limits, ['socketBytes', 'jsonBytes', 'requestTimeout', 'headersTimeout']),
      events: session ? { rejects: 0, operationFailures: 0, ...summary } : null,
    },
    turn: await turnSnapshot(turnFile, now),
    nginx: nginx ? { ...nginx, viewerWindowSeconds: nginxViewerWindowSeconds } : null,
    statistics,
    accounts: { scope, page, pageSize, loadedTotal: loaded.length, total: names.length, planWarningPercent: planWarningRatio * 100, rows },
  };
}

module.exports = { resourceStatus };

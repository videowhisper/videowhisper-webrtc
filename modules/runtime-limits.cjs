'use strict';

// Signaling and control JSON only. Media/file uploads use the host server or RTP.
function boundedInteger(env, key, fallback, min, max) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,8}$/.test(raw)) throw new Error('Invalid ' + key);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Out of range ' + key);
  return value;
}

function runtimeLimits(env = process.env) {
  const socketBytes = boundedInteger(env, 'VWS_SOCKET_MAX_BYTES', 1048576, 65536, 16777216);
  const jsonBytes = boundedInteger(env, 'VWS_HTTP_JSON_MAX_BYTES', 102400, 16384, 1048576);
  const requestTimeout = boundedInteger(env, 'VWS_HTTP_REQUEST_TIMEOUT_MS', 120000, 15000, 300000);
  const headersTimeout = boundedInteger(env, 'VWS_HTTP_HEADERS_TIMEOUT_MS', Math.min(30000, requestTimeout), 5000, 60000);
  if (headersTimeout > requestTimeout) throw new Error('HTTP headers timeout exceeds request timeout');
  return Object.freeze({ socketBytes, jsonBytes, requestTimeout, headersTimeout });
}

// Fixed-cardinality aggregate telemetry, never records payloads, account/socket
// identifiers, URLs, IP addresses or error text. Keep Node's default handling
// of parser/header timeouts (pre-request 408s are not observable here).
const dimensions = ['messageLE1KiB', 'messageLE16KiB', 'messageLE64KiB',
  'messageLE256KiB', 'messageLE1MiB', 'messageGT1MiB', 'http413', 'http408',
  'httpAborted', 'pingTimeout', 'wsPayloadRejected', 'transportError', 'engineHandshakeError'];
const fresh = () => Object.fromEntries(dimensions.map(name => [name, 0]));
function observeRuntime({ server, engine, limits, log = line => console.log(line), intervalMs = 300000 }) {
  let counts = fresh(), start = Date.now();
  const count = name => { if (counts[name] < Number.MAX_SAFE_INTEGER) counts[name]++; };
  // Engine.IO attaches its own request dispatcher; prepend an observer without
  // reading or consuming the body, and don't install a clientError listener.
  server.prependListener('request', (req, res) => {
    res.once('finish', () => {
      if (res.statusCode === 413) count('http413');
      if (res.statusCode === 408) count('http408');
    });
    res.once('close', () => { if (!res.writableFinished) count('httpAborted'); });
  });
  engine.on('connection_error', () => count('engineHandshakeError'));
  engine.on('connection', socket => {
    socket.on('packet', packet => {
      if (packet.type !== 'message') return;
      const data = packet.data;
      const bytes = typeof data === 'string' ? Buffer.byteLength(data) : Buffer.isBuffer(data) ? data.length : null;
      if (bytes === null) return;
      count(bytes <= 1024 ? 'messageLE1KiB' : bytes <= 16384 ? 'messageLE16KiB' :
        bytes <= 65536 ? 'messageLE64KiB' : bytes <= 262144 ? 'messageLE256KiB' :
        bytes <= 1048576 ? 'messageLE1MiB' : 'messageGT1MiB');
    });
    socket.on('close', (reason, detail) => {
      if (reason === 'ping timeout') count('pingTimeout');
      if (reason === 'transport error') {
        // Engine.IO wraps the ws error in Error(String(error)). Match only the
        // verified fixed library code/message, never output its contents.
        if (detail?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' ||
            detail?.description?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' ||
            ['RangeError: Max payload size exceeded', 'Error: Max payload size exceeded', 'Max payload size exceeded'].includes(detail?.message)) {
          count('wsPayloadRejected');
        } else count('transportError');
      }
    });
  });
  function flush() {
    const now = Date.now();
    const report = { schema: 1, at: new Date(now).toISOString(), windowSeconds: Math.round((now - start) / 1000), limits, counts };
    counts = fresh(); start = now;
    log('VW_RUNTIME_LIMITS ' + JSON.stringify(report));
    return report;
  }
  const timer = setInterval(flush, intervalMs);
  timer.unref();
  return { flush, stop: () => clearInterval(timer) };
}
module.exports = { runtimeLimits, observeRuntime };

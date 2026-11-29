'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');
const { runtimeLimits, observeRuntime } = require('../modules/runtime-limits.cjs');

test('signaling limits are bounded, with compatibility override', () => {
  assert.deepEqual(runtimeLimits({}), { socketBytes: 1048576, jsonBytes: 102400, requestTimeout: 120000, headersTimeout: 30000 });
  assert.equal(runtimeLimits({ VWS_SOCKET_MAX_BYTES: '2097152' }).socketBytes, 2097152);
  for (const value of ['0', '100000000', '-1', '1e6', 'NaN']) assert.throws(() => runtimeLimits({ VWS_SOCKET_MAX_BYTES: value }));
  assert.throws(() => runtimeLimits({ VWS_HTTP_REQUEST_TIMEOUT_MS: '15000', VWS_HTTP_HEADERS_TIMEOUT_MS: '30000' }));
  assert.equal(runtimeLimits({ VWS_HTTP_REQUEST_TIMEOUT_MS: '15000' }).headersTimeout, 15000);
});

test('aggregate observer does not retain content or install parser-error handler', () => {
  const server = new EventEmitter(), engine = new EventEmitter(), socket = new EventEmitter();
  const lines = [];
  const telemetry = observeRuntime({ server, engine, limits: runtimeLimits({}), log: line => lines.push(line) });
  try {
    engine.emit('connection', socket);
    socket.emit('packet', { type: 'message', data: 'synthetic secret marker' });
    socket.emit('packet', { type: 'message', data: Buffer.alloc(131072) });
    socket.emit('close', 'ping timeout');
    socket.emit('close', 'transport error', { message: 'untrusted diagnostic' });
    engine.emit('connection_error', { context: 'synthetic secret marker' });
    const res = new EventEmitter(); res.statusCode = 413; res.writableFinished = true;
    server.emit('request', {}, res); res.emit('finish'); res.emit('close');
    const aborted = new EventEmitter(); aborted.writableFinished = false;
    server.emit('request', {}, aborted); aborted.emit('close');
    const { counts } = telemetry.flush();
    assert.equal(counts.messageLE1KiB, 1); assert.equal(counts.messageLE256KiB, 1);
    assert.equal(counts.pingTimeout, 1); assert.equal(counts.transportError, 1);
    assert.equal(counts.engineHandshakeError, 1); assert.equal(counts.http413, 1); assert.equal(counts.httpAborted, 1);
    assert.equal(server.listenerCount('clientError'), 0);
    assert.ok(!lines[0].includes('secret marker') && !lines[0].includes('untrusted diagnostic'));
    assert.equal(telemetry.flush().counts.http413, 0);
  } finally { telemetry.stop(); }
});

// Explicitly isolated loopback fixture; no live data, no real app credentials.
test('actual Socket.IO and Express limits with anonymous aggregate counters', { timeout: 12000 }, async () => {
  const limits = runtimeLimits({});
  const app = express(); app.use(express.json({ limit: limits.jsonBytes }));
  app.post('/synthetic', (_req, res) => res.json({ accepted: true }));
  app.use((err, _req, res, _next) => res.status(err.status || 500).end());
  const server = http.createServer(app); server.requestTimeout = limits.requestTimeout; server.headersTimeout = limits.headersTimeout;
  const io = new Server(server, { maxHttpBufferSize: limits.socketBytes });
  const telemetry = observeRuntime({ server, engine: io.engine, limits, log: () => {} });
  io.on('connection', socket => socket.on('synthetic', (data, ack) => ack(data.length)));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`, clients = [];
  const attach = async transport => {
    const socket = connect(url, { transports: [transport], reconnection: false, timeout: 2000 }); clients.push(socket);
    await once(socket, 'connect'); return socket;
  };
  const send = (socket, value) => new Promise((resolve, reject) => socket.timeout(2000).emit('synthetic', value, (err, bytes) => err ? reject(err) : resolve(bytes)));
  try {
    assert.equal((await fetch(url+'/synthetic', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ message:'normal fixture' }) })).status, 200);
    assert.equal((await fetch(url+'/synthetic', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ message:'x'.repeat(102401) }) })).status, 413);
    for (const transport of ['websocket', 'polling']) {
      const socket = await attach(transport);
      assert.equal(await send(socket, 'x'.repeat(65536)), 65536);
      socket.disconnect();
    }
    const oversized = await attach('websocket');
    const dropped = once(oversized, 'disconnect');
    oversized.emit('synthetic', 'x'.repeat(1048577), () => {});
    await dropped;
    const pollingOversized = await attach('polling');
    const pollingDropped = once(pollingOversized, 'disconnect');
    pollingOversized.emit('synthetic', 'x'.repeat(1048577), () => {});
    await pollingDropped;
    const { counts } = telemetry.flush();
    assert.ok(counts.messageLE256KiB >= 2);
    assert.equal(counts.http413, 2);
    assert.equal(counts.wsPayloadRejected, 1);
  } finally {
    clients.forEach(s => s.disconnect()); telemetry.stop();
    await new Promise(resolve => io.close(resolve));
  }
});

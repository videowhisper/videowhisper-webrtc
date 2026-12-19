'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), https = require('node:https'), http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { io } = require('socket.io-client');
const mysql = require('mysql2/promise');
const root = path.resolve(__dirname, '..');
test('full isolated HTTPS runtime: health, both auth modes, conference signaling, diagnostics and shutdown', { skip: !process.env.VWS_TEST_DB_PORT, timeout: 45000 }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vws-runtime-'));
  const clients = []; let child, logs = '';
  const callback = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => {
      const data = JSON.parse(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ login: data.pin === 'fixture', conference: { version: 1, room: 'Meeting', role: data.user === 'host' ? 'host' : 'guest', maxParticipants: 4, expires: Math.floor(Date.now()/1000) + 60 } }));
    });
  });
  callback.listen(0, '127.0.0.1'); await once(callback, 'listening');
  const db = await mysql.createConnection({ host: '127.0.0.1', port: Number(process.env.VWS_TEST_DB_PORT), user: 'root', password: process.env.VWS_TEST_DB_PASSWORD || '', database: 'vws_fixture' });
  const apiKey = 'synthetic-runtime-api', token = 'synthetic-runtime-token';
  try {
    await db.query('INSERT INTO plans (id, name, properties) VALUES (777004, ?, ?) ON DUPLICATE KEY UPDATE properties = VALUES(properties)', ['Synthetic runtime', JSON.stringify({ connections: 10, bitrate: 500, framerate: 15, totalBitrate: 100000, audioBitrate: 32, width: 640, height: 360 })]);
    await db.query('INSERT INTO accounts (id, name, token, properties, planId) VALUES (777004, ?, ?, ?, 777004) ON DUPLICATE KEY UPDATE properties = VALUES(properties)', ['runtime_fixture', token, JSON.stringify({ loginURL: `http://127.0.0.1:${callback.address().port}` })]);
    fs.mkdirSync(path.join(directory, 'modules'));
    for (const file of ['server.js', 'modules/stream-properties.cjs', 'modules/webrtc.js', 'modules/database.js', 'modules/room.js', 'modules/auth.cjs', 'modules/private-calls.cjs', 'modules/status-resources.cjs', 'modules/lifecycle.cjs', 'modules/lifecycle-reader.cjs', 'modules/statistics.cjs', 'modules/conference.cjs', 'modules/runtime-limits.cjs']) fs.copyFileSync(path.join(root, file), path.join(directory, file));
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(directory, 'node_modules'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(directory, 'tls.key'), '-out', path.join(directory, 'tls.crt'), '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
    const ca = fs.readFileSync(path.join(directory, 'tls.crt'));
    fs.writeFileSync(path.join(directory, 'tls.pem'), ca);
    const port = 33942;
    child = spawn(process.execPath, ['server.js'], { cwd: directory, env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port), LISTEN_ADDRESS: '127.0.0.1', CERTIFICATE: path.join(directory, 'tls'), DB_HOST: '127.0.0.1', DB_PORT: process.env.VWS_TEST_DB_PORT, DB_NAME: 'vws_fixture', DB_USER: 'root', DB_PASSWORD: process.env.VWS_TEST_DB_PASSWORD || '', CONFERENCE_ENABLED: '1', API_KEY: apiKey, EXTRA_SECURITY: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', x => { logs += x; }); child.stderr.on('data', x => { logs += x; });
    const request = (url, headers = {}) => new Promise((resolve, reject) => {
      https.get(`https://127.0.0.1:${port}${url}`, { ca, headers, timeout: 3000 }, res => {
        let text = ''; res.on('data', x => { text += x; }); res.on('end', () => resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }));
      }).on('error', reject);
    });
    for (let i = 0; i < 100; i++) {
      if (child.exitCode !== null) throw new Error('Fixture runtime exited before listen: ' + logs.replaceAll(token, '[token]').replaceAll(apiKey, '[key]'));
      try { const health = await request('/health', { 'x-api-key': apiKey }); if (health.status === 200) break; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal((await request('/health')).status, 401);
    let health = await request('/health', { 'x-api-key': apiKey }); assert.equal(health.status, 200); assert.equal(health.json().version, require('../package.json').version); assert.equal(health.json().modules.conference, true);
    assert.equal(health.json().modules.nginx, false); assert.equal(health.json().modules.restream, false); assert.equal(health.json().modules.schedule, false);
    assert.equal((await request('/api/stats/v2')).status, 401);
    const connect = async (namespace, auth) => {
      const socket = io(`https://127.0.0.1:${port}${namespace}`, { ca, transports: ['websocket'], auth, reconnection: false, forceNew: true }); clients.push(socket);
      await Promise.race([once(socket, 'connect'), once(socket, 'connect_error').then(([err]) => { throw err; })]); return socket;
    };
    const legacy = await connect('/', { token });
    const host = await connect('/conference', { account: 'runtime_fixture', user: 'host', pin: 'fixture' });
    const guest = await connect('/conference', { account: 'runtime_fixture', user: 'guest', pin: 'fixture' });
    let update = once(host, 'roomUpdate'); host.emit('roomJoin', { room: 'Meeting' }); assert.equal((await update)[0].type, 'roomJoin');
    update = once(guest, 'roomUpdate'); guest.emit('roomJoin', { room: 'Meeting' }); assert.equal(Object.keys((await update)[0].participants).length, 2);
    const stream = 'Meeting:host:camera';
    let peers = once(host, 'message'); host.emit('roomPublish', { room: 'Meeting', stream, parameters: { kind: 'camera', width: 640, height: 360, frameRate: 15, videoBitrate: 180, audioBitrate: 32 } }); assert.equal((await peers)[0].type, 'peers');
    const offer = once(guest, 'message'); host.emit('messagePeer', { type: 'offer', target: 'guest', channel: stream, content: { type: 'offer', sdp: 'synthetic' } }); assert.equal((await offer)[0].from, 'host');
    const chat = new Promise(resolve => host.on('roomUpdate', data => { if (data.messageNew) resolve(data.messageNew); })); guest.emit('roomMessage', { room: 'Meeting', message: { body: 'hello' } }); assert.equal((await chat).body, 'hello');
    legacy.disconnect(); host.disconnect(); guest.disconnect();
    const exited = once(child, 'exit'); child.kill('SIGTERM'); const [code] = await exited; assert.equal(code, 0);
    const [rows] = await db.query('SELECT connects, disconnects FROM stats WHERE accountId = 777004'); assert.equal(rows[0].connects, 3); assert.equal(rows[0].disconnects, 3);
    assert.ok(!logs.includes(token)); assert.ok(!logs.includes(apiKey));
    assert.ok(fs.readdirSync(path.join(directory, '.runtime', 'statistics')).every(name => !name.endsWith('.json')));
  } finally {
    clients.forEach(s => s.disconnect()); if (child?.exitCode === null) child.kill('SIGKILL'); callback.close();
    for (const table of ['stats', 'stats_v2', 'stats_v2_batches', 'accounts']) await db.query(`DELETE FROM ${table} WHERE ${table === 'accounts' ? 'id' : 'accountId'} = 777004`);
    await db.query('DELETE FROM plans WHERE id = 777004'); await db.end(); fs.rmSync(directory, { recursive: true, force: true });
  }
});

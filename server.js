const { legacyStreamProperties } = require('./modules/stream-properties.cjs');
//VideoWhisper WebRTC Signaling Server

// Register server start time
const SERVER_START_TIME = Date.now();
// NOTE: Update SERVER_VERSION to current date (YYYY.MM.DD) when making changes to server functionality and SERVER_FEATURES, documentation in README.md on major changes
const SERVER_VERSION = "2026.12.19"; //update this with today's date when editing file or modules
const SERVER_FEATURES = "WebRTC Signaling, SSL, TURN/STUN configuration for VideoWhisper HTML5 Videochat, MySQL accounts, MySQL plans, plan limitations for connections/roomParticipants/strictMediaConnections/bitrate/resolution/framerate, Account registration integration, STUN/TURN check, user pin authentication support, rate limiting, rooms, text chat, small-room conference v1, retry-safe MySQL stats v2, opt-in trial lifecycle v1. Extra modules: [nginx] integration (rtmp to hls/dash + recording), [restream] from rtsp 24/7, [schedule] programs with live streams and vod";

// Function to authenticate user/pin via account's loginURL
const axios = require('axios');

async function authenticateUserPin(account, user, pin, loginURL, token) {
  const response = await axios.post(loginURL, { account, user, pin, token }, {
    headers: { 'Content-Type': 'application/json' }, timeout: 5000,
    maxContentLength: 65536, maxBodyLength: 16384
  });
  return response.data;
}

//Configuration
require('dotenv').config();
const { runtimeLimits, observeRuntime } = require('./modules/runtime-limits.cjs');
const limits = runtimeLimits();
const DEVMODE = ( process.env.NODE_ENV || "development" ) === "development"; //development mode

console.log("VideoWhisper Server", SERVER_VERSION, "\r", SERVER_FEATURES );

//Authentication 
if (process.env.STATIC_TOKEN) console.log("Static token configured"); else console.log("Static token disabled");

//Account database
var accounts = {};
let accountsLoaded = false;

//for easier access
var accountsByName = {};

// Account loading retry configuration
const MAX_ACCOUNT_RETRIES = 5;
const INITIAL_RETRY_DELAY = 5000; // 5 seconds
let accountRetryTimer = null;
let accountRetryCount = 0;

//Modules
let nginxModuleInstance;
let restreamModuleInstance;
let scheduleModuleInstance;

//create function to update accounts, as used in multiple places


// Create a single Database instance for the server lifetime
const Database = require('./modules/database.js');
let db;
if (process.env.DB_HOST) {
  db = new Database();
} else {
  db = null;
}

const updateAccounts = async (isRetry = false, retryAttempt = 0) => {
  if (db) {
    try {
      const accts = await db.getAccounts();

      // Validate that accounts were actually loaded
      if (!accts || typeof accts !== 'object') {
        throw new Error('getAccounts returned invalid result');
      }

      const accountCount = Object.keys(accts).length;
      
      // Warn if no accounts loaded (might be legitimate on first setup)
      if (accountCount === 0 && accountsLoaded) {
        console.warn('WARNING: getAccounts returned 0 accounts (previously had accounts loaded)');
      }

      for (const key of Object.keys(accounts)) delete accounts[key];
      Object.assign(accounts, accts); // Preserve module references across account refreshes.
      accountsLoaded = true;
      accountRetryCount = 0; // Reset retry count on success

      // Create a reverse lookup object keyed by account name for quick access
      accountsByName = {};
      for (const token in accounts) {
        const account = accounts[token];
        if (account.name) {
          accountsByName[account.name] = account;
        }
      }

      if (DEVMODE) console.log("Loaded accounts", Object.keys(accountsByName));
      console.log(`Successfully loaded ${accountCount} account(s) from database`);

      // Only update modules if we have valid account data
      if (nginxModuleInstance) nginxModuleInstance.updateAccounts(accounts, accountsByName);
      if (restreamModuleInstance) restreamModuleInstance.updateRestreams(accounts, accountsByName);
      if (scheduleModuleInstance) scheduleModuleInstance.updateAccounts(accounts, accountsByName);

    } catch (err) {
      console.error(`Error loading accounts (attempt ${retryAttempt + 1}/${MAX_ACCOUNT_RETRIES}):`, err.message);

      // Implement retry with exponential backoff
      if (retryAttempt < MAX_ACCOUNT_RETRIES - 1) {
        const delay = INITIAL_RETRY_DELAY * Math.pow(2, retryAttempt); // Exponential backoff
        console.log(`Will retry loading accounts in ${delay/1000}s...`);

        // Clear any existing retry timer
        if (accountRetryTimer) clearTimeout(accountRetryTimer);

        accountRetryTimer = setTimeout(() => {
          accountRetryCount++;
          updateAccounts(true, retryAttempt + 1);
        }, delay);
      } else {
        console.error('CRITICAL: Failed to load accounts after maximum retry attempts!');
        console.error('CRITICAL: Server will continue but account operations will fail.');
        console.error('CRITICAL: Use /update-accounts API endpoint to retry or restart server.');
        accountsLoaded = false; // Mark as not loaded so health checks can detect this
      }
    }
  } else {
    console.warn("No DB_HOST configured, accounts not loaded from database");
  }
  
  // Add static account to accounts list if configured in .env
  // This happens after DB load to ensure it takes precedence
  if (process.env.STATIC_ACCOUNT && process.env.STATIC_TOKEN) {
    const staticAccount = process.env.STATIC_ACCOUNT;
    const staticToken = process.env.STATIC_TOKEN;
    
    accounts[staticToken] = {
      name: staticAccount,
      token: staticToken,
      properties: {
        loginURL: process.env.STATIC_LOGIN || null  // Store the STATIC_LOGIN URL if provided
      },
      plan: {
        // STATIC_ACCOUNT plan with generous development limits
        connections: 100, //  connections at same time
        totalBitrate: 100000, //  Mbps total account bitrate (all streams)
        bitrate: 5000,  // kbps video bitrate
        audioBitrate: 256,   //  kbps audio bitrate
        width: 1920,    // resolution width
        height: 1080,   // automatically switched limits for portrait/landscape
        frameRate: 30,     // frames per second
        streamPlayers: 100, // NGINX HLS players (per account)
      }
    };
    
    // Add to accountsByName for quick lookups
    accountsByName[staticAccount] = accounts[staticToken];
    
    accountsLoaded = true;  // Mark as loaded if using only static account

    if (DEVMODE) console.log("Added static account:", staticAccount);
  }

  if (accountsLoaded)
    {
     if (nginxModuleInstance) nginxModuleInstance.updateAccounts(accounts, accountsByName);
     // Only update restreams if we didn't already do it after loading from database
     if (restreamModuleInstance && !db) restreamModuleInstance.updateRestreams(accounts, accountsByName);
     // Update schedules if module is loaded
     if (scheduleModuleInstance && !db) scheduleModuleInstance.updateAccounts(accounts, accountsByName);
     if (DEVMODE) console.log("updateAccounts", accountsLoaded);
    }
};
updateAccounts();

// Periodic account refresh to catch any issues (every 5 minutes)
// This also serves as a health check to ensure accounts remain loaded
const ACCOUNT_REFRESH_INTERVAL = 5 * 60 * 1000; // 5 minutes
setInterval(() => {
  if (db) {
    const accountCount = Object.keys(accounts).length;

    if (!accountsLoaded || accountCount === 0) {
      console.warn('Periodic check: Accounts not loaded or empty, triggering reload...');
      updateAccounts();
    } else {
      // Silent refresh to keep accounts up-to-date
      if (DEVMODE) console.log(`Periodic account refresh: ${accountCount} accounts loaded`);
      updateAccounts();
    }
  }
}, ACCOUNT_REFRESH_INTERVAL);

// SERVER
const express = require('express');
const app = express();
const cors = require("cors");

// Simple rate limiting implementation that works with older Node versions
const createRateLimiter = (windowMs, maxRequests) => {
  const requests = {};
  
  return (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress;
    const now = Date.now();
    
    // Clean up old requests
    for (const storedIp in requests) {
      if (requests[storedIp].timestamp < now - windowMs) {
        delete requests[storedIp];
      }
    }
    
    // Initialize or update request tracking for this IP
    if (!requests[ip]) {
      requests[ip] = {
        count: 1,
        timestamp: now
      };
    } else {
      requests[ip].count++;
      if (requests[ip].count > maxRequests) {
        return res.status(429).send('Too many requests: ' + requests[ip].count + '/' +  (windowMs/1000) +'s. Try again in ' + Math.ceil((windowMs - (now - requests[ip].timestamp)) / 1000) + ' seconds.');
      }
    }
    
    next();
  };
};

// Simple security headers middleware compatible with older Node versions
const addSecurityHeaders = (req, res, next) => {
  // Basic security headers
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  
  // Only add strict transport security in production
  if (!DEVMODE) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }
  
  next();
};

// Apply the middlewares
app.use(express.json({ limit: limits.jsonBytes }));
app.use(cors({
  origin: true, // Allow all origins
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));
app.use(addSecurityHeaders);

const fs = require('fs');
const path = require('path');
const https = require('https');
const tls = require('tls');

//i.e. cPanel > SSL/TLS > Certificates > Install : get certificate and key
const options = {
  key: fs.readFileSync(process.env.CERTIFICATE  + '.key'),
  cert: fs.readFileSync(process.env.CERTIFICATE  + '.crt'),
  ca: fs.readFileSync(process.env.CERTIFICATE  + '.pem') // crt + intermediate if necessary
};
const server = https.createServer(options, app);
server.requestTimeout = limits.requestTimeout;
server.headersTimeout = limits.headersTimeout;

// Validate the TLS connection Node.js uses for the separate NGINX streaming
// endpoint. Checking this from Node is important: a browser can sometimes
// complete an incomplete certificate chain from its own cache/trust store,
// while the HLS/DASH proxy cannot.
const NGINX_TLS_CHECK_TIMEOUT_MS = 5000;
const NGINX_TLS_CHECK_CACHE_MS = 60000;
let nginxTlsStatus = null;
let nginxTlsCheckPromise = null;

function checkNginxTls() {
  const endpoint = process.env.NGINX_HOST;

  if (!endpoint) {
    return Promise.resolve({ configured: false });
  }

  if (nginxTlsStatus && Date.now() - nginxTlsStatus.checkedAtMs < NGINX_TLS_CHECK_CACHE_MS) {
    return Promise.resolve(nginxTlsStatus);
  }

  if (nginxTlsCheckPromise) {
    return nginxTlsCheckPromise;
  }

  nginxTlsCheckPromise = new Promise((resolve) => {
    let finished = false;
    const finish = (status) => {
      if (finished) return;
      finished = true;
      nginxTlsStatus = status;
      resolve(status);
    };

    let target;
    try {
      target = new URL(endpoint);
    } catch (error) {
      finish({
        configured: true,
        valid: false,
        checkedAt: new Date().toISOString(),
        checkedAtMs: Date.now(),
        errorCode: 'INVALID_NGINX_HOST',
        error: 'NGINX_HOST is not a valid URL',
        warning: 'Node.js cannot validate the configured NGINX HTTPS endpoint.'
      });
      return;
    }

    if (target.protocol !== 'https:') {
      finish({
        configured: true,
        valid: false,
        checkedAt: new Date().toISOString(),
        checkedAtMs: Date.now(),
        errorCode: 'NGINX_HOST_NOT_HTTPS',
        error: 'NGINX_HOST must use https for TLS validation',
        warning: 'Node.js cannot validate NGINX TLS because NGINX_HOST is not HTTPS.'
      });
      return;
    }

    const request = https.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname || '/'}${target.search || ''}`,
      method: 'HEAD',
      servername: target.hostname,
      rejectUnauthorized: true,
      timeout: NGINX_TLS_CHECK_TIMEOUT_MS
    }, (response) => {
      response.resume();
      finish({
        configured: true,
        valid: true,
        checkedAt: new Date().toISOString(),
        checkedAtMs: Date.now(),
        responseStatus: response.statusCode
      });
    });

    request.on('timeout', () => {
      request.destroy(new Error(`Timed out after ${NGINX_TLS_CHECK_TIMEOUT_MS}ms`));
    });

    request.on('error', (error) => {
      finish({
        configured: true,
        valid: false,
        checkedAt: new Date().toISOString(),
        checkedAtMs: Date.now(),
        errorCode: error.code || 'NGINX_TLS_CHECK_FAILED',
        error: error.message,
        warning: 'Node.js cannot validate the NGINX TLS endpoint. Check the complete certificate chain served by NGINX.'
      });
    });

    request.end();
  }).finally(() => {
    nginxTlsCheckPromise = null;
  });

  return nginxTlsCheckPromise;
}

// Function to check certificate validity and expiration
function getCertificateInfo() {
  try {
    const certPath = process.env.CERTIFICATE + '.crt';
    const certContent = fs.readFileSync(certPath, 'utf8');

    // Create a secure context to parse the certificate
    const secureContext = tls.createSecureContext({
      cert: certContent
    });

    // Get the certificate from the context
    const cert = secureContext.context.getCertificate();

    if (!cert) {
      // Fallback: parse certificate manually using regex
      const certMatch = certContent.match(/-----BEGIN CERTIFICATE-----\n([\s\S]+?)\n-----END CERTIFICATE-----/);
      if (!certMatch) {
        return { error: 'Could not parse certificate' };
      }

      // Create a temporary secure context to get cert details
      const tempContext = tls.createSecureContext({ cert: certContent });
      const tempSocket = new tls.TLSSocket(null, { secureContext: tempContext });
      const peerCert = tempSocket.getCertificate();

      if (peerCert && peerCert.valid_to) {
        const expirationDate = new Date(peerCert.valid_to);
        const now = new Date();
        const isValid = expirationDate > now;
        const daysUntilExpiry = Math.floor((expirationDate - now) / (1000 * 60 * 60 * 24));

        return {
          valid: isValid,
          expirationDate: expirationDate.toISOString(),
          daysUntilExpiry: daysUntilExpiry,
          subject: peerCert.subject || 'Unknown'
        };
      }
    }

    // Alternative approach using child_process to call openssl
    const { execSync } = require('child_process');
    try {
      const certInfo = execSync(`openssl x509 -in "${certPath}" -noout -dates -subject`, { encoding: 'utf8' });

      const notAfterMatch = certInfo.match(/notAfter=(.+)/);
      const subjectMatch = certInfo.match(/subject=(.+)/);

      if (notAfterMatch) {
        const expirationDate = new Date(notAfterMatch[1]);
        const now = new Date();
        const isValid = expirationDate > now;
        const daysUntilExpiry = Math.floor((expirationDate - now) / (1000 * 60 * 60 * 24));

        return {
          valid: isValid,
          expirationDate: expirationDate.toISOString(),
          daysUntilExpiry: daysUntilExpiry,
          subject: subjectMatch ? subjectMatch[1].trim() : 'Unknown'
        };
      }
    } catch (execError) {
      if (DEVMODE) console.warn('OpenSSL command failed:', execError.message);
    }

    return { error: 'Could not extract certificate information' };
  } catch (error) {
    console.error('Error reading certificate:', error.message);
    return { error: error.message };
  }
}

// Suppress deprecation warnings in production
if (!DEVMODE) {
  process.noDeprecation = true;
}

// Configure Socket.IO with modern options
const io = require('socket.io')(server, {
  cors: {
    origin: '*', // Match your CORS settings from Express
    methods: ['GET', 'POST'],
    credentials: true
  },
  maxHttpBufferSize: limits.socketBytes,
  pingTimeout: 60000, // 1 minute
  pingInterval: 5000, // 5 seconds
  transports: ['websocket', 'polling'] // Prefer WebSocket, fallback to polling
});
const limitTelemetry = observeRuntime({ server, engine: io.engine, limits });
console.log('VW_RUNTIME_LIMITS_POLICY ' + JSON.stringify(limits));

// Avoid using deprecated properties
// io.eio.pingTimeout = 60000; // This was using deprecated properties
// io.eio.pingInterval = 5000;  // This was using deprecated properties

// API ENDPOINT TO DISPLAY THE CONNECTION TO THE SIGNALING SERVER
let connections = {};
let channels = {}; //webrtc channels are for streaming
let stats = {};
let accountIssues = {};



// Versioned statistics: immutable durable outbox, idempotent MySQL transactions.
const { Statistics } = require('./modules/statistics.cjs');
const statistics = db ? new Statistics({
  directory: process.env.STATS_SPOOL_DIR || require('path').join(__dirname, '.runtime', 'statistics'),
  resolveAccount: name => accountsByName[name]?.id,
  ingest: batch => db.ingestStatistics(batch)
}) : null;
const trackMetric = (account, field, amount = 1, reason) => statistics?.add(account, field, amount, reason);
async function flushStatsToDatabase() { if (statistics) await statistics.flush(); }
let conferenceModule = null;
let authentication;
const serverUpdateStats = (specificAccount = null, data = null, admission = false) => {
  if (specificAccount && data) {
    for (const field of ['duration', 'durationPlay']) if (data[field] > 0) {
      if (Number.isFinite(data.startTime) && Number.isFinite(data.endTime)) statistics?.duration(specificAccount, field, data.startTime, data.endTime);
      else trackMetric(specificAccount, field, data[field]);
    }
    if (data.rejects) trackMetric(specificAccount, 'rejects', data.rejects, 'legacy_operation_rejected');
    if (data.operationFailure) trackMetric(specificAccount, 'operationFailures', 1, data.operationFailure);
    return;
  }
  let snapshot = webrtcModule ? webrtcModule.updateStats() : {};
  if (nginxModuleInstance?.addStats) snapshot = nginxModuleInstance.addStats(snapshot);
  if (conferenceModule) {
    for (const [account, current] of Object.entries(conferenceModule.getStats())) {
      snapshot[account] ||= {};
      for (const [key, value] of Object.entries(current)) snapshot[account][key] = (Number(snapshot[account][key]) || 0) + value;
    }
  }
  // Admission reads must not emit samples or replay duration deltas.
  if (admission) return snapshot;
  // Preserve the stats object passed into legacy modules (previously stale after reassignment).
  for (const key of Object.keys(stats)) delete stats[key];
  Object.assign(stats, snapshot);
  for (const socket of authentication?.admitted.values() || []) stats[socket.account] ||= {};
  for (const [account, current] of Object.entries(stats)) {
    statistics?.sample(account, { maxConnections: current.connections || 0,
      maxVideoBitrate: current.bitrate || 0, maxAudioBitrate: current.audioBitrate || 0,
      maxPlayers: current.players || 0, maxBroadcasters: current.broadcasters || 0,
      maxAcceptedSockets: authentication?.count(account) || 0 });
    if (current.durationPlayAccumulated) trackMetric(account, 'durationPlay', current.durationPlayAccumulated);
  }
  for (const [account, totals] of statistics?.session || []) {
    stats[account] ||= {};
    for (const key of ['connects', 'disconnects', 'rejects']) stats[account][key] = totals[key];
  }
  return stats;
};
const sampleTimer = setInterval(() => serverUpdateStats(), 10000);
const lifecycleTimer = setInterval(() => {
  for (const socket of authentication?.admitted.values() || []) {
    const account = accounts[socket.token];
    if (!account || (db && (!['legacy','plan_changed','active','warning'].includes(db.accountState(account).state) || !db.accountDomainAllowed(account, socket.callbackSite)))) {
      socket.emit('account-paused', { accountURL:'https://consult.videowhisper.com/my-accounts/' });
      socket.disconnect(true);
    } else if (db && socket.connected) {
      db.updateLastAccess(socket.token).then(() => { if (account.lifecycle) account.lifecycle.last_activity_at = db.lifecycleReader().now(); }).catch(() => {});
    }
  }
}, 60000);
const flushTimer = setInterval(() => flushStatsToDatabase().catch(() => console.warn('Statistics flush unavailable')), 30000);

// Import modules
const { createPrivateCalls } = require('./modules/private-calls.cjs');
const privateCalls = createPrivateCalls({
  io,
  enabled: process.env.PRIVATE_CALLS_ENABLED === '1',
  publisher: (channel) => {
    const stream = Object.hasOwn(channels, channel) && channels[channel];
    return stream && connections[channel]?.[stream.publisher];
  },
  revoke: (room) => { roomModule?.revokePrivateRoom(room); webrtcModule.revokePrivateChannels(room); },
});
const webrtcModule = require('./modules/webrtc.js')(io, connections, channels, stats, DEVMODE, accounts, accountIssues, serverUpdateStats, privateCalls);

// Initialize room module
let roomModule;
if (fs.existsSync('./modules/room.js')) {
  try {
    roomModule = require('./modules/room.js')(io, webrtcModule, connections, channels, stats, DEVMODE, privateCalls,
      account => accountsByName[account]?.plan || {});
    if (DEVMODE) console.log('Room module initialized');
  } catch (error) {
    console.error('Error initializing room module:', error);
  }
} else {
  if (DEVMODE) console.log('Room module not found');
}

//[GET] https://yourDomain:PORT/

// Helper to format milliseconds as human readable age
function formatAge(ms) {
  let seconds = Math.floor(ms / 1000);
  const days = Math.floor(seconds / (24 * 3600));
  seconds %= 24 * 3600;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  let parts = [];
  if (days > 0) parts.push(days + 'd');
  if (hours > 0) parts.push(hours + 'h');
  if (minutes > 0) parts.push(minutes + 'm');
  parts.push(seconds + 's');
  return parts.join(' ');
}

// Health check endpoint for monitoring and load balancers
// Returns 200 if healthy, 503 if degraded
// Requires API key in production for security
app.get("/health", async (req, res) => {
  const apikey = req.get('x-api-key') || req.query.apikey;

  // Require API key in production (allow without key in DEVMODE)
  if (!DEVMODE && (!API_KEY || apikey !== API_KEY)) {
    return res.status(401).send('Invalid API key');
  }

  const health = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    age: formatAge(Date.now() - SERVER_START_TIME),
    accounts: {
      loaded: accountsLoaded,
      count: Object.keys(accounts).length,
      countByName: Object.keys(accountsByName).length,
      retryCount: accountRetryCount
    },
    database: {
      configured: !!db,
      connected: db ? !db.connectionFailed : false,
      pool: db && db.pool ? 'available' : (db ? 'unavailable' : 'not configured')
    },
    version: SERVER_VERSION,
    statistics: statistics?.health() || { schemaVersion: 2, enabled: false },
    modules: {
      conference: !!conferenceModule,
      nginx: !!nginxModuleInstance,
      restream: !!(restreamModuleInstance && restreamModuleInstance.enabled && restreamModuleInstance.enabled()),
      schedule: !!scheduleModuleInstance
    }
  };

  const nginxTls = await checkNginxTls();
  if (nginxTls.configured) {
    const { checkedAtMs, ...publicNginxTls } = nginxTls;
    health.nginxTls = publicNginxTls;
  }

  // Check for critical issues
  const issues = [];
  const statsHealth = statistics?.health();
  if (statsHealth?.lastError || statsHealth?.droppedEvents || (statsHealth?.oldestPendingAt && Date.now() - Date.parse(statsHealth.oldestPendingAt) > 120000)) issues.push('Statistics reporting delayed or unavailable');

  if (!accountsLoaded) {
    issues.push('Accounts not loaded from database');
  }

  if (Object.keys(accounts).length === 0 && db) {
    issues.push('No accounts available (database configured but returned 0 accounts)');
  }

  if (db && db.connectionFailed) {
    issues.push('Database connection failed');
  }

  if (accountRetryCount >= MAX_ACCOUNT_RETRIES - 1) {
    issues.push(`Account loading failed after ${accountRetryCount} retries`);
  }

  if (nginxTls.configured && !nginxTls.valid) {
    issues.push(`NGINX TLS validation failed: ${nginxTls.errorCode}`);
  }

  // Return degraded status if issues found
  if (issues.length > 0) {
    health.status = 'degraded';
    health.issues = issues;
    health.recommendation = nginxTls.configured && !nginxTls.valid
      ? 'Check the complete TLS certificate chain served by NGINX at NGINX_HOST.'
      : 'Check logs and try /update-accounts endpoint or restart server';
    return res.status(503).json(health);
  }

  res.json(health);
});

app.get("/", async (req, res) => { // Mark function as async


  let result = {
    "server": "VideoWhisper WebRTC",
    "version": SERVER_VERSION,
    "age": formatAge(Date.now() - SERVER_START_TIME),
    "features": SERVER_FEATURES,
    "conference-module": !!conferenceModule,
    "statistics-schema": 2,
    "nginx-module": (nginxModuleInstance ? true : false),
    "restream-module": (restreamModuleInstance && restreamModuleInstance.enabled() ? true : false),
    "schedule-module": (scheduleModuleInstance && scheduleModuleInstance.enabled() ? true : false)
  };

  // Add certificate information
  const certInfo = getCertificateInfo();
  if (certInfo.error) {
    result.certificate = { status: 'error', message: certInfo.error };
  } else {
    result.certificate = {
      valid: certInfo.valid,
      expirationDate: certInfo.expirationDate,
      daysUntilExpiry: certInfo.daysUntilExpiry,
      subject: certInfo.subject
    };

    // Add warning if certificate expires soon
    if (certInfo.daysUntilExpiry <= 30) {
      result.certificate.warning = `Certificate expires in ${certInfo.daysUntilExpiry} days`;
    }
  }

  const nginxTls = await checkNginxTls();
  if (nginxTls.configured) {
    const { checkedAtMs, ...publicNginxTls } = nginxTls;
    result.nginxTls = publicNginxTls;
  }

  try {
      // Use the testStunTurn function from the webrtc module
      const stunTurnStatus = await webrtcModule.testStunTurn();

      let testResult = {
        "webrtc-test": stunTurnStatus.error ? `Error: ${stunTurnStatus.error}` : "STUN/TURN check passed",
        "stun": stunTurnStatus.stun,
        "turn": stunTurnStatus.turn
      };
      
      // Add the timeSinceTested as webrtcTestAge if available
      if (stunTurnStatus.timeSinceTested !== undefined) {
        testResult.webrtcTestAge = stunTurnStatus.timeSinceTested;
      }

      //add these properties to the existing result object
      result = { ...result, ...testResult };

      if (DEVMODE) console.log("API /", result);
      res.json(result);
  } catch (error) {
      let testResult = {
        "webrtc-test": "Error while checking STUN/TURN",
        "stun": false,
        "turn": false
      };

      result = { ...result, ...testResult };

      console.error("Error checking STUN/TURN:", error, result);
      res.json(result);
  }
});

const API_KEY = process.env.API_KEY;
if (DEVMODE || API_KEY)
{
  //[GET] https://yourDomain:PORT/connections?apikey=YOUR_API_KEY
  app.get("/connections", (req, res) => {

      const apikey = req.get('x-api-key') || req.query.apikey;
      if (DEVMODE) console.log("API /connections", connections, API_KEY, apikey );

      if (apikey != API_KEY && !DEVMODE) return res.status(401).send('Invalid API key');
      else
      res.json(Object.entries(connections));
  });

  //[GET] https://yourDomain:PORT/channels?apikey=YOUR_API_KEY
  app.get("/channels", (req, res) => {

      const apikey = req.get('x-api-key') || req.query.apikey;
      if (DEVMODE) console.log("API /channels", channels, API_KEY, apikey );

    if (apikey != API_KEY && !DEVMODE) return res.status(401).send('Invalid API key');
    else
    res.json(Object.entries(channels));
  });

  //[GET] https://yourDomain:PORT/status?apikey=API_KEY&token=ACCOUNT_TOKEN
    app.get("/status", async (req, res) => {

    const apikey = req.get('x-api-key') || req.query.apikey;
    const token = req.query.token;

    if (req.query.view === 'resources') {
      res.set('Cache-Control', 'no-store');
      if (token || !API_KEY || req.get('x-api-key') !== API_KEY) return res.status(401).json({ error: 'Authentication required' });
      const page = req.query.page === undefined ? 1 : Number(req.query.page);
      const search = req.query.account === undefined ? '' : req.query.account;
      const scope = req.query.scope === undefined ? 'all' : req.query.scope;
      if (!Number.isSafeInteger(page) || page < 1 || page > 10000 || typeof search !== 'string' || search.length > 128 ||
          !['active', 'all', 'review'].includes(scope)) {
        return res.status(400).json({ error: 'Invalid account filter, scope or page' });
      }
      const { resourceStatus } = require('./modules/status-resources.cjs');
      try {
        res.json({ resources: await resourceStatus({
          accounts: accountsByName, stats, session: statistics?.session, statisticsHealth: statistics?.health(),
          admittedSockets: authentication?.admitted.values(),
          restream: account => restreamModuleInstance?.getResourceUsage?.(account) ?? null,
          limits, page, search, scope, turnFile: process.env.VWS_TURN_STATUS_FILE,
          nginxViewerWindowSeconds: nginxModuleInstance?.playbackWindowSeconds,
        }) });
      } catch {
        res.status(503).json({ error: 'Resource statistics unavailable' });
      }
      return;
    }


    // Validate input parameters
    if (token && !/^[a-zA-Z0-9_\-\.]+$/.test(token)) {
      return res.status(400).send('Invalid token format');
    }

    if (!token && apikey != API_KEY && !DEVMODE) return res.status(401).send('Invalid API key and no account token');

    if (DEVMODE) console.log("API /status", stats, apikey, token );

    let result = {};

    if (token)
    {
      //account status

      //check if account with that token exists
      if (accounts[token])
      {
        const account = accounts[token].name;
        const accountInfo = accounts[token];
     
        result['account'] = account;

        if (stats[account]) 
          {
            result['status'] = 'Active';
            //add stats[account];
            result['stats'] = stats[account];            

            //add webrtc channels
            let webrtc = {};
            for (let channel in connections) //for each channel
            {
              for (let peerID in connections[channel]) //for each connection
              {
                let peerAccount = connections[channel][peerID].account;
                if (peerAccount == account)
                {
                  if (!webrtc[channel]) {
                      webrtc[channel] = channels[channel]; 
                     // webrtc[channel]['connections'] = connections[channel] ? Object.keys(connections[channel]).length : 0;
                  }
                  break; 
                }
              }
            }
            result['webrtc'] = webrtc;
            //end active account
          }
        else result['status'] = 'Inactive';

        if (accountInfo && accountInfo.plan) result['plan'] = accountInfo.plan;

        res.json(result);
      }
      else 
      {
        if (DEVMODE) console.warn("API /status Invalid account token", token);
        return res.status(401).send('Invalid account token');
      }
    }
    else 
    {
      if (DEVMODE) console.warn("API /status ALL");
      result['connections'] = Object.keys(connections).length;
      result['stats'] = stats;
      result['webrtc'] = channels;
      res.json(result);
    }
    

  });


  //[GET] https://yourDomain:PORT/update-accounts?apikey=YOUR_API_KEY
  app.get("/update-accounts", (req, res) => {
      
      const apikey = req.get('x-api-key') || req.query.apikey;
      if (DEVMODE) console.log("API /update-accounts", API_KEY, apikey );
  
      if (apikey != API_KEY && !DEVMODE) return res.status(401).send('Invalid API key');
      else
      {
        updateAccounts();
        res.json({ "status": "Updating Accounts" });
      }
    });

  //[GET] https://yourDomain:PORT/restreams?apikey=YOUR_API_KEY or https://yourDomain:PORT/restreams?token=ACCOUNT_TOKEN
  //[GET] https://yourDomain:PORT/restreams?token=ACCOUNT_TOKEN&command=reload
  app.get("/restreams", async (req, res) => {
    if (restreamModuleInstance) {
      // Check for reload command
      const command = req.query.command;
      if (command === 'reload') {
        try {
          // Trigger account reload first
          await updateAccounts();

          // Then let restream module handle the endpoint with reload command
          restreamModuleInstance.handleRestreamsEndpoint(req, res, accounts, API_KEY, DEVMODE);
        } catch (error) {
          console.error('Error during reload command:', error);
          res.status(500).json({ error: 'Failed to reload accounts and streams' });
        }
      } else {
        restreamModuleInstance.handleRestreamsEndpoint(req, res, accounts, API_KEY, DEVMODE);
      }
    } else {
      const token = req.query.token;
      const response = {
        "status": "Restream module not available",
        "restreams": {}
      };

      // Include plan properties when accessed by account token even if restream module unavailable
      if (token && accounts[token] && accounts[token].plan) {
        response.plan = legacyStreamProperties(accounts[token].plan);
      }

      res.json(response);
    }
  });

  //[GET] https://yourDomain:PORT/restream?stream=STREAM&pin=PIN&command=play
  app.get("/restream", async (req, res) => {
    if (restreamModuleInstance) {
      await restreamModuleInstance.handleRestreamEndpoint(req, res, accountsByName, DEVMODE);
    } else {
      res.status(503).json({ error: 'Restream module not available' });
    }
  });
}

// Note: serverUpdateStats function is already defined above before the webrtc module initialization

//Nginx RTMP/HLS module
if (process.env.NGINX_HOST) {
  const NGINX_HOST = process.env.NGINX_HOST;

  if (fs.existsSync('./modules/nginx.js')) {
    const nginxModule = require('./modules/nginx'); 
    nginxModuleInstance = nginxModule(app, DEVMODE, serverUpdateStats);
  } else {
    console.warn('Nginx module is missing. Ask https://consult.videowhisper.com for details about the nginx RTMP/HLS integration module.');
  }

} else if (DEVMODE) {
  console.log('Nginx module disabled');
}

//Restream module (premium)

if (fs.existsSync('./modules/restream.js')) {
  try {
    const restreamModule = require('./modules/restream');
    restreamModuleInstance = restreamModule(DEVMODE, serverUpdateStats);
    if (DEVMODE) console.log('Restream module loaded');
  } catch (error) {
    console.error('Error loading restream module:', error);
  }
} else {
  if (DEVMODE) console.log('Restream module not found (premium module)');
}

// Integrate nginx and restream modules
if (nginxModuleInstance && restreamModuleInstance) {
  nginxModuleInstance.setRestreamModule(restreamModuleInstance);
  restreamModuleInstance.setNginxModule(nginxModuleInstance); // Allow restream to use nginx's createStreamDirectories
  if (DEVMODE) console.log('Nginx and Restream modules integrated with shared functionality');
}

//Schedule module (premium)

if (fs.existsSync('./modules/schedule.js')) {
  try {
    console.log('SCHEDULE Loading schedule module...');
    const scheduleModule = require('./modules/schedule');
    scheduleModuleInstance = scheduleModule(app, DEVMODE, serverUpdateStats);
    console.log('SCHEDULE Module initialized successfully');
    if (DEVMODE) console.log('Schedule module loaded');
  } catch (error) {
    console.error('SCHEDULE Error loading schedule module:', error);
    console.error('SCHEDULE Error stack:', error.stack);
  }
} else {
  console.log('SCHEDULE Module file not found at ./modules/schedule.js');
  if (DEVMODE) console.log('Schedule module not found (premium module)');
}

// Integrate schedule with nginx module
if (nginxModuleInstance && scheduleModuleInstance) {
  scheduleModuleInstance.setNginxModule(nginxModuleInstance);
  if (DEVMODE) console.log('Schedule and Nginx modules integrated');
}

// Diagnostic endpoint to list registered routes (helpful for debugging)
app.get('/api/diagnostics/routes', (req, res) => {
  if (!DEVMODE && (!API_KEY || (req.get('x-api-key') || req.query.apikey) !== API_KEY)) return res.status(401).send('Invalid API key');
  const routes = [];

  app._router.stack.forEach(function(middleware) {
    if (middleware.route) {
      // Routes registered directly on the app
      routes.push({
        path: middleware.route.path,
        methods: Object.keys(middleware.route.methods)
      });
    } else if (middleware.name === 'router') {
      // Router middleware
      middleware.handle.stack.forEach(function(handler) {
        if (handler.route) {
          routes.push({
            path: handler.route.path,
            methods: Object.keys(handler.route.methods)
          });
        }
      });
    }
  });

  res.json({
    success: true,
    server_version: SERVER_VERSION,
    modules: {
      nginx: !!nginxModuleInstance,
      restream: !!restreamModuleInstance,
      schedule: !!scheduleModuleInstance
    },
    routes: routes.filter(r => r.path && r.path.startsWith('/api'))
  });
});

console.log('DIAGNOSTICS Route registered: GET /api/diagnostics/routes');


// Add a simple authentication rate limiter
const authRateLimiter = createRateLimiter(
  10 * 60 * 1000, // 10 minutes window
  DEVMODE ? 120 : 30 // Higher limit in development
);

// Apply the authentication rate limiter to socket.io connections
// by modifying the authenticate middleware to use it
const authenticate = async (socket, next) => {
  try {
    // Simple rate limiting for socket authentication
    const mockReq = { ip: socket.handshake.address };
    const mockRes = {
      status: (code) => ({
        send: (message) => {
          next(new Error(message));
          return mockRes;
        }
      })
    };
    const mockNext = () => {
      // Continue with normal authentication flow
      authenticateSocket(socket, next);
    };
    
    // Apply rate limiting
    authRateLimiter(mockReq, mockRes, mockNext);
  } catch (error) {
    console.error('Socket authentication limiter failed');
    next(new Error(DEVMODE ? `ERROR: ${error.message}` : "ERROR: Authentication error"));
  }
};

// Shared auth/admission for legacy and conference namespaces. Callback diagnostics stay private.
authentication = require('./modules/auth.cjs').createAuthentication({
  getAccounts: () => accounts, getAccountsByName: () => accountsByName,
  staticToken: process.env.STATIC_TOKEN || '', callback: authenticateUserPin,
  canAdmit: () => !isShuttingDown,
  resolveAccount: (kind, value) => db ? db.resolveAccount(kind, value) : null,
  accountState: account => db && account.name !== '_static' ? db.accountState(account) : ({state:'legacy'}),
  domainAllowed: (account, site) => !db || db.accountDomainAllowed(account, site),
  usage: account => { serverUpdateStats(); return stats[account] || {}; }, record: trackMetric,
  onAccess: token => { if (db && token) db.updateLastAccess(token).then(() => { if (accounts[token]?.lifecycle) accounts[token].lifecycle.last_activity_at = db.lifecycleReader().now(); }).catch(() => {}); }
});
const authenticateSocket = authentication.authenticate;
io.use(authenticate);
if (process.env.CONFERENCE_ENABLED === '1') {
  const { createConference } = require('./modules/conference.cjs');
  conferenceModule = createConference({
    peerConfig: webrtcModule.getPeerConfig(),
    getPlan: account => accountsByName[account]?.plan || {},
    getLegacyUsage: account => {
      const current = serverUpdateStats(null, null, true)[account] || {};
      const conference = conferenceModule?.getStats()[account] || {};
      return { connections: authentication.count(account, '/'),
        mediaConnections: Math.max(0, (current.connections || 0) - (conference.connections || 0)),
        bitrate: Math.max(0, (current.bitrate || 0) - (conference.bitrate || 0)),
        audioBitrate: Math.max(0, (current.audioBitrate || 0) - (conference.audioBitrate || 0)) };
    },
    onUsage: serverUpdateStats,
    onFailure: (account, reason = 'publish_denied') => trackMetric(account, 'operationFailures', 1, reason)
  });
  const namespace = io.of('/conference');
  namespace.use(authenticate);
  namespace.on('connection', socket => {
    socket.markAccepted();
    try { conferenceModule.setup(socket); serverUpdateStats(); }
    catch { socket.disconnect(true); }
  });
}

// Account-scoped diagnostics. Tokens are accepted only in a header, never the URL/browser config.
app.get('/api/stats/v2', createRateLimiter(60000, 30), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const bearer = /^Bearer ([^ ]+)$/.exec(req.get('authorization') || '')?.[1];
  const account = bearer && Object.hasOwn(accounts, bearer) ? accounts[bearer] : null;
  if (!account?.id) return res.status(401).json({ error: 'Authentication required' });
  if (account.properties?.suspended) return res.status(403).json({ error: 'Account unavailable' });
  const hours = Number(req.query.hours || 24);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) return res.status(400).json({ error: 'hours must be 1–168' });
  try { res.json(await db.statisticsSummary(account.id, hours)); }
  catch { res.status(503).json({ schemaVersion: 2, available: false }); }
});

// SIGNALING LOGIC
io.on("connection", (socket) => {
  if (DEVMODE) console.log("Socket connected #", socket.id, "from account", socket.account);
  
  socket.markAccepted();
  // Setup WebRTC event handlers from module
  webrtcModule.setupSocketHandlers(socket);
  
  // Setup Room event handlers if user is authenticated with user/pin and room module is available
  if (socket.user && roomModule) {
    try {
      roomModule.setupRoomHandlers(socket);
      privateCalls.setup(socket);
      if (DEVMODE) console.log(`Room handlers set up for user ${socket.user}`);
    } catch (error) {
      console.error(`Error setting up room handlers for user ${socket.user}:`, error);
    }
  }

  socket.on("disconnecting", () => {
    webrtcModule.cleanupSocket(socket);
    serverUpdateStats();
  });
});

//handle exceptions and exit gracefully 
process.on('unhandledRejection', (reason, promise) => {
  console.log('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

// Add graceful shutdown
// Flag to track shutdown in progress to prevent double shutdown
let isShuttingDown = false;


process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

async function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  limitTelemetry.stop();
  limitTelemetry.flush();
  setTimeout(() => { console.warn('Shutdown deadline reached; durable pending statistics retained'); process.exit(1); }, 10000).unref();
  console.log('Received shutdown signal. Allow 10s for graceful shutdown. Closing connections...');

  clearInterval(sampleTimer); clearInterval(flushTimer); clearInterval(lifecycleTimer);
  // Flush all pending interval stats before shutdown
  await flushStatsToDatabase(true);

  // Reject new work and release every namespace; disconnect cleanup emits final duration/counters.
  for (const namespace of io._nsps.values()) for (const socket of namespace.sockets.values()) socket.disconnect(true);

  // Stop restream module processes if active
  if (restreamModuleInstance && typeof restreamModuleInstance.shutdown === 'function') {
    try {
      restreamModuleInstance.shutdown();
      console.log('Restream module shutdown successfully');
    } catch (e) {
      console.warn('Error shutting down restream module:', e.message);
    }
  }

  await flushStatsToDatabase(true); // Persist final disconnect and interrupted-media deltas too.

  // Close MySQL connection if open
  if (db && typeof db.close === 'function') {
    try {
      await db.close();
      console.log('MySQL connection closed successfully');
    } catch (e) {
      console.warn('Error closing MySQL connection during shutdown:', e.message);
    }
  }

  // Then close the server
  server.close(() => {
    console.log('Server closed successfully');
    process.exit(0);
  });

  // Force close after 10 seconds if not closed gracefully
  setTimeout(() => {
    console.log('Forcing server shutdown after timeout');
    process.exit(1);
  }, 10000);
}

// START SERVER
const PORT = process.env.PORT || 3000; //port to listen on
server.listen(PORT, process.env.LISTEN_ADDRESS || '0.0.0.0', () => console.log(`Server listening on PORT ${PORT}`));

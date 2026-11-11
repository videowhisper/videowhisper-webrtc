



// Use mysql2 for better pool support and promise API
const mysql = require('mysql2');

// Global flag to ensure schema migration only runs once
let schemaMigrationCompleted = false;

class Database {

  /**
   * Upsert stats for an account and interval. If a row exists for the accountId and interval, update it; otherwise, insert a new row.
   * @param {Object} params
   * @param {number|string} params.accountId
   * @param {Date|string} params.intervalStart
   * @param {Date|string} params.intervalEnd
   * @param {number} params.maxConnections
   * @param {number} params.maxVideoBitrate - in kbps (kilobits per second)
   * @param {number} params.maxAudioBitrate - in kbps (kilobits per second)
   * @param {number} params.maxPlayers
   * @param {number} params.maxBroadcasters
   * @param {number} params.connects
   * @param {number} params.disconnects
   * @param {number} params.rejects
   * @param {number} params.duration - in seconds (broadcast duration)
   * @param {number} params.durationPlay - in seconds (playback duration)
   * @returns {Promise<void>}
   */
  async upsertStats({
    accountId,
    intervalStart,
    intervalEnd,
    maxConnections = 0,
    maxVideoBitrate = 0,
    maxAudioBitrate = 0,
    maxPlayers = 0,
    maxBroadcasters = 0,
    connects = 0,
    disconnects = 0,
    rejects = 0,
    duration = 0,
    durationPlay = 0
  }, executor = this.pool) {
    if (this.connectionFailed || !this.pool) {
      return Promise.reject(new Error('Database connection failed or pool not available.'));
    }
    // Ensure schema is ready
    if (this.schemaReady) await this.schemaReady;

    // Convert JS Date to MySQL DATETIME string if needed
    function toMySQLDateTime(val) {
      if (!val) return null;
      if (typeof val === 'string') return val.replace('T', ' ').replace('Z', '').slice(0, 19);
      if (val instanceof Date) {
        return val.toISOString().replace('T', ' ').replace('Z', '').slice(0, 19);
      }
      return val;
    }

    const sql = `INSERT INTO stats
      (accountId, intervalStart, intervalEnd, maxConnections, maxVideoBitrate, maxAudioBitrate, maxPlayers, maxBroadcasters, connects, disconnects, rejects, duration, durationPlay)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        maxConnections = GREATEST(maxConnections, VALUES(maxConnections)),
        maxVideoBitrate = GREATEST(maxVideoBitrate, VALUES(maxVideoBitrate)),
        maxAudioBitrate = GREATEST(maxAudioBitrate, VALUES(maxAudioBitrate)),
        maxPlayers = GREATEST(maxPlayers, VALUES(maxPlayers)),
        maxBroadcasters = GREATEST(maxBroadcasters, VALUES(maxBroadcasters)),
        connects = connects + VALUES(connects),
        disconnects = disconnects + VALUES(disconnects),
        rejects = rejects + VALUES(rejects),
        duration = duration + VALUES(duration),
        durationPlay = durationPlay + VALUES(durationPlay),
        updatedAt = CURRENT_TIMESTAMP`;

    const args = [
      accountId,
      toMySQLDateTime(intervalStart),
      toMySQLDateTime(intervalEnd),
      maxConnections,
      maxVideoBitrate,
      maxAudioBitrate,
      maxPlayers,
      maxBroadcasters,
      connects,
      disconnects,
      rejects,
      duration,
      durationPlay
    ];

    if (executor !== this.pool) return executor.query(sql, args);
    return new Promise((resolve, reject) => {
      executor.query(sql, args, (err, result) => {
        if (err) return reject(err);
        resolve(result);
      });
    });
  }

  async ensureStatisticsSchema() {
    if (this.statisticsSchema) return this.statisticsSchema;
    this.statisticsSchema = (async () => {
      if (this.schemaReady) await this.schemaReady;
      const engines = await this.query("SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'stats'");
      if (engines[0]?.ENGINE?.toUpperCase() !== 'INNODB') throw new Error('Transactional stats table required');
      await this.query(`CREATE TABLE IF NOT EXISTS stats_v2_batches (
        batchId CHAR(36) PRIMARY KEY, instanceId CHAR(36) NOT NULL, accountId INT NOT NULL,
        intervalStart DATETIME NOT NULL, intervalEnd DATETIME NOT NULL,
        ingestedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY account_interval (accountId, intervalStart), KEY (intervalStart)
      ) ENGINE=InnoDB`);
      await this.query(`CREATE TABLE IF NOT EXISTS stats_v2 (
        accountId INT NOT NULL, intervalStart DATETIME NOT NULL, intervalEnd DATETIME NOT NULL,
        instanceId CHAR(36) NOT NULL, schemaVersion INT NOT NULL DEFAULT 2,
        metrics TEXT NOT NULL, reasons TEXT NOT NULL,
        updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (accountId, intervalStart, instanceId), KEY (intervalStart)
      ) ENGINE=InnoDB`);
    })().catch(error => { this.statisticsSchema = null; throw error; });
    return this.statisticsSchema;
  }

  // A single transaction claims the immutable ID and writes both compatibility and v2 totals.
  // Retrying after a lost COMMIT acknowledgement cannot add a batch twice.
  async ingestStatistics(batch) {
    await this.ensureStatisticsSchema();
    const { counters, peaks, reasons: allowedReasons } = require('./statistics.cjs');
    if (batch.schemaVersion !== 2 || !/^[a-f0-9-]{36}$/.test(batch.batchId) || !/^[a-f0-9-]{36}$/.test(batch.instanceId) || !Number.isSafeInteger(batch.accountId) || batch.accountId < 1) throw new Error('Invalid statistics batch');
    const start = new Date(batch.intervalStart), end = new Date(batch.intervalEnd);
    if (!Number.isFinite(start.getTime()) || start.getTime() % 3600000 || end - start !== 3600000) throw new Error('Invalid statistics interval');
    const oldest = new Date(Math.floor(Date.now() / 3600000) * 3600000 - 90 * 24 * 3600000);
    // A bounded replay horizon makes expiring the deduplication ledger safe.
    if (start < oldest || start.getTime() > Date.now() + 3600000) throw new Error('Statistics outside retention horizon');
    for (const field of [...counters, ...peaks]) if (!Number.isFinite(batch.metrics[field]) || batch.metrics[field] < 0 || batch.metrics[field] > Number.MAX_SAFE_INTEGER) throw new Error('Invalid metric');
    for (const [key, amount] of Object.entries(batch.reasons)) if (!allowedReasons.has(key) || !Number.isFinite(amount) || amount < 0) throw new Error('Invalid reason');
    const connection = await this.pool.promise().getConnection();
    const mysqlDate = d => d.toISOString().slice(0, 19).replace('T', ' ');
    const args = [batch.accountId, mysqlDate(start), batch.instanceId];
    try {
      await connection.beginTransaction();
      const [claim] = await connection.query('INSERT IGNORE INTO stats_v2_batches (batchId, instanceId, accountId, intervalStart, intervalEnd) VALUES (?, ?, ?, ?, ?)', [batch.batchId, batch.instanceId, batch.accountId, mysqlDate(start), mysqlDate(end)]);
      if (!claim.affectedRows) { await connection.commit(); return; }
      // Serialize concurrent batches/instances without read-modify-write races.
      await connection.query('INSERT IGNORE INTO stats_v2 (accountId, intervalStart, intervalEnd, instanceId, metrics, reasons) VALUES (?, ?, ?, ?, ?, ?)', [batch.accountId, mysqlDate(start), mysqlDate(end), batch.instanceId, '{}', '{}']);
      const [rows] = await connection.query('SELECT metrics, reasons FROM stats_v2 WHERE accountId = ? AND intervalStart = ? AND instanceId = ? FOR UPDATE', args);
      const metrics = JSON.parse(rows[0].metrics), reasons = JSON.parse(rows[0].reasons);
      for (const key of counters) metrics[key] = (metrics[key] || 0) + batch.metrics[key];
      for (const key of peaks) metrics[key] = Math.max(metrics[key] || 0, batch.metrics[key]);
      for (const [key, count] of Object.entries(batch.reasons)) reasons[key] = (reasons[key] || 0) + count;
      await connection.query('UPDATE stats_v2 SET metrics = ?, reasons = ?, updatedAt = CURRENT_TIMESTAMP WHERE accountId = ? AND intervalStart = ? AND instanceId = ?', [JSON.stringify(metrics), JSON.stringify(reasons), ...args]);
      await this.upsertStats({ accountId: batch.accountId, intervalStart: start, intervalEnd: end, ...batch.metrics,
        duration: Math.floor(batch.metrics.duration), durationPlay: Math.floor(batch.metrics.durationPlay) }, connection);
      await connection.commit();
    } catch (error) { try { await connection.rollback(); } catch {} throw error; }
    finally { connection.release(); }
    if (!this.lastStatisticsPrune || Date.now() - this.lastStatisticsPrune > 6 * 3600000) {
      this.lastStatisticsPrune = Date.now();
      const cutoff = mysqlDate(oldest);
      // Small indexed chunks; historical compatibility stats are never rewritten or purged here.
      await this.query('DELETE FROM stats_v2 WHERE intervalStart < ? LIMIT 5000', [cutoff]);
      await this.query('DELETE FROM stats_v2_batches WHERE intervalStart < ? LIMIT 5000', [cutoff]);
    }
  }

  async statisticsSummary(accountId, hours = 24) {
    await this.ensureStatisticsSchema();
    const from = new Date(Math.floor(Date.now() / 3600000) * 3600000 - (hours - 1) * 3600000).toISOString().slice(0, 19).replace('T', ' ');
    const rows = await this.query('SELECT intervalStart, intervalEnd, instanceId, metrics, reasons, updatedAt FROM stats_v2 WHERE accountId = ? AND intervalStart >= ? ORDER BY intervalStart DESC LIMIT 672', [accountId, from]);
    const { counters, peaks } = require('./statistics.cjs');
    const intervals = new Map();
    for (const row of rows) {
      const key = String(row.intervalStart);
      if (!intervals.has(key)) intervals.set(key, { intervalStart: row.intervalStart, intervalEnd: row.intervalEnd, metrics: {}, reasons: {}, instances: 0, updatedAt: row.updatedAt });
      const item = intervals.get(key), metrics = JSON.parse(row.metrics), reasons = JSON.parse(row.reasons);
      for (const k of counters) item.metrics[k] = (item.metrics[k] || 0) + (metrics[k] || 0);
      // Per-instance sampled peaks are maxima, not a falsely precise concurrent fleet total.
      for (const k of peaks) item.metrics[k] = Math.max(item.metrics[k] || 0, metrics[k] || 0);
      for (const [k, v] of Object.entries(reasons)) item.reasons[k] = (item.reasons[k] || 0) + v;
      item.instances++; if (row.updatedAt > item.updatedAt) item.updatedAt = row.updatedAt;
    }
    return { schemaVersion: 2, accountId, hours, interval: 'UTC [start,end)', sampledPeaks: 'maximum-per-instance', historicalLegacyTotals: 'not-corrected', intervals: [...intervals.values()] };
  }

  constructor() {
    this.connectionFailed = false;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 5;

    // Check if database credentials are configured
    if (!process.env.DB_HOST || !process.env.DB_USER || !process.env.DB_NAME) {
      console.error('Database configuration missing. Required environment variables: DB_HOST, DB_USER, DB_NAME, DB_PASSWORD');
      this.connectionFailed = true;
      this.pool = null;
      this.schemaReady = Promise.resolve();
      return;
    }

    // Store configuration for reconnection capability
    this.dbConfig = {
      host: process.env.DB_HOST,
      port: process.env.DB_PORT, // 3306
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      timezone: 'Z', // DATETIME statistics are serialized/read as UTC, independent of host timezone.
      waitForConnections: true,
      connectionLimit: 10, // You can adjust this as needed
      queueLimit: 0
    };

    // Create a connection pool
    this.pool = mysql.createPool(this.dbConfig);
    this.devMode = (process.env.NODE_ENV || "development") === "development";
    // Promise that resolves when schema is ready
    this.schemaReady = this.init();

    // Start periodic connection health check (every 60 seconds)
    this.healthCheckInterval = setInterval(() => {
      this.checkConnectionHealth();
    }, 60000);
  }

  async checkConnectionHealth() {
    if (this.connectionFailed) {
      console.log('Database health check: Connection previously failed, attempting reconnection...');
      try {
        await this.reconnect();
        console.log('Database reconnected successfully');
      } catch (e) {
        console.error('Database reconnection failed:', e.message);
      }
    }
  }

  async reconnect() {
    console.log('Attempting to reconnect to database...');

    // Close existing pool if it exists
    if (this.pool) {
      try {
        await this.close();
        console.log('Closed existing database pool');
      } catch (e) {
        console.warn('Error closing pool during reconnect:', e.message);
      }
    }

    // Create new pool
    this.pool = mysql.createPool(this.dbConfig);
    this.connectionFailed = false;
    this.reconnectAttempts++;

    // Test the connection
    return new Promise((resolve, reject) => {
      this.pool.getConnection((err, connection) => {
        if (err) {
          this.connectionFailed = true;
          console.error('Reconnection failed:', err.message);
          reject(err);
        } else {
          console.log('Database connection test successful');
          connection.release();
          this.connectionFailed = false;
          this.reconnectAttempts = 0; // Reset on success

          // Re-run schema check
          this.schemaReady = this.ensureSchema().then(() => {
            console.log('Schema verification after reconnection complete');
            resolve();
          }).catch((e) => {
            console.error('Schema verification error after reconnection:', e);
            reject(e);
          });
        }
      });
    });
  }

  async init() {
    // Skip initialization if pool was not created (missing credentials)
    if (this.connectionFailed || !this.pool) {
      console.log('Skipping database initialization: Database connection not available');
      return Promise.resolve();
    }

    // Try to get a connection from the pool and handle errors
    return new Promise((resolve) => {
      this.pool.getConnection((err, connection) => {
        if (err) {
          this.connectionFailed = true;
          console.error("Database connection failed:", err.message);
          resolve();
        } else {
          this.connectionFailed = false;
          connection.release();
          // Only call ensureSchema if pool is still available
          if (this.pool && !this.connectionFailed) {
            this.ensureSchema().then(resolve).catch((e) => {
              console.error('Schema migration error:', e);
              resolve();
            });
          } else {
            resolve();
          }
        }
      });
    });
  }

  async ensureSchema() {
    // Skip if schema migration was already completed globally
    if (schemaMigrationCompleted) {
      return Promise.resolve();
    }

    if (this.connectionFailed) {
      console.log('Skipping schema migration: Database connection failed during initialization');
      return Promise.resolve();
    }

    if (!this.pool) {
      console.log('Skipping schema migration: Database pool not initialized');
      return Promise.resolve();
    }

    // Define required tables and fields
    const requiredTables = {
      accounts: {
        sql: `CREATE TABLE IF NOT EXISTS accounts (
          id INT NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          token VARCHAR(255) NOT NULL,
          properties TEXT NOT NULL,
          planId INT,
          meta TEXT,
          contactId INT,
          organizationId INT,
          created INT,
          PRIMARY KEY (id),
          UNIQUE KEY (token),
          KEY (planId),
          KEY (contactId),
          KEY (organizationId),
          KEY (created)
        )`,
        fields: [
          { name: 'id', type: 'INT NOT NULL AUTO_INCREMENT' },
          { name: 'name', type: 'VARCHAR(255) NOT NULL' },
          { name: 'token', type: 'VARCHAR(255) NOT NULL' },
          { name: 'properties', type: 'TEXT NOT NULL' },
          { name: 'planId', type: 'INT' },
          { name: 'meta', type: 'TEXT' },
          { name: 'contactId', type: 'INT' },
          { name: 'organizationId', type: 'INT' },
          { name: 'created', type: 'INT' },
          { name: 'lastAccess', type: 'DATE' }
        ]
      },
      plans: {
        sql: `CREATE TABLE IF NOT EXISTS plans (
          id INT NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          properties TEXT NOT NULL,
          PRIMARY KEY (id)
        )`,
        fields: [
          { name: 'id', type: 'INT NOT NULL AUTO_INCREMENT' },
          { name: 'name', type: 'VARCHAR(255) NOT NULL' },
          { name: 'properties', type: 'TEXT NOT NULL' }
        ]
      },
      organizations: {
        sql: `CREATE TABLE IF NOT EXISTS organizations (
          id INT NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          organizationPlanId INT,
          properties TEXT NOT NULL,
          meta TEXT,
          PRIMARY KEY (id),
          KEY (organizationPlanId)
        )`,
        fields: [
          { name: 'id', type: 'INT NOT NULL AUTO_INCREMENT' },
          { name: 'name', type: 'VARCHAR(255) NOT NULL' },
          { name: 'organizationPlanId', type: 'INT' },
          { name: 'properties', type: 'TEXT NOT NULL' },
          { name: 'meta', type: 'TEXT' }
        ]
      },
      organizationPlans: {
        sql: `CREATE TABLE IF NOT EXISTS organizationPlans (
          id INT NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          properties TEXT NOT NULL,
          PRIMARY KEY (id)
        )`,
        fields: [
          { name: 'id', type: 'INT NOT NULL AUTO_INCREMENT' },
          { name: 'name', type: 'VARCHAR(255) NOT NULL' },
          { name: 'properties', type: 'TEXT NOT NULL' }
        ]
      },
      stats: {
        sql: `CREATE TABLE IF NOT EXISTS stats (
          id BIGINT NOT NULL AUTO_INCREMENT,
          accountId INT NOT NULL,
          intervalStart DATETIME NOT NULL,
          intervalEnd DATETIME NOT NULL,
          maxConnections INT NOT NULL DEFAULT 0,
          maxVideoBitrate INT NOT NULL DEFAULT 0,
          maxAudioBitrate INT NOT NULL DEFAULT 0,
          maxPlayers INT NOT NULL DEFAULT 0,
          maxBroadcasters INT NOT NULL DEFAULT 0,
          connects INT NOT NULL DEFAULT 0,
          disconnects INT NOT NULL DEFAULT 0,
          rejects INT NOT NULL DEFAULT 0,
          duration INT NOT NULL DEFAULT 0,
          durationPlay INT NOT NULL DEFAULT 0,
          createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY uniq_account_interval (accountId, intervalStart, intervalEnd),
          KEY (accountId),
          KEY (intervalStart),
          KEY (intervalEnd)
        )`,
        fields: [
          { name: 'id', type: 'BIGINT NOT NULL AUTO_INCREMENT' },
          { name: 'accountId', type: 'INT NOT NULL' },
          { name: 'intervalStart', type: 'DATETIME NOT NULL' },
          { name: 'intervalEnd', type: 'DATETIME NOT NULL' },
          { name: 'maxConnections', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'maxVideoBitrate', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'maxAudioBitrate', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'maxPlayers', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'maxBroadcasters', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'connects', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'disconnects', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'rejects', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'duration', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'durationPlay', type: 'INT NOT NULL DEFAULT 0' },
          { name: 'createdAt', type: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP' },
          { name: 'updatedAt', type: 'DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' }
        ]
      }
    };

    // Promisify query using the pool
    const queryAsync = (sql, args) => new Promise((resolve, reject) => {
      // Double-check pool availability (should already be checked by ensureSchema)
      if (this.connectionFailed || !this.pool) {
        console.log('Skipping query in ensureSchema: Database pool not available');
        return resolve([]); // Return empty result instead of rejecting
      }
      this.pool.query(sql, args, (err, result) => {
        if (err) return reject(err);
        resolve(result);
      });
    });

    for (const [table, def] of Object.entries(requiredTables)) {
      // Create table if not exists
      await queryAsync(def.sql);
      // Check for missing fields
      let results;
      try {
        results = await queryAsync(`DESCRIBE ${table}`);
      } catch (err) {
        console.error(`Error describing table ${table}:`, err.message);
        continue;
      }

      // Skip field checking if DESCRIBE returned no results (pool unavailable or table doesn't exist)
      if (!results || results.length === 0) {
        continue;
      }

      const existingFields = results.map(r => r.Field);
      for (const field of def.fields) {
        if (!existingFields.includes(field.name)) {
          const alterSql = `ALTER TABLE ${table} ADD COLUMN ${field.name} ${field.type}`;
          try {
            await queryAsync(alterSql);
            console.log(`Added missing field ${field.name} to ${table}`);
          } catch (err) {
            console.error(`Error adding field ${field.name} to ${table}:`, err.message);
          }
        }
      }
    }

    // Seed default organizationPlan if table is empty
    try {
      const orgPlanRows = await queryAsync('SELECT COUNT(*) AS cnt FROM organizationPlans');
      if (orgPlanRows && orgPlanRows[0] && orgPlanRows[0].cnt === 0) {
        await queryAsync(
          "INSERT INTO organizationPlans (id, name, properties) VALUES (1, 'Default', ?)",
          [JSON.stringify({ accounts: 1 })]
        );
        console.log('Seeded default organizationPlan (id=1)');
      }
    } catch (err) {
      console.error('Error seeding default organizationPlan:', err.message);
    }

    // Mark schema migration as completed
    schemaMigrationCompleted = true;
    console.log('Schema migration completed successfully');
  }

  query(sql, args) {
    if (this.connectionFailed || !this.pool) {
      return Promise.reject(new Error('Database connection failed or pool not available.'));
    }
    return new Promise((resolve, reject) => {
      this.pool.query(sql, args, (err, rows) => {
        if (err) return reject(err);
        resolve(rows);
      });
    });
  }


  close() {
    // Clear health check interval
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }

    return new Promise((resolve, reject) => {
      if (this.connectionFailed || !this.pool) return resolve();
      this.pool.end(err => {
        this.pool = null; // Clear the pool reference
        if (err) return reject(err);
        resolve();
      });
    });
  }

  async getAccounts() {
    if (this.connectionFailed || !this.pool) {
      return Promise.reject(new Error('Database connection failed or pool not available.'));
    }
    // Wait for schema to be ready
    if (this.schemaReady) await this.schemaReady;
    return new Promise((resolve, reject) => {
      this.query(`
        SELECT a.id, a.name, a.token, a.properties, a.lastAccess, p.properties AS plan
        FROM accounts a
        LEFT JOIN plans p ON a.planId = p.id
      `)
      .then(rows => {
        const accounts = rows.reduce((acc, row) => {
          const { id, name, token, properties, plan, lastAccess } = row;
          // Parse properties with error handling
          let props = {};
          try {
            props = properties ? JSON.parse(properties) : {};
          } catch (error) {
            console.warn(`Invalid JSON in properties for account #${id} ${name}: ${error.message}`);
          }
          // Parse plan with error handling
          let planProps = {};
          try {
            planProps = plan ? JSON.parse(plan) : {};
          } catch (error) {
            console.warn(`Invalid JSON in plan for account #${id} ${name}: ${error.message}`);
          }
          if (token) {
            acc[token] = { id, name, token, properties: props, plan: planProps, lastAccess };
          }
          return acc;
        }, {});
        console.log(`Loaded ${Object.keys(accounts).length} account(s) from the database`);
        resolve(accounts);
      })
      .catch(err => {
        console.error('Error loading accounts and plans from the database:', err);
        reject(err);
      });
    });
  }

  /**
   * Update lastAccess for an account (by token) to today if not already today
   * @param {string} token
   * @returns {Promise<void>}
   */
  updateLastAccess(token) {
    if (this.connectionFailed || !this.pool) {
      return Promise.reject(new Error('Database connection failed or pool not available.'));
    }
    // MySQL CURDATE() returns date without time
    const sql = `UPDATE accounts SET lastAccess = CURDATE() WHERE token = ? AND (lastAccess IS NULL OR lastAccess <> CURDATE())`;
    return new Promise((resolve, reject) => {
      this.pool.query(sql, [token], (err, result) => {
        if (err) return reject(err);
        resolve(result);
      });
    });
  }
  
}

module.exports = Database;

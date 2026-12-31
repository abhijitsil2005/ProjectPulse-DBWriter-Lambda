// Database access for the processor.
//
// One small pool per Lambda container: the SQS trigger's maximum concurrency
// caps how many containers run at once, so it also caps database
// connections (concurrency x DB_POOL_MAX).
//
// Sign-in: with DB_IAM_AUTH=true the processor signs in with a short-lived
// IAM token (no password stored anywhere). Otherwise it uses DB_PASSWORD,
// which the deployment fills from Secrets Manager.
const { Pool } = require('pg');

let pool;
let signer;

function sslOption() {
  if (process.env.DB_SSL === 'false') return false;
  // RDS presents an Amazon-issued certificate. Set DB_SSL_CA to the RDS CA
  // bundle to verify it; without it the connection is still encrypted.
  if (process.env.DB_SSL_CA) return { ca: process.env.DB_SSL_CA, rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

async function iamToken() {
  if (!signer) {
    const { Signer } = require('@aws-sdk/rds-signer');
    signer = new Signer({
      hostname: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 5432),
      username: process.env.DB_USER,
      region: process.env.AWS_REGION,
    });
  }
  return signer.getAuthToken();
}

function getPool() {
  if (pool) return pool;
  const useIam = process.env.DB_IAM_AUTH === 'true';
  pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    // pg calls this for each new connection, so a token never goes stale.
    password: useIam ? iamToken : process.env.DB_PASSWORD,
    ssl: useIam ? sslOption() || { rejectUnauthorized: false } : sslOption(),
    max: Number(process.env.DB_POOL_MAX || 2),
    idleTimeoutMillis: 30_000,
    // The first IAM sign-in after a quiet spell can take several seconds
    // while RDS checks the token, so allow 15 s before giving up.
    connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS || 15_000),
    statement_timeout: 10_000,
  });
  return pool;
}

// Runs `fn` inside one transaction. `context` sets the same row-level
// security settings the ProjectPulse app uses (app.company_id,
// app.project_id), local to this transaction only.
async function withTransaction(context, fn, { db = getPool() } = {}) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await setContext(client, context);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function setContext(client, context = {}) {
  if (context.company_id) {
    await client.query('SELECT set_config($1, $2, true)', ['app.company_id', String(context.company_id)]);
  }
  if (context.project_id) {
    await client.query('SELECT set_config($1, $2, true)', ['app.project_id', String(context.project_id)]);
  }
}

module.exports = { getPool, withTransaction, setContext };

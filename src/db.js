/**
 * Thin wrapper over a `pg` pool.
 *
 * `pg` is imported lazily so the pure parts of this library — SQL builders,
 * migration planning, identifier validation — stay dependency-free and their
 * tests run with nothing installed.
 */

/**
 * @param {object} [opts]
 * @param {string} [opts.connectionString]     defaults to $DATABASE_URL
 * @param {number} [opts.max]                  pool size
 * @param {number} [opts.statementTimeoutMs]   server-side kill switch for runaway queries
 * @param {string} [opts.applicationName]      shows up in pg_stat_activity
 * @returns {Promise<import('pg').Pool>}
 */
export async function createPool(opts = {}) {
  const {
    connectionString = process.env.DATABASE_URL,
    max = 10,
    statementTimeoutMs = 60_000,
    idleTimeoutMillis = 30_000,
    applicationName = 'pg-warehouse-kit',
  } = opts;

  if (!connectionString) throw new Error('connectionString or $DATABASE_URL is required');

  const { default: pg } = await import('pg');

  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis,
    application_name: applicationName,
    // A query with no ceiling can hold a lock forever. Set it at the connection
    // level so every caller inherits it, including the ones that forget.
    statement_timeout: statementTimeoutMs,
    // Postgres returns NUMERIC as a string on purpose — it does not fit in a
    // JS double. Anything that silently parses it is losing money, literally.
  });

  // A pool that emits 'error' with no listener crashes the process.
  pool.on('error', (err) => console.error('[pg] idle client error:', err.message));

  return pool;
}

/**
 * Run `fn` inside a transaction on a dedicated client, committing on success and
 * rolling back on any throw.
 *
 * Taking a client explicitly matters: `pool.query()` may land each statement on a
 * different connection, so a BEGIN issued that way can commit work that was never
 * meant to be in the transaction.
 *
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @param {{isolation?: 'read committed'|'repeatable read'|'serializable', readOnly?: boolean}} [opts]
 * @returns {Promise<T>}
 */
export async function withTransaction(pool, fn, opts = {}) {
  const { isolation, readOnly = false } = opts;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    if (isolation) await client.query(`SET TRANSACTION ISOLATION LEVEL ${isolation.toUpperCase()}`);
    if (readOnly) await client.query('SET TRANSACTION READ ONLY');

    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    // Rollback can itself fail if the connection died; the original error is the
    // interesting one, so never let this replace it.
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Advisory-lock helper for jobs that must not run twice concurrently
 * (a nightly refresh, a backfill). Returns false immediately if the lock is
 * taken — a scheduled job that queues behind its own previous run is how you
 * get five copies of it at 3am.
 *
 * @template T
 * @param {import('pg').Pool} pool
 * @param {number} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ran: boolean, result?: T}>}
 */
export async function withJobLock(pool, key, fn) {
  const client = await pool.connect();
  try {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS acquired', [key]);
    if (!rows[0].acquired) return { ran: false };

    try {
      return { ran: true, result: await fn(client) };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [key]);
    }
  } finally {
    client.release();
  }
}

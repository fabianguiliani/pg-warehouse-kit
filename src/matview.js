import { qualified } from './identifier.js';

/**
 * Materialized view refresh.
 *
 * The trap: plain `REFRESH MATERIALIZED VIEW` takes an ACCESS EXCLUSIVE lock, so
 * every dashboard querying that view blocks until the refresh finishes. On a view
 * that takes 40 seconds to rebuild, that is a 40-second outage — nightly, at the
 * exact moment the morning reports run.
 *
 * `CONCURRENTLY` avoids the lock, but Postgres only allows it when the view has a
 * UNIQUE index and has been populated at least once. Both preconditions are
 * checked here, because the failure modes are unhelpful: "cannot refresh
 * concurrently" tells you nothing about which index is missing.
 */

/**
 * @param {{query: Function}} db
 * @param {string} view  schema-qualified
 * @returns {Promise<{exists: boolean, populated: boolean, uniqueIndexes: string[]}>}
 */
export async function inspectMatview(db, view) {
  const [schema, name] = view.includes('.') ? view.split('.') : ['public', view];

  const { rows } = await db.query(
    `SELECT c.oid, c.relispopulated
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'm' AND n.nspname = $1 AND c.relname = $2`,
    [schema, name],
  );
  if (rows.length === 0) return { exists: false, populated: false, uniqueIndexes: [] };

  const { rows: idx } = await db.query(
    `SELECT i.relname
       FROM pg_index x
       JOIN pg_class i ON i.oid = x.indexrelid
      WHERE x.indrelid = $1 AND x.indisunique AND x.indpred IS NULL`,
    [rows[0].oid],
  );

  return { exists: true, populated: rows[0].relispopulated, uniqueIndexes: idx.map((r) => r.relname) };
}

/**
 * Refresh a materialized view, concurrently when that is legal.
 *
 * @param {{query: Function}} db
 * @param {string} view
 * @param {{concurrently?: 'auto'|boolean, statementTimeoutMs?: number, log?: (msg: string) => void, now?: () => number}} [opts]
 * @returns {Promise<{view: string, concurrent: boolean, durationMs: number}>}
 */
export async function refreshMatview(db, view, opts = {}) {
  const { concurrently = 'auto', statementTimeoutMs, log = () => {}, now = Date.now } = opts;
  const target = qualified(view);

  let concurrent = concurrently === true;
  if (concurrently === 'auto') {
    const info = await inspectMatview(db, view);
    if (!info.exists) throw new Error(`materialized view ${view} does not exist`);

    // First populate must be non-concurrent; after that a unique index is required.
    concurrent = info.populated && info.uniqueIndexes.length > 0;
    if (info.populated && !concurrent) {
      log(`${view}: no unique index — refreshing with an exclusive lock (readers will block)`);
    }
  }

  const startedAt = now();
  if (statementTimeoutMs) await db.query(`SET LOCAL statement_timeout = ${Number(statementTimeoutMs)}`);
  await db.query(`REFRESH MATERIALIZED VIEW ${concurrent ? 'CONCURRENTLY ' : ''}${target}`);

  const durationMs = now() - startedAt;
  log(`${view}: refreshed${concurrent ? ' concurrently' : ''} in ${durationMs}ms`);
  return { view, concurrent, durationMs };
}

/**
 * Refresh several views in dependency order, one at a time.
 *
 * Deliberately sequential: concurrent refreshes of views over the same base
 * tables multiply IO for no wall-clock gain, and a downstream view refreshed
 * before its upstream produces a result that is quietly one cycle stale.
 *
 * @param {{query: Function}} db
 * @param {string[]} views  in dependency order, upstream first
 * @param {object} [opts]
 * @returns {Promise<{results: object[], failures: object[]}>}
 */
export async function refreshAll(db, views, opts = {}) {
  const { continueOnError = false, ...rest } = opts;
  const results = [];
  const failures = [];

  for (const view of views) {
    try {
      results.push(await refreshMatview(db, view, rest));
    } catch (err) {
      failures.push({ view, error: err.message });
      // Continuing past a failure means everything downstream of it is now built
      // on stale data — only do it when the caller says the views are independent.
      if (!continueOnError) break;
    }
  }

  return { results, failures };
}

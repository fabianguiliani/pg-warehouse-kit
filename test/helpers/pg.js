/**
 * Database handle for the integration suite.
 *
 * Defaults to **PGlite** — real PostgreSQL compiled to WebAssembly — so `npm test`
 * exercises the whole warehouse (DDL, constraints, generated columns, partial
 * unique indexes, `REFRESH MATERIALIZED VIEW CONCURRENTLY`, advisory locks)
 * against an actual Postgres query planner, with no Docker and no service to
 * start. Set `DATABASE_URL` to run the identical suite against a real server.
 *
 * The adapter exists because the two drivers disagree on two small things:
 * PGlite reports `affectedRows` where `pg` reports `rowCount`, and its `query()`
 * takes a single statement while migration files contain many.
 */

/**
 * @returns {Promise<{db: object, kind: 'pglite'|'pg', close: () => Promise<void>}>}
 */
export async function makeDb() {
  if (process.env.DATABASE_URL) {
    const { createPool } = await import('../../src/db.js');
    const pool = await createPool();
    return { db: pool, kind: 'pg', close: () => pool.end() };
  }

  const { PGlite } = await import('@electric-sql/pglite');
  const pg = await PGlite.create();

  const query = async (text, params) => {
    // Parameterised statements are always single; unparameterised text may be a
    // whole migration file, which only exec() will accept.
    if (params?.length) {
      const r = await pg.query(text, params);
      return { rows: r.rows ?? [], rowCount: r.affectedRows ?? r.rows?.length ?? 0 };
    }
    const results = await pg.exec(text);
    const last = results.at(-1) ?? {};
    return { rows: last.rows ?? [], rowCount: last.affectedRows ?? last.rows?.length ?? 0 };
  };

  const db = {
    query,
    // Single connection, so a "client" is the same handle. Enough for
    // withTransaction, which only needs BEGIN/COMMIT to land in order.
    connect: async () => ({ query, release: () => {} }),
    end: () => pg.close(),
  };

  return { db, kind: 'pglite', close: () => pg.close() };
}

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Forward-only migration runner.
 *
 * Three properties, each earned the hard way:
 *
 *  1. **A session advisory lock**, so two app instances booting at the same moment
 *     cannot both run migration 007. Postgres holds the lock across the whole run
 *     and releases it if the connection dies, which is exactly the failure mode a
 *     lock table handles badly.
 *  2. **Checksums on applied migrations.** Editing a file that already ran in
 *     production is the single most common way environments silently diverge —
 *     staging has the fixed version, production has the original, and nothing
 *     ever tells you. This refuses to start instead.
 *  3. **Each migration in its own transaction.** Postgres has transactional DDL,
 *     so a failed migration rolls back cleanly and the ledger stays truthful.
 *     One giant transaction around everything sounds safer but makes a partial
 *     failure impossible to resume from.
 */

/** Arbitrary but fixed — any two processes using this library must agree. */
const LOCK_KEY = 4_027_213_001;

const LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version     text        PRIMARY KEY,
  checksum    text        NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  duration_ms integer     NOT NULL
)`;

/** @param {string} sql */
export const checksum = (sql) =>
  createHash('sha256').update(sql.replace(/\r\n/g, '\n').trimEnd()).digest('hex').slice(0, 32);

/**
 * Read `NNN_name.sql` files from a directory, in version order.
 * @param {string} dir
 * @returns {Promise<Array<{version: string, name: string, sql: string, checksum: string}>>}
 */
export async function loadMigrations(dir) {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

  const migrations = await Promise.all(files.map(async (file) => {
    const match = /^(\d+)[_-](.+)\.sql$/.exec(file);
    if (!match) throw new Error(`migration filename must be NNN_name.sql, got "${file}"`);
    const sql = await readFile(join(dir, file), 'utf8');
    return { version: match[1], name: match[2], file, sql, checksum: checksum(sql) };
  }));

  const seen = new Set();
  for (const m of migrations) {
    if (seen.has(m.version)) throw new Error(`duplicate migration version ${m.version}`);
    seen.add(m.version);
  }
  return migrations;
}

/**
 * Decide what to run. Pure: takes the desired and applied sets, returns a plan.
 *
 * @param {Array<{version: string, checksum: string, file?: string}>} migrations
 * @param {Array<{version: string, checksum: string}>} applied
 * @returns {{pending: object[], drift: Array<{version: string, expected: string, actual: string}>, unknown: string[]}}
 */
export function planMigrations(migrations, applied) {
  const appliedBy = new Map(applied.map((a) => [a.version, a.checksum]));

  const drift = migrations
    .filter((m) => appliedBy.has(m.version) && appliedBy.get(m.version) !== m.checksum)
    .map((m) => ({ version: m.version, expected: appliedBy.get(m.version), actual: m.checksum }));

  // Rows in the ledger with no file: someone deleted a migration, or this
  // database is ahead of this checkout. Either way the operator should know.
  const known = new Set(migrations.map((m) => m.version));
  const unknown = applied.map((a) => a.version).filter((v) => !known.has(v));

  return { pending: migrations.filter((m) => !appliedBy.has(m.version)), drift, unknown };
}

/**
 * Apply every pending migration.
 *
 * @param {{query: Function, connect?: Function}} db  a pg Client or Pool
 * @param {string} dir
 * @param {{dryRun?: boolean, allowDrift?: boolean, log?: (msg: string) => void, now?: () => number}} [opts]
 * @returns {Promise<{applied: string[], skipped: string[], drift: object[]}>}
 */
export async function migrate(db, dir, opts = {}) {
  const { dryRun = false, allowDrift = false, log = console.log, now = Date.now } = opts;

  const migrations = await loadMigrations(dir);
  await db.query(LEDGER_DDL);

  // Serialise concurrent deployers. Session-scoped so a crashed process releases it.
  await db.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    const { rows: applied } = await db.query('SELECT version, checksum FROM public.schema_migrations');
    const plan = planMigrations(migrations, applied);

    if (plan.drift.length && !allowDrift) {
      const detail = plan.drift.map((d) => `  ${d.version}: applied ${d.expected}, file is now ${d.actual}`).join('\n');
      throw new Error(
        `migration checksum drift — these already ran with different contents:\n${detail}\n` +
        'Write a new forward migration instead of editing history.',
      );
    }
    for (const version of plan.unknown) {
      log(`warning: database has migration ${version} with no matching file`);
    }

    if (plan.pending.length === 0) {
      log(`schema up to date (${applied.length} migrations applied)`);
      return { applied: [], skipped: applied.map((a) => a.version), drift: plan.drift };
    }

    if (dryRun) {
      for (const m of plan.pending) log(`would apply ${m.version} ${m.name}`);
      return { applied: [], skipped: [], drift: plan.drift, pending: plan.pending.map((m) => m.version) };
    }

    const done = [];
    for (const m of plan.pending) {
      const startedAt = now();
      await db.query('BEGIN');
      try {
        await db.query(m.sql);
        await db.query(
          'INSERT INTO public.schema_migrations (version, checksum, duration_ms) VALUES ($1, $2, $3)',
          [m.version, m.checksum, now() - startedAt],
        );
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK');
        throw new Error(`migration ${m.version} (${m.name}) failed: ${err.message}`, { cause: err });
      }
      log(`applied ${m.version} ${m.name} (${now() - startedAt}ms)`);
      done.push(m.version);
    }

    return { applied: done, skipped: [], drift: plan.drift };
  } finally {
    await db.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]);
  }
}

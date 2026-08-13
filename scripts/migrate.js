#!/usr/bin/env node
/**
 * Migration CLI.
 *
 *   DATABASE_URL=postgres://… node scripts/migrate.js            # apply
 *   DATABASE_URL=postgres://… node scripts/migrate.js --dry-run  # show the plan
 *   DATABASE_URL=postgres://… node scripts/migrate.js --status   # what is applied
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { createPool } from '../src/db.js';
import { migrate, loadMigrations, planMigrations } from '../src/migrate.js';

const SQL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'sql');

const flags = new Set(process.argv.slice(2));
const pool = await createPool();

try {
  if (flags.has('--status')) {
    const migrations = await loadMigrations(SQL_DIR);
    const { rows } = await pool.query(
      `SELECT version, checksum, applied_at, duration_ms
         FROM public.schema_migrations ORDER BY version`,
    ).catch(() => ({ rows: [] }));

    const plan = planMigrations(migrations, rows);
    const appliedAt = new Map(rows.map((r) => [r.version, r.applied_at]));

    for (const m of migrations) {
      const at = appliedAt.get(m.version);
      const drifted = plan.drift.some((d) => d.version === m.version);
      const mark = drifted ? 'DRIFT  ' : at ? 'applied' : 'pending';
      console.log(`${mark}  ${m.version}  ${m.name}${at ? `  ${new Date(at).toISOString()}` : ''}`);
    }
    for (const v of plan.unknown) console.log(`unknown  ${v}  (in database, no file here)`);
  } else {
    const result = await migrate(pool, SQL_DIR, { dryRun: flags.has('--dry-run') });
    if (!flags.has('--dry-run') && result.applied.length === 0) console.log('nothing to do');
  }
} catch (err) {
  console.error(`\n${err.message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}

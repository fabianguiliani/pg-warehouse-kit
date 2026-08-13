import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { planMigrations, loadMigrations, checksum, migrate } from '../src/migrate.js';
import { FakeDb } from './helpers/fake-db.js';

async function migrationsDir(files) {
  const dir = await mkdtemp(join(tmpdir(), 'mig-'));
  for (const [name, sql] of Object.entries(files)) await writeFile(join(dir, name), sql, 'utf8');
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('migrations load in version order regardless of directory order', async (t) => {
  const { dir, cleanup } = await migrationsDir({
    '010_marts.sql': 'CREATE SCHEMA mart;',
    '001_raw.sql': 'CREATE SCHEMA raw;',
    '002_core.sql': 'CREATE SCHEMA core;',
  });
  t.after(cleanup);

  const loaded = await loadMigrations(dir);
  assert.deepEqual(loaded.map((m) => m.version), ['001', '002', '010']);
  assert.deepEqual(loaded.map((m) => m.name), ['raw', 'core', 'marts']);
});

test('a badly named file is rejected instead of silently skipped', async (t) => {
  const { dir, cleanup } = await migrationsDir({ 'fix-the-thing.sql': 'SELECT 1;' });
  t.after(cleanup);

  await assert.rejects(loadMigrations(dir), /NNN_name\.sql/);
});

test('duplicate versions are caught', async (t) => {
  const { dir, cleanup } = await migrationsDir({ '001_a.sql': 'SELECT 1;', '001_b.sql': 'SELECT 2;' });
  t.after(cleanup);

  await assert.rejects(loadMigrations(dir), /duplicate migration version 001/);
});

test('checksums ignore trailing whitespace and line endings', () => {
  assert.equal(checksum('SELECT 1;\n'), checksum('SELECT 1;'));
  assert.equal(checksum('SELECT 1;\r\nSELECT 2;'), checksum('SELECT 1;\nSELECT 2;'));
  assert.notEqual(checksum('SELECT 1;'), checksum('SELECT 2;'));
});

test('the plan is everything not yet applied', () => {
  const migrations = [
    { version: '001', checksum: 'a' },
    { version: '002', checksum: 'b' },
    { version: '003', checksum: 'c' },
  ];
  const plan = planMigrations(migrations, [{ version: '001', checksum: 'a' }]);

  assert.deepEqual(plan.pending.map((m) => m.version), ['002', '003']);
  assert.deepEqual(plan.drift, []);
  assert.deepEqual(plan.unknown, []);
});

test('editing an already-applied migration is detected as drift', () => {
  const plan = planMigrations(
    [{ version: '001', checksum: 'EDITED' }],
    [{ version: '001', checksum: 'original' }],
  );

  assert.deepEqual(plan.pending, []);
  assert.deepEqual(plan.drift, [{ version: '001', expected: 'original', actual: 'EDITED' }]);
});

test('a database ahead of the checkout is reported, not ignored', () => {
  const plan = planMigrations(
    [{ version: '001', checksum: 'a' }],
    [{ version: '001', checksum: 'a' }, { version: '002', checksum: 'b' }],
  );

  assert.deepEqual(plan.unknown, ['002'], 'someone deployed a migration this checkout does not have');
});

test('migrate applies pending files, each in its own transaction', async (t) => {
  const { dir, cleanup } = await migrationsDir({
    '001_raw.sql': 'CREATE SCHEMA raw;',
    '002_core.sql': 'CREATE SCHEMA core;',
  });
  t.after(cleanup);

  const db = new FakeDb([{ match: /SELECT version, checksum/, rows: [] }]);
  const out = await migrate(db, dir, { log: () => {} });

  assert.deepEqual(out.applied, ['001', '002']);
  assert.equal(db.find(/^BEGIN$/).length, 2, 'one transaction per migration, not one for all');
  assert.equal(db.find(/^COMMIT$/).length, 2);
  assert.equal(db.find(/INSERT INTO public\.schema_migrations/).length, 2);
});

test('migrate takes an advisory lock so two deployers cannot race', async (t) => {
  const { dir, cleanup } = await migrationsDir({ '001_raw.sql': 'CREATE SCHEMA raw;' });
  t.after(cleanup);

  const db = new FakeDb();
  await migrate(db, dir, { log: () => {} });

  assert.ok(db.ran(/pg_advisory_lock/), 'locked');
  assert.ok(db.ran(/pg_advisory_unlock/), 'and released');
  assert.ok(
    db.statements.indexOf('SELECT pg_advisory_lock($1)') < db.statements.findIndex((s) => /CREATE SCHEMA raw/.test(s)),
    'the lock is taken before any DDL runs',
  );
});

test('the lock is released even when a migration fails', async (t) => {
  const { dir, cleanup } = await migrationsDir({ '001_bad.sql': 'CREATE SCHEMA raw;' });
  t.after(cleanup);

  const db = new FakeDb([{ match: /CREATE SCHEMA raw/, throws: new Error('syntax error') }]);

  await assert.rejects(migrate(db, dir, { log: () => {} }), /migration 001 \(bad\) failed/);
  assert.ok(db.ran(/^ROLLBACK$/), 'the transaction was rolled back');
  assert.ok(db.ran(/pg_advisory_unlock/), 'and the lock did not leak');
});

test('drift refuses to run rather than diverging environments', async (t) => {
  const { dir, cleanup } = await migrationsDir({ '001_raw.sql': 'CREATE SCHEMA raw_edited;' });
  t.after(cleanup);

  const db = new FakeDb([
    { match: /SELECT version, checksum/, rows: [{ version: '001', checksum: 'stale-checksum' }] },
  ]);

  await assert.rejects(migrate(db, dir, { log: () => {} }), /checksum drift/);
  assert.equal(db.find(/CREATE SCHEMA raw_edited/).length, 0, 'nothing was applied');
});

test('dryRun reports the plan without touching anything', async (t) => {
  const { dir, cleanup } = await migrationsDir({ '001_raw.sql': 'CREATE SCHEMA raw;' });
  t.after(cleanup);

  const lines = [];
  const db = new FakeDb();
  const out = await migrate(db, dir, { dryRun: true, log: (m) => lines.push(m) });

  assert.deepEqual(out.applied, []);
  assert.deepEqual(out.pending, ['001']);
  assert.match(lines.join('\n'), /would apply 001 raw/);
  assert.equal(db.find(/CREATE SCHEMA raw/).length, 0);
});

test('an up-to-date schema is a no-op', async (t) => {
  const { dir, cleanup } = await migrationsDir({ '001_raw.sql': 'CREATE SCHEMA raw;' });
  t.after(cleanup);

  const [m] = await loadMigrations(dir);
  const db = new FakeDb([{ match: /SELECT version, checksum/, rows: [{ version: '001', checksum: m.checksum }] }]);

  const out = await migrate(db, dir, { log: () => {} });
  assert.deepEqual(out.applied, []);
  assert.equal(db.find(/^BEGIN$/).length, 0);
});

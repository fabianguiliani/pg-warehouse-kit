import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { makeDb } from './helpers/pg.js';
import { withTransaction } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { bulkUpsert } from '../src/upsert.js';
import { refreshMatview } from '../src/matview.js';

/**
 * Integration suite — the whole warehouse, end to end, against a real Postgres.
 *
 * By default it runs on PGlite (Postgres compiled to WASM), so `npm test` on a
 * fresh clone exercises the actual DDL, constraints, generated columns, partial
 * unique indexes, materialized-view refresh and advisory locks with nothing to
 * install and no service to start.
 *
 * To run the identical suite against a real server:
 *   DATABASE_URL=postgres://user:pw@host/db npm test
 */
const SQL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'sql');

test('integration', async (t) => {
  const { db: pool, kind, close } = await makeDb();
  t.diagnostic(`running against ${kind}`);
  t.after(close);

  // Re-runnable: start from a clean slate whichever backend we are on.
  await pool.query('DROP SCHEMA IF EXISTS mart CASCADE');
  await pool.query('DROP SCHEMA IF EXISTS core CASCADE');
  await pool.query('DROP SCHEMA IF EXISTS raw CASCADE');
  await pool.query('DROP TABLE IF EXISTS public.schema_migrations');

  await t.test('the schema applies cleanly from scratch', async () => {
    const out = await migrate(pool, SQL_DIR, { log: () => {} });
    assert.ok(out.applied.length >= 4, `applied ${out.applied.length} migrations`);
  });

  await t.test('re-running is a no-op', async () => {
    const out = await migrate(pool, SQL_DIR, { log: () => {} });
    assert.deepEqual(out.applied, []);
  });

  await t.test('the date dimension was generated', async () => {
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM core.dim_date');
    assert.ok(rows[0].n > 4000, 'a decade of dates');
  });

  let locationKey;
  let itemKey;

  await t.test('dimensions load and return their surrogate keys', async () => {
    const loc = await pool.query(
      `INSERT INTO core.dim_location (source_system, source_id, name, region)
       VALUES ('pos', 'L1', 'Midtown', 'Atlanta')
       ON CONFLICT (source_system, source_id) DO UPDATE SET name = EXCLUDED.name
       RETURNING location_key`,
    );
    locationKey = loc.rows[0].location_key;

    // Explicit valid_from: this version has been in effect since January, which
    // is what makes the point-in-time test below meaningful.
    const item = await pool.query(
      `INSERT INTO core.dim_item (source_system, source_id, name, category, list_price, valid_from)
       VALUES ('pos', 'I1', 'Al Pastor Taco', 'tacos', 4.25, '2026-01-01T00:00:00Z')
       RETURNING item_key`,
    );
    itemKey = item.rows[0].item_key;

    assert.ok(locationKey > 0 && itemKey > 0);
  });

  const SPEC = {
    table: 'core.fct_order_line',
    columns: [
      { name: 'source_system', type: 'text' },
      { name: 'source_order_id', type: 'text' },
      { name: 'line_no', type: 'integer' },
      { name: 'location_key', type: 'bigint' },
      { name: 'item_key', type: 'bigint' },
      { name: 'business_date', type: 'date' },
      { name: 'ordered_at', type: 'timestamptz' },
      { name: 'channel', type: 'text' },
      { name: 'quantity', type: 'numeric(12,3)' },
      { name: 'gross_amount', type: 'numeric(12,2)' },
      { name: 'discount_amount', type: 'numeric(12,2)' },
      { name: 'net_amount', type: 'numeric(12,2)' },
      { name: 'unit_cost', type: 'numeric(12,4)' },
    ],
    conflictTarget: ['source_system', 'source_order_id', 'line_no'],
    onUpdateExpressions: { updated_at: 'now()' },
  };

  const line = (id, over = {}) => ({
    source_system: 'pos',
    source_order_id: id,
    line_no: 1,
    location_key: locationKey,
    item_key: itemKey,
    business_date: '2026-03-14',
    ordered_at: '2026-03-14T18:30:00Z',
    channel: 'dine-in',
    quantity: 2,
    gross_amount: '8.50',
    discount_amount: '0.00',
    net_amount: '8.50',
    unit_cost: '1.2500',
    ...over,
  });

  await t.test('bulk upsert loads a batch in one statement per chunk', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => line(`O${i}`));
    const out = await bulkUpsert(pool, SPEC, rows, { chunkSize: 100 });

    assert.equal(out.chunks, 3);
    assert.equal(out.rowCount, 250);
  });

  await t.test('re-running the same batch is idempotent, not duplicative', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => line(`O${i}`));
    await bulkUpsert(pool, SPEC, rows, { chunkSize: 100 });

    const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM core.fct_order_line');
    assert.equal(n, 250, 'still 250 rows after a second load');
  });

  await t.test('an unchanged re-run writes nothing at all', async () => {
    const before = await pool.query('SELECT max(updated_at) AS t FROM core.fct_order_line');
    const out = await bulkUpsert(pool, SPEC, [line('O0')]);
    const after = await pool.query('SELECT max(updated_at) AS t FROM core.fct_order_line');

    assert.equal(out.rowCount, 0, 'the IS DISTINCT FROM guard suppressed the write');
    assert.deepEqual(after.rows[0].t, before.rows[0].t, 'updated_at still means "when it actually changed"');
  });

  await t.test('a changed row is updated in place', async () => {
    const out = await bulkUpsert(pool, SPEC, [line('O0', { quantity: 9, gross_amount: '38.25', net_amount: '38.25' })]);
    assert.equal(out.rowCount, 1);

    const { rows } = await pool.query(
      'SELECT quantity FROM core.fct_order_line WHERE source_order_id = $1', ['O0'],
    );
    assert.equal(Number(rows[0].quantity), 9);
  });

  await t.test('the net-amount check constraint actually fires', async () => {
    await assert.rejects(
      bulkUpsert(pool, SPEC, [line('BAD', { gross_amount: '10.00', discount_amount: '2.00', net_amount: '10.00' })]),
      /fct_order_line_net_ck/,
    );
  });

  await t.test('the mart refreshes concurrently and the numbers add up', async () => {
    // First refresh populates; only then is CONCURRENTLY legal.
    await refreshMatview(pool, 'mart.daily_location_sales', { concurrently: false });
    const out = await refreshMatview(pool, 'mart.daily_location_sales');
    assert.equal(out.concurrent, true, 'the unique index makes a lock-free refresh possible');

    const { rows } = await pool.query(
      `SELECT orders, units, net_revenue, cost_coverage_pct
         FROM mart.daily_location_sales
        WHERE business_date = '2026-03-14' AND channel = 'dine-in'`,
    );
    assert.equal(rows[0].orders, 250);
    assert.equal(Number(rows[0].cost_coverage_pct), 100, 'every line has a cost');
  });

  await t.test('missing costs lower the coverage ratio instead of faking a margin', async () => {
    await bulkUpsert(pool, SPEC, [line('NOCOST', { line_no: 2, unit_cost: null })]);
    await refreshMatview(pool, 'mart.daily_location_sales');

    const { rows } = await pool.query(
      `SELECT cost_coverage_pct FROM mart.daily_location_sales
        WHERE business_date = '2026-03-14' AND channel = 'dine-in'`,
    );
    assert.ok(Number(rows[0].cost_coverage_pct) < 100, 'the gap is visible to the consumer');
  });

  await t.test('the SCD2 index allows exactly one current version per item', async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO core.dim_item (source_system, source_id, name) VALUES ('pos', 'I1', 'Duplicate Current')`,
      ),
      /dim_item_current_uk/,
    );
  });

  await t.test('an inverted validity window is rejected', async () => {
    await assert.rejects(
      pool.query(
        `INSERT INTO core.dim_item (source_system, source_id, name, valid_from, valid_to)
         VALUES ('pos', 'I2', 'Backwards', '2026-06-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      ),
      /dim_item_window_ck/,
    );
  });

  await t.test('point-in-time lookup resolves the version in effect', async () => {
    await pool.query(
      `UPDATE core.dim_item SET valid_to = '2026-06-01T00:00:00Z' WHERE source_id = 'I1' AND valid_to = 'infinity'`,
    );
    await pool.query(
      `INSERT INTO core.dim_item (source_system, source_id, name, list_price, valid_from)
       VALUES ('pos', 'I1', 'Al Pastor Taco', 4.95, '2026-06-01T00:00:00Z')`,
    );

    const before = await pool.query(`SELECT core.item_key_at('pos', 'I1', '2026-03-14T00:00:00Z') AS k`);
    const after = await pool.query(`SELECT core.item_key_at('pos', 'I1', '2026-07-01T00:00:00Z') AS k`);

    assert.equal(before.rows[0].k, itemKey, 'March reads the old price');
    assert.notEqual(after.rows[0].k, itemKey, 'July reads the new one');
  });

  await t.test('a failed transaction leaves nothing behind', async () => {
    const runId = randomUUID();
    await assert.rejects(withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO raw.ingest_run (run_id, source_system) VALUES ($1, 'pos')`, [runId],
      );
      throw new Error('downstream blew up');
    }));

    const { rows } = await pool.query('SELECT 1 FROM raw.ingest_run WHERE run_id = $1', [runId]);
    assert.equal(rows.length, 0, 'rolled back');
  });
});

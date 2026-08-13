import test from 'node:test';
import assert from 'node:assert/strict';

import { buildUpsert, toColumnArrays, chunk, bulkUpsert } from '../src/upsert.js';
import { FakeDb } from './helpers/fake-db.js';

const SPEC = {
  table: 'core.fct_order_line',
  columns: [
    { name: 'source_system', type: 'text' },
    { name: 'source_order_id', type: 'text' },
    { name: 'line_no', type: 'integer' },
    { name: 'quantity', type: 'numeric(12,3)' },
    { name: 'net_amount', type: 'numeric(12,2)' },
  ],
  conflictTarget: ['source_system', 'source_order_id', 'line_no'],
};

const flat = (s) => s.replace(/\s+/g, ' ').trim();

test('the statement uses unnest, so parameter count is per column not per row', () => {
  const { text } = buildUpsert(SPEC);

  assert.match(text, /unnest\(\$1::text\[\], \$2::text\[\], \$3::integer\[\], \$4::numeric\(12,3\)\[\], \$5::numeric\(12,2\)\[\]\)/);
  assert.equal((text.match(/\$\d+/g) ?? []).length, 5, 'five columns, five parameters, any number of rows');
});

test('non-key columns are updated on conflict', () => {
  const { text } = buildUpsert(SPEC);

  assert.match(flat(text), /ON CONFLICT \("source_system", "source_order_id", "line_no"\) DO UPDATE SET/);
  assert.match(text, /"quantity" = EXCLUDED\."quantity"/);
  assert.match(text, /"net_amount" = EXCLUDED\."net_amount"/);
  assert.doesNotMatch(text, /"line_no" = EXCLUDED/, 'key columns are never overwritten with themselves');
});

test('unchanged rows are skipped so re-runs do not churn the table', () => {
  const { text } = buildUpsert(SPEC);

  assert.match(
    flat(text),
    /WHERE \(t\."quantity", t\."net_amount"\) IS DISTINCT FROM \(EXCLUDED\."quantity", EXCLUDED\."net_amount"\)/,
  );
});

test('the no-op guard can be turned off when a trigger must always fire', () => {
  const { text } = buildUpsert({ ...SPEC, skipUnchanged: false });
  assert.doesNotMatch(text, /IS DISTINCT FROM/);
});

test('extra SET expressions ride along', () => {
  const { text } = buildUpsert({ ...SPEC, onUpdateExpressions: { updated_at: 'now()' } });
  assert.match(text, /"updated_at" = now\(\)/);
});

test('an all-key table degrades to DO NOTHING rather than an invalid SET', () => {
  const { text } = buildUpsert({
    table: 'core.bridge',
    columns: [{ name: 'a', type: 'bigint' }, { name: 'b', type: 'bigint' }],
    conflictTarget: ['a', 'b'],
  });

  assert.match(flat(text), /ON CONFLICT \("a", "b"\) DO NOTHING/);
  assert.doesNotMatch(text, /DO UPDATE/);
});

test('RETURNING is supported for capturing generated keys', () => {
  const { text } = buildUpsert({ ...SPEC, returning: ['order_line_key'] });
  assert.match(text, /RETURNING "order_line_key"/);
});

test('identifiers are validated, not just quoted', () => {
  assert.throws(() => buildUpsert({ ...SPEC, table: 'core.fct"; DROP TABLE users; --' }), /unsafe SQL identifier/);
  assert.throws(
    () => buildUpsert({ ...SPEC, columns: [{ name: 'ok', type: 'text; DROP TABLE users' }], conflictTarget: ['ok'] }),
    /unsafe SQL type|unsupported SQL type/,
  );
});

test('a conflict target outside the column list is rejected at build time', () => {
  assert.throws(() => buildUpsert({ ...SPEC, conflictTarget: ['nope'] }), /not in columns/);
});

test('rows are pivoted into one array per column', () => {
  const rows = [
    { source_system: 'pos', source_order_id: 'A', line_no: 1, quantity: 2, net_amount: '10.00' },
    { source_system: 'pos', source_order_id: 'A', line_no: 2, quantity: 1, net_amount: '4.50' },
  ];

  assert.deepEqual(
    toColumnArrays(rows, ['source_system', 'source_order_id', 'line_no', 'quantity', 'net_amount']),
    [['pos', 'pos'], ['A', 'A'], [1, 2], [2, 1], ['10.00', '4.50']],
  );
});

test('missing keys become NULL, not undefined', () => {
  assert.deepEqual(toColumnArrays([{ a: 1 }, {}], ['a', 'b']), [[1, null], [null, null]]);
});

test('chunk splits evenly and keeps the remainder', () => {
  assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(chunk([], 2), []);
  assert.throws(() => chunk([1], 0), RangeError);
});

test('bulkUpsert issues one statement per chunk and sums the row counts', async () => {
  const db = new FakeDb([{ match: /INSERT INTO/, rowCount: 2 }]);
  const rows = Array.from({ length: 5 }, (_, i) => ({
    source_system: 'pos', source_order_id: `A${i}`, line_no: 1, quantity: 1, net_amount: '1.00',
  }));

  const seen = [];
  const out = await bulkUpsert(db, SPEC, rows, { chunkSize: 2, onChunk: (i) => seen.push(i.size) });

  assert.equal(out.chunks, 3);
  assert.deepEqual(seen, [2, 2, 1]);
  assert.equal(db.log.length, 3);
  assert.equal(db.log[0].params.length, 5, 'five column arrays');
  assert.deepEqual(db.log[0].params[1], ['A0', 'A1'], 'first chunk carries the first two ids');
});

test('an empty batch does not touch the database', async () => {
  const db = new FakeDb();
  const out = await bulkUpsert(db, SPEC, []);

  assert.deepEqual(out, { rowCount: 0, chunks: 0, rows: [] });
  assert.equal(db.log.length, 0);
});

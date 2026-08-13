import test from 'node:test';
import assert from 'node:assert/strict';

import { refreshMatview, refreshAll, inspectMatview } from '../src/matview.js';
import { ident, qualified, typeName } from '../src/identifier.js';
import { FakeDb } from './helpers/fake-db.js';

/** A matview that exists, is populated, and has a unique index. */
const healthy = () => new FakeDb([
  { match: /relkind = 'm'/, rows: [{ oid: 1, relispopulated: true }] },
  { match: /indisunique/, rows: [{ relname: 'daily_uk' }] },
]);

test('a populated view with a unique index refreshes concurrently', async () => {
  const db = healthy();
  const out = await refreshMatview(db, 'mart.daily_location_sales');

  assert.equal(out.concurrent, true);
  assert.ok(db.ran(/REFRESH MATERIALIZED VIEW CONCURRENTLY "mart"\."daily_location_sales"/));
});

test('without a unique index it falls back and says so', async () => {
  const db = new FakeDb([
    { match: /relkind = 'm'/, rows: [{ oid: 1, relispopulated: true }] },
    { match: /indisunique/, rows: [] },
  ]);
  const warnings = [];

  const out = await refreshMatview(db, 'mart.no_index', { log: (m) => warnings.push(m) });

  assert.equal(out.concurrent, false);
  assert.match(warnings.join('\n'), /no unique index.*readers will block/);
  assert.ok(db.ran(/REFRESH MATERIALIZED VIEW "mart"\."no_index"/));
});

test('the first refresh of an unpopulated view cannot be concurrent', async () => {
  const db = new FakeDb([
    { match: /relkind = 'm'/, rows: [{ oid: 1, relispopulated: false }] },
    { match: /indisunique/, rows: [{ relname: 'uk' }] },
  ]);

  const out = await refreshMatview(db, 'mart.brand_new');
  assert.equal(out.concurrent, false, 'Postgres rejects CONCURRENTLY on a never-populated view');
});

test('a missing view is a clear error, not a confusing SQL failure', async () => {
  const db = new FakeDb([{ match: /relkind = 'm'/, rows: [] }]);
  await assert.rejects(refreshMatview(db, 'mart.typo'), /mart\.typo does not exist/);
});

test('inspectMatview defaults an unqualified name to public', async () => {
  const db = healthy();
  await inspectMatview(db, 'thing');
  assert.deepEqual(db.log[0].params, ['public', 'thing']);
});

test('refreshAll stops at the first failure so downstream views are not built on stale data', async () => {
  const db = new FakeDb([
    { match: /relkind = 'm'/, rows: [{ oid: 1, relispopulated: true }] },
    { match: /indisunique/, rows: [{ relname: 'uk' }] },
    { match: /REFRESH .*"b"/, throws: new Error('deadlock detected') },
  ]);

  const out = await refreshAll(db, ['mart.a', 'mart.b', 'mart.c']);

  assert.equal(out.results.length, 1);
  assert.deepEqual(out.failures.map((f) => f.view), ['mart.b']);
  assert.equal(db.find(/REFRESH .*"c"/).length, 0, 'c never ran — it depends on b');
});

test('continueOnError is opt-in, for genuinely independent views', async () => {
  const db = new FakeDb([
    { match: /relkind = 'm'/, rows: [{ oid: 1, relispopulated: true }] },
    { match: /indisunique/, rows: [{ relname: 'uk' }] },
    { match: /REFRESH .*"b"/, throws: new Error('boom') },
  ]);

  const out = await refreshAll(db, ['mart.a', 'mart.b', 'mart.c'], { continueOnError: true });

  assert.equal(out.results.length, 2);
  assert.equal(out.failures.length, 1);
});

test('view names are validated before they reach SQL', async () => {
  const db = healthy();
  await assert.rejects(refreshMatview(db, 'mart.x"; DROP TABLE y; --', { concurrently: false }), /unsafe SQL identifier/);
});

test('identifier quoting rejects anything outside the allow-list', () => {
  assert.equal(ident('order_id'), '"order_id"');
  assert.equal(qualified('core.fct_order_line'), '"core"."fct_order_line"');

  assert.throws(() => ident('drop table"'), TypeError);
  assert.throws(() => ident(''), TypeError);
  assert.throws(() => ident('1_starts_with_digit'), TypeError);
  assert.throws(() => qualified('a.b.c'), /too many name parts/);
});

test('type names allow precision but nothing else', () => {
  assert.equal(typeName('bigint'), 'bigint');
  assert.equal(typeName('numeric(12,2)'), 'numeric(12,2)');
  assert.equal(typeName('VARCHAR(50)'), 'varchar(50)');
  assert.equal(typeName('double precision'), 'double precision');

  assert.throws(() => typeName('int; DROP TABLE users'), TypeError);
  assert.throws(() => typeName('my_custom_type'), /unsupported SQL type/);
});

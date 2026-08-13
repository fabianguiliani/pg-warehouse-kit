import { ident, qualified, typeName } from './identifier.js';

/**
 * Set-based bulk upsert via `unnest`.
 *
 * The naive way to load 50 000 rows is 50 000 INSERTs, or one INSERT with 50 000
 * VALUES tuples. The first is a round-trip per row; the second blows past
 * Postgres' 65 535 parameter ceiling at roughly 6 500 rows of 10 columns and
 * produces a query plan the size of a novel.
 *
 * `unnest` sidesteps both: one parameter per *column*, each carrying an array of
 * every value. The whole batch is one round trip, one plan, and the parameter
 * count stays constant no matter how many rows you send.
 *
 *   INSERT INTO t (a, b) SELECT * FROM unnest($1::int[], $2::text[]) ...
 */

/**
 * @typedef {object} UpsertSpec
 * @property {string} table               schema-qualified target, e.g. `core.fct_order_line`
 * @property {Array<{name: string, type: string}>} columns  in wire order
 * @property {string[]} conflictTarget    columns forming the unique/PK constraint
 * @property {string[]} [updateColumns]   columns to overwrite on conflict; defaults to all non-key columns
 * @property {Record<string,string>} [onUpdateExpressions] extra SET clauses, e.g. `{ updated_at: 'now()' }`
 * @property {boolean} [skipUnchanged]    suppress no-op writes (default true)
 * @property {string[]} [returning]
 */

/**
 * Build the upsert statement. Pure — returns text, runs nothing.
 * @param {UpsertSpec} spec
 * @returns {{text: string, columns: string[]}}
 */
export function buildUpsert(spec) {
  const {
    table,
    columns,
    conflictTarget,
    updateColumns,
    onUpdateExpressions = {},
    skipUnchanged = true,
    returning = [],
  } = spec;

  if (!Array.isArray(columns) || columns.length === 0) throw new TypeError('columns must be a non-empty array');
  if (!Array.isArray(conflictTarget) || conflictTarget.length === 0) throw new TypeError('conflictTarget must be a non-empty array');

  const names = columns.map((c) => c.name);
  for (const key of conflictTarget) {
    if (!names.includes(key)) throw new TypeError(`conflictTarget column "${key}" is not in columns`);
  }

  const target = qualified(table);
  const colList = names.map(ident).join(', ');
  const unnest = columns.map((c, i) => `$${i + 1}::${typeName(c.type)}[]`).join(', ');

  const toUpdate = (updateColumns ?? names.filter((n) => !conflictTarget.includes(n)))
    .filter((n) => !conflictTarget.includes(n));

  // No updatable columns means the row is entirely key — the only sane conflict
  // action is to leave the existing row alone.
  if (toUpdate.length === 0 && Object.keys(onUpdateExpressions).length === 0) {
    return {
      text: [
        `INSERT INTO ${target} (${colList})`,
        `SELECT * FROM unnest(${unnest})`,
        `ON CONFLICT (${conflictTarget.map(ident).join(', ')}) DO NOTHING`,
        returningClause(returning),
      ].filter(Boolean).join('\n'),
      columns: names,
    };
  }

  const sets = [
    ...toUpdate.map((n) => `${ident(n)} = EXCLUDED.${ident(n)}`),
    ...Object.entries(onUpdateExpressions).map(([n, expr]) => `${ident(n)} = ${expr}`),
  ];

  // Suppress no-op updates. Without this, a re-run that changes nothing still
  // writes every row: new tuple versions, WAL, index churn, and a vacuum bill —
  // and `updated_at` stops meaning "when this last actually changed".
  const guard = skipUnchanged && toUpdate.length > 0
    ? `WHERE (${toUpdate.map((n) => `t.${ident(n)}`).join(', ')}) IS DISTINCT FROM (${toUpdate.map((n) => `EXCLUDED.${ident(n)}`).join(', ')})`
    : null;

  return {
    text: [
      `INSERT INTO ${target} AS t (${colList})`,
      `SELECT * FROM unnest(${unnest})`,
      `ON CONFLICT (${conflictTarget.map(ident).join(', ')}) DO UPDATE SET`,
      `  ${sets.join(',\n  ')}`,
      guard,
      returningClause(returning),
    ].filter(Boolean).join('\n'),
    columns: names,
  };
}

function returningClause(returning) {
  return returning.length ? `RETURNING ${returning.map(ident).join(', ')}` : null;
}

/**
 * Pivot row objects into the column-major arrays `unnest` expects.
 *
 * @template T
 * @param {T[]} rows
 * @param {string[]} columns
 * @returns {unknown[][]} one array per column, in column order
 */
export function toColumnArrays(rows, columns) {
  return columns.map((col) => rows.map((row) => row[col] ?? null));
}

/**
 * Split a batch into chunks. `unnest` removes the parameter ceiling, but a single
 * statement still has to fit in memory on both ends — chunking keeps peak memory
 * and lock duration bounded, and turns one catastrophic failure into one
 * retryable chunk.
 *
 * @template T
 * @param {T[]} rows
 * @param {number} [size]
 * @returns {T[][]}
 */
export function chunk(rows, size = 5000) {
  if (size < 1) throw new RangeError('chunk size must be >= 1');
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

/**
 * Execute a bulk upsert against a `pg`-compatible client.
 *
 * @param {{query: (text: string, params?: unknown[]) => Promise<{rowCount: number, rows: object[]}>}} db
 * @param {UpsertSpec} spec
 * @param {object[]} rows
 * @param {{chunkSize?: number, onChunk?: (info: {index: number, size: number, rowCount: number}) => void}} [opts]
 * @returns {Promise<{rowCount: number, chunks: number, rows: object[]}>}
 */
export async function bulkUpsert(db, spec, rows, opts = {}) {
  const { chunkSize = 5000, onChunk } = opts;
  if (rows.length === 0) return { rowCount: 0, chunks: 0, rows: [] };

  const { text, columns } = buildUpsert(spec);
  const batches = chunk(rows, chunkSize);

  let rowCount = 0;
  const returned = [];

  for (const [index, batch] of batches.entries()) {
    const res = await db.query(text, toColumnArrays(batch, columns));
    rowCount += res.rowCount ?? 0;
    if (res.rows?.length) returned.push(...res.rows);
    onChunk?.({ index, size: batch.length, rowCount: res.rowCount ?? 0 });
  }

  return { rowCount, chunks: batches.length, rows: returned };
}

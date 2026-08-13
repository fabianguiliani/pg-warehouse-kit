/**
 * Safe identifier handling.
 *
 * Everything in this library generates SQL, so identifiers are the one place an
 * injection can get in — values are always parameterised, but you cannot
 * parameterise a table name. The rule here is allow-list first, quote second:
 * validate the shape, *then* double-quote. Quoting alone is not enough, because
 * a name containing a quote character can still escape.
 */

const SAFE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

// Types accepted in an `unnest($1::type[])` cast. Anything outside this list is
// rejected rather than interpolated — a cast is not parameterisable either.
const ALLOWED_TYPES = new Set([
  'bool', 'boolean',
  'int2', 'smallint', 'int4', 'int', 'integer', 'int8', 'bigint',
  'float4', 'real', 'float8', 'double precision',
  'numeric', 'decimal', 'money',
  'text', 'varchar', 'char', 'bpchar', 'uuid', 'name',
  'date', 'time', 'timetz', 'timestamp', 'timestamptz', 'interval',
  'json', 'jsonb', 'bytea', 'inet', 'cidr', 'macaddr',
]);

/**
 * Validate and quote a single identifier.
 * @param {string} name
 * @returns {string} e.g. `"order_id"`
 */
export function ident(name) {
  if (typeof name !== 'string' || !SAFE.test(name)) {
    throw new TypeError(`unsafe SQL identifier: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

/**
 * Validate and quote a possibly-schema-qualified name.
 * @param {string} name e.g. `core.fct_order_line`
 * @returns {string} e.g. `"core"."fct_order_line"`
 */
export function qualified(name) {
  if (typeof name !== 'string') throw new TypeError(`unsafe SQL identifier: ${JSON.stringify(name)}`);
  const parts = name.split('.');
  if (parts.length > 2) throw new TypeError(`too many name parts: ${JSON.stringify(name)}`);
  return parts.map(ident).join('.');
}

/**
 * Validate a type name used in an array cast.
 * @param {string} type e.g. `bigint`, `numeric(12,2)`, `timestamptz`
 * @returns {string}
 */
export function typeName(type) {
  if (typeof type !== 'string') throw new TypeError(`unsafe SQL type: ${JSON.stringify(type)}`);

  // Strip an optional precision/scale suffix before checking the base name,
  // then rebuild it from digits only so nothing else can ride along.
  const match = /^([a-z][a-z0-9_ ]*?)\s*(?:\((\d+)(?:\s*,\s*(\d+))?\))?$/i.exec(type.trim());
  if (!match) throw new TypeError(`unsafe SQL type: ${JSON.stringify(type)}`);

  const base = match[1].toLowerCase().replace(/\s+/g, ' ');
  if (!ALLOWED_TYPES.has(base)) throw new TypeError(`unsupported SQL type: ${JSON.stringify(type)}`);

  if (match[2] === undefined) return base;
  return match[3] === undefined ? `${base}(${match[2]})` : `${base}(${match[2]},${match[3]})`;
}

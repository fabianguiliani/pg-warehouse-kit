# pg-warehouse-kit

A layered PostgreSQL analytics warehouse and the tooling to run it: **raw → conformed dimensions → marts**, a checksum-verified migration runner, set-based bulk upserts via `unnest`, safe materialized-view refresh, and least-privilege roles.

```
npm install && npm test    # 53 tests — including the full schema against a real Postgres
```

The integration suite runs on **PGlite** (PostgreSQL 18 compiled to WebAssembly), so a fresh clone exercises the actual DDL, check constraints, generated columns, partial unique indexes, `REFRESH MATERIALIZED VIEW CONCURRENTLY` and advisory locks — with no Docker and no service to start. Point `DATABASE_URL` at a real server to run the identical suite there.

---

## The schema

```
raw     immutable vendor payloads, exactly as received     ← never queried by reports
  ├── pos_orders          jsonb landing + ingestion metadata
  ├── vendor_invoices
  └── ingest_run          one row per job execution

core    conformed dimensions + facts                        ← one definition of everything
  ├── dim_location        surrogate keys, per-site timezone, vendor aliases
  ├── dim_item            slowly changing dimension, Type 2
  ├── dim_date            generated, with same-weekday-last-year
  ├── fct_order_line      grain: one row per order line
  └── item_key_at()       point-in-time SCD2 lookup

mart    the read-only surface reports are allowed to touch
  ├── daily_location_sales   materialized, with a cost-coverage ratio
  ├── item_margin            plain view
  └── ingest_health          pipeline monitoring, in SQL
```

Why three layers rather than loading straight into report tables: when the transform has a bug — and it will — you re-derive from `raw` instead of re-pulling from a vendor whose data has since changed. And when two dashboards disagree about revenue, `core` is the answer to which one is right.

---

## Decisions worth defending

**The grain is stated once and enforced by a constraint.** `fct_order_line` is unique on `(source_system, source_order_id, line_no)`. That single constraint is what makes reloading a day *idempotent* instead of doubling it — which is the entire difference between a pipeline you can safely re-run and one you cannot.

**Bulk loads use `unnest`, not `VALUES`.** Loading 50 000 rows as one INSERT with 50 000 tuples blows past Postgres' 65 535-parameter ceiling at around 6 500 rows of 10 columns, and produces a plan the size of a novel. `unnest` takes **one parameter per column**, each carrying an array of every value: one round trip, one plan, constant parameter count.

```sql
INSERT INTO core.fct_order_line AS t (source_system, source_order_id, line_no, quantity, net_amount)
SELECT * FROM unnest($1::text[], $2::text[], $3::integer[], $4::numeric(12,3)[], $5::numeric(12,2)[])
ON CONFLICT (source_system, source_order_id, line_no) DO UPDATE SET
  quantity = EXCLUDED.quantity,
  net_amount = EXCLUDED.net_amount,
  updated_at = now()
WHERE (t.quantity, t.net_amount) IS DISTINCT FROM (EXCLUDED.quantity, EXCLUDED.net_amount)
```

**That last `WHERE` is the part people leave out.** Without it, a nightly re-run that changes nothing still rewrites every row: new tuple versions, WAL, index churn, a vacuum bill — and `updated_at` stops meaning "when this last actually changed". The integration suite asserts a no-op reload writes exactly zero rows.

**A missing cost is `NULL`, never `0`.** Zero is a lie that quietly reports 100% margin. `daily_location_sales` therefore carries `cost_coverage_pct` alongside the money, so a consumer can tell whether a margin computed over 60% coverage deserves to be believed. A number without its coverage is not a number.

**Items are Type 2, not Type 1.** Overwriting an item's price silently rewrites every historical margin — last year's report re-runs with this year's price and nobody notices until an auditor does. A partial unique index (`WHERE valid_to = 'infinity'`) enforces exactly one open version per item, which the planner can use and a trigger cannot.

**Business dates are local, not UTC.** A 1:15am ticket belongs to the night before. `dim_location` carries a per-site IANA timezone because getting this wrong moves revenue between days and makes every day-over-day comparison subtly, unfixably wrong.

**Migrations checksum what already ran.** Editing a file that has been applied in production is the most common way environments silently diverge: staging has the fix, production has the original, nothing ever says so. This refuses to start. Each migration runs in its own transaction (Postgres has transactional DDL), and the whole run holds a session advisory lock so two deploying instances cannot both run migration 007.

**`REFRESH MATERIALIZED VIEW` without `CONCURRENTLY` is an outage.** It takes an ACCESS EXCLUSIVE lock, so on a view that takes 40 seconds to rebuild every dashboard blocks for 40 seconds — nightly, at exactly the hour the morning reports run. `CONCURRENTLY` needs a unique index and a populated view; `refreshMatview` checks both preconditions and tells you which one is missing instead of surfacing Postgres' unhelpful error.

**Nobody connects as the owner.** Three roles: `warehouse_reader` (SELECT on `mart` only), `warehouse_writer` (loads `raw` + `core`, no DELETE, no DDL), `warehouse_owner` (migrations, used by the deploy pipeline and never by a person). `ALTER DEFAULT PRIVILEGES` is the part that gets forgotten — without it every new mart starts life invisible to the reader role, and someone "fixes" that by handing out superuser.

---

## Usage

```js
import { migrate, bulkUpsert, refreshMatview, createPool, withJobLock } from 'pg-warehouse-kit';

const pool = await createPool();                  // $DATABASE_URL
await migrate(pool, './sql');                     // idempotent, locked, checksum-verified

await bulkUpsert(pool, {
  table: 'core.fct_order_line',
  columns: [
    { name: 'source_system',   type: 'text' },
    { name: 'source_order_id', type: 'text' },
    { name: 'line_no',         type: 'integer' },
    { name: 'quantity',        type: 'numeric(12,3)' },
    { name: 'net_amount',      type: 'numeric(12,2)' },
  ],
  conflictTarget: ['source_system', 'source_order_id', 'line_no'],
  onUpdateExpressions: { updated_at: 'now()' },
}, rows, { chunkSize: 5000 });

// A scheduled refresh that will not stack up on itself.
await withJobLock(pool, 900_001, () => refreshMatview(pool, 'mart.daily_location_sales'));
```

```bash
npm run migrate:status    # what is applied, what is pending, what has drifted
npm run migrate:plan      # dry run
npm run migrate           # apply
```

---

## API

| Export | Purpose |
|---|---|
| `migrate`, `loadMigrations`, `planMigrations` | Forward-only migrations: advisory-locked, checksum-verified, one transaction each |
| `buildUpsert`, `bulkUpsert`, `toColumnArrays`, `chunk` | Set-based upserts via `unnest`, with the no-op guard |
| `refreshMatview`, `refreshAll`, `inspectMatview` | Concurrent refresh when legal, a clear explanation when not |
| `createPool`, `withTransaction`, `withJobLock` | Pool with a statement timeout, real transactions on a pinned client, non-queuing job locks |
| `ident`, `qualified`, `typeName` | Allow-list identifier validation — everything here generates SQL |

Identifiers are validated before they are quoted. Quoting alone is not enough: a name containing a quote character can still escape, so `ident()` allow-lists the shape first and rejects anything else. Type names in `unnest` casts get the same treatment, since a cast is not parameterisable either.

---

## Layout

```
sql/
  001_raw_landing.sql        immutable landing + ingestion ledger
  002_core_dimensions.sql    dim_location, dim_item (SCD2), dim_date
  003_core_facts.sql         fct_order_line + point-in-time lookup
  004_marts.sql              materialized + plain views, pipeline health
  005_roles_and_grants.sql   three roles, default privileges, PUBLIC revoked
src/                         migration runner, upsert builder, matview, pool
scripts/migrate.js           CLI: apply / --dry-run / --status
test/                        53 tests; integration runs on PGlite by default
```

Requires Node 20+. `pg` is an optional peer dependency — the SQL builders, migration planner and identifier validation are pure and dependency-free. MIT licensed.

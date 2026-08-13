-- ============================================================================
-- Layer 2 — CORE (facts)
--
-- Grain, stated once and enforced by a constraint: **one row per order line**.
-- Every aggregation question the marts ask is answerable at this grain, and the
-- unique key is what makes reloading a day idempotent instead of doubling it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS core.fct_order_line (
  order_line_key  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,

  -- Natural key from the source. This is the ON CONFLICT target: a re-run of
  -- yesterday updates rows in place instead of inserting a second copy.
  source_system   text        NOT NULL,
  source_order_id text        NOT NULL,
  line_no         integer     NOT NULL,

  location_key    bigint      NOT NULL REFERENCES core.dim_location (location_key),
  item_key        bigint      NOT NULL REFERENCES core.dim_item (item_key),

  -- Business date in the location's own timezone, not UTC. A 1:15am ticket
  -- belongs to the night before; getting this wrong moves revenue between days
  -- and makes every day-over-day comparison subtly wrong.
  business_date   date        NOT NULL REFERENCES core.dim_date (date_key),
  ordered_at      timestamptz NOT NULL,

  channel         text        NOT NULL DEFAULT 'unknown',
  quantity        numeric(12,3) NOT NULL,
  gross_amount    numeric(12,2) NOT NULL,
  discount_amount numeric(12,2) NOT NULL DEFAULT 0,
  net_amount      numeric(12,2) NOT NULL,

  -- Nullable on purpose. A missing cost is an honest gap in the crosswalk; a
  -- zero is a lie that quietly reports 100% margin.
  unit_cost       numeric(12,4),

  ingested_at     timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT fct_order_line_grain_uk UNIQUE (source_system, source_order_id, line_no),
  CONSTRAINT fct_order_line_quantity_ck CHECK (quantity <> 0),
  CONSTRAINT fct_order_line_net_ck CHECK (net_amount = gross_amount - discount_amount)
);

COMMENT ON TABLE core.fct_order_line IS
  'Grain: one row per order line. Idempotent on (source_system, source_order_id, line_no).';

-- Marts filter by date first, almost always scoped to a location.
CREATE INDEX IF NOT EXISTS fct_order_line_date_location_idx
  ON core.fct_order_line (business_date, location_key);

CREATE INDEX IF NOT EXISTS fct_order_line_item_idx
  ON core.fct_order_line (item_key, business_date);

-- Cost-coverage monitoring reads exactly this set, so index only that set.
CREATE INDEX IF NOT EXISTS fct_order_line_missing_cost_idx
  ON core.fct_order_line (business_date) WHERE unit_cost IS NULL;

-- ---------------------------------------------------------------------------
-- Point-in-time item lookup.
--
-- The SCD2 join every fact load needs, written once. Inlining this into each
-- loader is how one of them ends up using the current row for historical data.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.item_key_at(
  p_source_system text,
  p_source_id     text,
  p_at            timestamptz
) RETURNS bigint
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT item_key
    FROM core.dim_item
   WHERE source_system = p_source_system
     AND source_id     = p_source_id
     AND p_at >= valid_from
     AND p_at <  valid_to
   LIMIT 1
$$;

COMMENT ON FUNCTION core.item_key_at IS
  'Resolve the item version that was in effect at a given instant. Use in fact loads, never dim_item.is_current.';

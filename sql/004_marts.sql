-- ============================================================================
-- Layer 3 — MARTS
--
-- What reports and dashboards are allowed to read. Nothing outside this schema
-- is public API: core can be reshaped freely as long as the marts still answer
-- the same questions.
--
-- The rule for view vs materialized view: plain view unless the query is too
-- slow for interactive use *and* the data has a natural refresh cadence. A
-- materialized view is a cache, and every cache is a staleness bug waiting to
-- be written.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS mart;

COMMENT ON SCHEMA mart IS
  'Read-only surface for reports and dashboards. The only schema BI tools should see.';

-- ---------------------------------------------------------------------------
-- Daily sales per location and channel. Materialized: it scans a lot and is
-- read by every morning report within the same few minutes.
-- ---------------------------------------------------------------------------
DROP MATERIALIZED VIEW IF EXISTS mart.daily_location_sales CASCADE;
CREATE MATERIALIZED VIEW mart.daily_location_sales AS
SELECT f.business_date,
       f.location_key,
       l.name                                            AS location_name,
       f.channel,
       count(DISTINCT f.source_order_id)                 AS orders,
       sum(f.quantity)                                   AS units,
       sum(f.gross_amount)                               AS gross_revenue,
       sum(f.discount_amount)                            AS discounts,
       sum(f.net_amount)                                 AS net_revenue,

       -- Cost is summed only where it exists, and the coverage ratio travels
       -- with the number. A margin computed over 60% coverage is not a margin,
       -- and the consumer deserves to be able to tell.
       sum(f.unit_cost * f.quantity)                     AS known_cost,
       sum(f.net_amount) FILTER (WHERE f.unit_cost IS NOT NULL) AS costed_revenue,
       round(
         coalesce(sum(f.net_amount) FILTER (WHERE f.unit_cost IS NOT NULL), 0)
         / nullif(sum(f.net_amount), 0) * 100, 2)        AS cost_coverage_pct
  FROM core.fct_order_line f
  JOIN core.dim_location   l USING (location_key)
 GROUP BY f.business_date, f.location_key, l.name, f.channel;

-- REFRESH ... CONCURRENTLY is only legal with a unique index. Without this the
-- nightly refresh takes an ACCESS EXCLUSIVE lock and every dashboard blocks.
CREATE UNIQUE INDEX daily_location_sales_uk
  ON mart.daily_location_sales (business_date, location_key, channel);

CREATE INDEX daily_location_sales_date_idx
  ON mart.daily_location_sales (business_date DESC);

COMMENT ON MATERIALIZED VIEW mart.daily_location_sales IS
  'Daily sales by location and channel. Refreshed nightly; see cost_coverage_pct before trusting margin.';

-- ---------------------------------------------------------------------------
-- Item margin, current-version items only. A plain view: it is small, and
-- correctness-on-read beats a cache here.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW mart.item_margin AS
SELECT i.item_key,
       i.name                        AS item_name,
       i.category,
       i.is_alcohol,
       sum(f.quantity)               AS units_sold,
       sum(f.net_amount)             AS net_revenue,
       sum(f.unit_cost * f.quantity) AS total_cost,
       round(
         (sum(f.net_amount) - sum(f.unit_cost * f.quantity))
         / nullif(sum(f.net_amount), 0) * 100, 2)  AS margin_pct,
       count(*) FILTER (WHERE f.unit_cost IS NULL) AS lines_without_cost
  FROM core.fct_order_line f
  JOIN core.dim_item i USING (item_key)
 GROUP BY i.item_key, i.name, i.category, i.is_alcohol;

-- ---------------------------------------------------------------------------
-- Pipeline health. Monitoring belongs in the warehouse, not only in the
-- orchestrator: "the job reported success" and "the data is actually there"
-- are different claims, and only the second one matters.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW mart.ingest_health AS
SELECT source_system,
       max(finished_at) FILTER (WHERE status = 'succeeded') AS last_success_at,
       now() - max(finished_at) FILTER (WHERE status = 'succeeded') AS since_last_success,
       count(*) FILTER (WHERE status = 'failed'  AND started_at > now() - interval '24 hours') AS failures_24h,
       count(*) FILTER (WHERE status = 'running' AND started_at < now() - interval '2 hours')  AS stuck_runs,
       sum(rows_written) FILTER (WHERE started_at > now() - interval '24 hours') AS rows_written_24h
  FROM raw.ingest_run
 GROUP BY source_system;

COMMENT ON VIEW mart.ingest_health IS
  'One row per source system. Alert on since_last_success, failures_24h and stuck_runs.';

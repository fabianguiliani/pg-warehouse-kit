-- ============================================================================
-- Layer 1 — RAW
--
-- Landing zone. Vendor payloads arrive here exactly as received and are never
-- edited. Two reasons this layer is not optional:
--
--   * Reprocessing. When the transform has a bug (it will), you re-derive from
--     raw instead of re-pulling from a vendor whose data has since changed.
--   * Auditability. "The number was wrong" is answerable — you still have the
--     bytes the vendor sent, and when they sent them.
--
-- Payloads stay jsonb rather than being shredded into columns on arrival:
-- vendors add and rename fields without warning, and a landing table that
-- rejects unknown keys turns a schema drift into an ingestion outage.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS raw;

COMMENT ON SCHEMA raw IS
  'Immutable vendor payloads as received. Append-only. Never queried by reports.';

-- ---------------------------------------------------------------------------
-- Orders as delivered by the POS.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS raw.pos_orders (
  -- Vendor's own id. Natural key, so a replayed page cannot duplicate a row.
  source_order_id  text        NOT NULL,
  source_system    text        NOT NULL DEFAULT 'pos',

  payload          jsonb       NOT NULL,

  -- When the vendor says it changed, versus when we saw it. The gap between
  -- these two is the honest measure of pipeline lag.
  source_updated_at timestamptz,
  ingested_at      timestamptz NOT NULL DEFAULT now(),

  -- Which run wrote this, for tracing a bad batch back to a job execution.
  ingest_run_id    uuid,

  CONSTRAINT pos_orders_pk PRIMARY KEY (source_system, source_order_id)
);

COMMENT ON COLUMN raw.pos_orders.source_updated_at IS
  'Vendor-reported mutation time. Drives incremental sync cursors.';

-- Incremental readers scan by mutation time; without this they seq-scan the
-- whole landing table on every run.
CREATE INDEX IF NOT EXISTS pos_orders_source_updated_at_idx
  ON raw.pos_orders (source_updated_at DESC NULLS LAST);

CREATE INDEX IF NOT EXISTS pos_orders_ingest_run_idx
  ON raw.pos_orders (ingest_run_id) WHERE ingest_run_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Purchase invoices from the cost/procurement system.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS raw.vendor_invoices (
  source_invoice_id text        NOT NULL,
  source_system     text        NOT NULL DEFAULT 'procurement',
  payload           jsonb       NOT NULL,
  source_updated_at timestamptz,
  ingested_at       timestamptz NOT NULL DEFAULT now(),
  ingest_run_id     uuid,

  CONSTRAINT vendor_invoices_pk PRIMARY KEY (source_system, source_invoice_id)
);

CREATE INDEX IF NOT EXISTS vendor_invoices_source_updated_at_idx
  ON raw.vendor_invoices (source_updated_at DESC NULLS LAST);

-- ---------------------------------------------------------------------------
-- Ingestion ledger: one row per job execution.
--
-- This is what makes "did last night's sync actually run, and did it get
-- everything?" a query instead of an archaeology expedition through logs.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS raw.ingest_run (
  run_id        uuid        PRIMARY KEY,
  source_system text        NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  cursor_from   timestamptz,
  cursor_to     timestamptz,
  rows_read     integer     NOT NULL DEFAULT 0,
  rows_written  integer     NOT NULL DEFAULT 0,
  status        text        NOT NULL DEFAULT 'running',
  error         text,

  CONSTRAINT ingest_run_status_ck CHECK (status IN ('running', 'succeeded', 'failed'))
);

COMMENT ON TABLE raw.ingest_run IS
  'One row per ingestion execution. A gap in cursor coverage here is data loss.';

CREATE INDEX IF NOT EXISTS ingest_run_recent_idx
  ON raw.ingest_run (source_system, started_at DESC);

-- ============================================================================
-- Layer 2 — CORE (conformed dimensions)
--
-- One definition of "location", "item" and "date" that every mart shares. The
-- alternative — each report re-deriving its own — is how two dashboards end up
-- disagreeing about revenue and nobody can say which is right.
--
-- Surrogate keys throughout: vendors reuse and recycle their own ids, and a
-- warehouse whose join keys can change underneath it silently rewrites history.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS core;

COMMENT ON SCHEMA core IS
  'Conformed dimensions and facts. The single source of truth marts build on.';

-- ---------------------------------------------------------------------------
-- Locations.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS core.dim_location (
  location_key    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system   text        NOT NULL,
  source_id       text        NOT NULL,

  name            text        NOT NULL,
  region          text,
  timezone        text        NOT NULL DEFAULT 'America/New_York',
  opened_on       date,
  closed_on       date,

  -- Vendors spell the same site five ways across five systems. Keeping the
  -- aliases with the dimension means the mapping is data, not a CASE statement
  -- copy-pasted into nine reports.
  aliases         text[]      NOT NULL DEFAULT '{}',

  is_active       boolean     NOT NULL GENERATED ALWAYS AS (closed_on IS NULL) STORED,
  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT dim_location_source_uk UNIQUE (source_system, source_id)
);

COMMENT ON COLUMN core.dim_location.timezone IS
  'Per-site IANA zone. Business dates are local, not UTC — a 1am order belongs to the previous service day.';

-- ---------------------------------------------------------------------------
-- Items, tracked as a slowly changing dimension (Type 2).
--
-- Price and category change over time. Overwriting them (Type 1) silently
-- rewrites every historical margin: last year's report re-runs with this year's
-- price and nobody notices until an auditor does.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS core.dim_item (
  item_key        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source_system   text        NOT NULL,
  source_id       text        NOT NULL,

  name            text        NOT NULL,
  category        text,
  is_alcohol      boolean     NOT NULL DEFAULT false,
  list_price      numeric(12,4),

  -- SCD2 validity window, half-open [valid_from, valid_to).
  valid_from      timestamptz NOT NULL DEFAULT now(),
  valid_to        timestamptz NOT NULL DEFAULT 'infinity',
  is_current      boolean     NOT NULL GENERATED ALWAYS AS (valid_to = 'infinity') STORED,

  updated_at      timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT dim_item_window_ck CHECK (valid_to > valid_from)
);

-- Exactly one open version per source item. A partial unique index expresses
-- that far better than a trigger, and the planner can use it.
CREATE UNIQUE INDEX IF NOT EXISTS dim_item_current_uk
  ON core.dim_item (source_system, source_id) WHERE valid_to = 'infinity';

-- Point-in-time lookups ("what was this item on 2026-03-14?") need the window.
CREATE INDEX IF NOT EXISTS dim_item_window_idx
  ON core.dim_item (source_system, source_id, valid_from DESC);

-- ---------------------------------------------------------------------------
-- Date dimension.
--
-- Generated, not queried from a calendar function at runtime: joining to a
-- physical table lets the planner use statistics, and gives one place to hang
-- fiscal periods and holiday flags that reports would otherwise each invent.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS core.dim_date (
  date_key        date    PRIMARY KEY,
  day_of_week     smallint NOT NULL,
  day_name        text     NOT NULL,
  is_weekend      boolean  NOT NULL,
  week_start      date     NOT NULL,
  month_start     date     NOT NULL,
  year            smallint NOT NULL,
  -- Same weekday one year back, for like-for-like comparison. Comparing to the
  -- literal same calendar date compares a Tuesday to a Sunday.
  same_day_last_year date  NOT NULL
);

INSERT INTO core.dim_date (date_key, day_of_week, day_name, is_weekend, week_start, month_start, year, same_day_last_year)
SELECT d::date,
       EXTRACT(isodow FROM d)::smallint,
       trim(to_char(d, 'Day')),
       EXTRACT(isodow FROM d) >= 6,
       date_trunc('week',  d)::date,
       date_trunc('month', d)::date,
       EXTRACT(year FROM d)::smallint,
       (d - interval '364 days')::date
  FROM generate_series('2022-01-01'::date, '2032-12-31'::date, interval '1 day') AS d
ON CONFLICT (date_key) DO NOTHING;

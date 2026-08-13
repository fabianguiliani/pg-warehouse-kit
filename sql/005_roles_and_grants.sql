-- ============================================================================
-- Roles and grants.
--
-- Three roles, least privilege, and no human or service ever connects as the
-- owner. The failure this prevents is mundane and extremely common: a BI tool
-- or a notebook connected with write access, one afternoon, drops a table.
--
-- DEFAULT PRIVILEGES is the part people forget. Granting SELECT on today's
-- tables says nothing about tomorrow's — without the default, every new mart
-- silently starts life invisible to the reader role, and someone "fixes" it by
-- handing out superuser.
-- ============================================================================

-- Roles are cluster-wide, so create them only if absent. NOLOGIN group roles
-- hold the privileges; actual login users are granted membership, which means
-- rotating a credential never means re-granting a permission tree.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'warehouse_reader') THEN
    CREATE ROLE warehouse_reader NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'warehouse_writer') THEN
    CREATE ROLE warehouse_writer NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'warehouse_owner') THEN
    CREATE ROLE warehouse_owner NOLOGIN;
  END IF;
END
$$;

COMMENT ON ROLE warehouse_reader IS 'BI tools, dashboards, ad-hoc analysis. SELECT on mart only.';
COMMENT ON ROLE warehouse_writer IS 'Ingestion jobs. Write raw + core, read mart. No DDL.';
COMMENT ON ROLE warehouse_owner  IS 'Migrations and DDL. Used by the deploy pipeline, never by a person.';

-- ---------------------------------------------------------------------------
-- Reader: marts only.
--
-- Not core, and definitely not raw. If a consumer needs something core has,
-- that is a request for a new mart — which is a conversation about grain and
-- definitions, exactly the conversation that keeps two dashboards agreeing.
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA mart TO warehouse_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA mart TO warehouse_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA mart GRANT SELECT ON TABLES TO warehouse_reader;

-- ---------------------------------------------------------------------------
-- Writer: loads data, cannot reshape it.
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA raw, core, mart TO warehouse_writer;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA raw, core TO warehouse_writer;
ALTER DEFAULT PRIVILEGES IN SCHEMA raw  GRANT SELECT, INSERT, UPDATE ON TABLES TO warehouse_writer;
ALTER DEFAULT PRIVILEGES IN SCHEMA core GRANT SELECT, INSERT, UPDATE ON TABLES TO warehouse_writer;

-- Identity columns need their sequences.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA core TO warehouse_writer;
ALTER DEFAULT PRIVILEGES IN SCHEMA core GRANT USAGE ON SEQUENCES TO warehouse_writer;

-- Deliberately no DELETE and no TRUNCATE. A loader that can wipe a fact table
-- is one bad WHERE clause away from an outage; corrections go through an
-- explicit, reviewed migration instead.
GRANT SELECT ON ALL TABLES IN SCHEMA mart TO warehouse_writer;
ALTER DEFAULT PRIVILEGES IN SCHEMA mart GRANT SELECT ON TABLES TO warehouse_writer;

-- Refreshing a materialized view requires ownership, so the refresher runs as
-- owner. Keeping that a separate step from the loader means a broken mart
-- cannot be caused by an ingestion credential.

-- ---------------------------------------------------------------------------
-- Owner: DDL.
-- ---------------------------------------------------------------------------
GRANT ALL ON SCHEMA raw, core, mart TO warehouse_owner;
GRANT ALL ON ALL TABLES IN SCHEMA raw, core, mart TO warehouse_owner;

-- ---------------------------------------------------------------------------
-- Revoke the default-public grant. Postgres gives PUBLIC rights on the public
-- schema out of the box; on a shared cluster that is a data leak with a
-- friendly name.
-- ---------------------------------------------------------------------------
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO warehouse_owner, warehouse_writer, warehouse_reader;

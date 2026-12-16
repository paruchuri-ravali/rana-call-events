-- Phase 7: database-enforced tenant isolation (row-level security).
--
-- Model
--   * `rana_app` is a NOLOGIN, non-superuser, non-BYPASSRLS role. Tenant-scoped
--     request paths run statements as this role (SET LOCAL ROLE) with
--     `app.workspace_id` set for the transaction, so PostgreSQL itself filters
--     and rejects cross-tenant rows even if application code forgets a WHERE.
--   * Unscoped paths (pre-auth API-key lookup, signed provider ingestion, the
--     background worker, schedulers) keep running as the connection role, which
--     owns the tables and is not subject to these policies. Those paths resolve
--     the workspace from a verified credential, never from request input.
--   * Fail closed: when `app.workspace_id` is unset or empty the policies
--     match no rows and every write is rejected.
--
-- Deployment note: the connection role must be a member of `rana_app`
-- (GRANT rana_app TO <login role>). Creating the role needs CREATEROLE; if it
-- already exists (e.g. provisioned by infra) creation is skipped.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rana_app') THEN
    CREATE ROLE rana_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END
$$;
--> statement-breakpoint
-- Make sure the role that runs migrations (and therefore the app) may assume it.
GRANT rana_app TO CURRENT_USER;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO rana_app;
--> statement-breakpoint

-- Helper: the active workspace for this transaction, NULL when unset.
CREATE OR REPLACE FUNCTION current_workspace_id() RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT NULLIF(current_setting('app.workspace_id', true), '')::uuid $$;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION current_workspace_id() TO rana_app;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION set_updated_at() TO rana_app;
--> statement-breakpoint

-- Least-privilege table grants (no DELETE anywhere; ledger tables are append-only
-- or updated only through the service paths that already exist).
GRANT SELECT ON workspaces, api_keys TO rana_app;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON
  provider_accounts, provider_events, calls, webhook_endpoints,
  webhook_deliveries, usage_records TO rana_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON usage_corrections TO rana_app;
--> statement-breakpoint

ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON workspaces TO rana_app
  USING (id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON api_keys TO rana_app
  USING (workspace_id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE provider_accounts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON provider_accounts TO rana_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE provider_events ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON provider_events TO rana_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE calls ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON calls TO rana_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE webhook_endpoints ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON webhook_endpoints TO rana_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON webhook_deliveries TO rana_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE usage_records ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON usage_records TO rana_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());
--> statement-breakpoint

ALTER TABLE usage_corrections ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON usage_corrections TO rana_app
  USING (workspace_id = current_workspace_id())
  WITH CHECK (workspace_id = current_workspace_id());

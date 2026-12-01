-- 113_google_scope_grants.sql
--
-- Permissions by feature (2026-12-01). Helios asks Google, one scope at a time,
-- whether its service account was granted each scope in domain-wide delegation
-- (a token exchange per scope, no data read). The answer is kept here so
-- Settings can show which features are on, and the exact scope to add for the
-- ones that are not.
--
--   granted  true: Google issued a token for the scope; false: Google refused it
--            (unauthorized_client); NULL: the check could not tell (network or
--            other error, kept in `error`).
--
-- Additive only: one new table, nothing altered or dropped. Idempotent.

CREATE TABLE IF NOT EXISTS google_scope_grants (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    scope VARCHAR(255) NOT NULL,
    granted BOOLEAN,
    error TEXT,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (organization_id, scope)
);

COMMENT ON TABLE google_scope_grants IS
  'Which Google scopes the service account was granted, as last checked by a per-scope token exchange.';

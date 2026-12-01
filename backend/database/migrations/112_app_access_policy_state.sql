-- 112_app_access_policy_state.sql
--
-- Third-party app register, second part (D-076, D-079). Helios reads the
-- workspace's setting for unconfigured third-party apps from Google's Cloud
-- Identity Policy API (read-only, optional scope) and keeps the last answer:
--
--   app_access_policy_state  the policies Google returned on the last successful
--                            read, when Helios last tried and last succeeded,
--                            and why the last attempt failed (for example the
--                            optional scope is not authorised), so the register
--                            can say what to fix instead of guessing.
--
-- Additive only: one new table, nothing altered or dropped. Idempotent.

CREATE TABLE IF NOT EXISTS app_access_policy_state (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    last_attempt_at TIMESTAMPTZ,
    last_success_at TIMESTAMPTZ,
    last_error TEXT,
    last_error_kind VARCHAR(32),
    policies JSONB,
    truncated BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE app_access_policy_state IS
  'Google''s setting for unconfigured third-party apps (Policy API), as last read, and the state of that read.';

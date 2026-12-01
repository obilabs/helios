-- 114_google_api_status.sql
--
-- Google APIs by feature (2026-12-01). A scope granted in domain-wide
-- delegation does nothing while its Google API is turned off in the service
-- account's Cloud project: the call fails with SERVICE_DISABLED. Helios makes
-- one small read per API during the permission check and keeps the answer
-- here, so Settings can show which features are off because an API is off,
-- with one link that turns them on.
--
--   enabled  true: the API answered; false: Google said it is turned off
--            (SERVICE_DISABLED / accessNotConfigured); NULL: could not tell
--            (permission not granted, network or other error, kept in `error`).
--
-- Additive only: one new table, nothing altered or dropped. Idempotent.

CREATE TABLE IF NOT EXISTS google_api_status (
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    api VARCHAR(255) NOT NULL,
    enabled BOOLEAN,
    error TEXT,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (organization_id, api)
);

COMMENT ON TABLE google_api_status IS
  'Whether each Google API Helios calls is turned on in the service account''s Cloud project, as last checked.';

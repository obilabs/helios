-- 111_app_access_events.sql
--
-- Third-party app register, first part (D-076, D-079). Helios keeps a copy of
-- the Google report events that record app access:
--
--   app_access_events      access requests and refused sign-ins (token report),
--                          an admin's access decision on an app and changes to
--                          the setting for unconfigured apps (admin report).
--                          A mirror of Google's records, not Helios's own audit
--                          log; Helios's own actions stay in security_audit_logs.
--   app_access_pull_state  when the last pull ran and what it covered, so the
--                          register never presents "nothing seen" when Helios
--                          has not looked.
--
-- Additive only: two new tables, nothing altered or dropped. Idempotent.

CREATE TABLE IF NOT EXISTS app_access_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    source VARCHAR(20) NOT NULL,
    event_name VARCHAR(100) NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    actor_email VARCHAR(255),
    actor_profile_id VARCHAR(64),
    actor_caller_type VARCHAR(32),
    client_id VARCHAR(255),
    app_name VARCHAR(255),
    org_unit VARCHAR(255),
    old_value VARCHAR(255),
    new_value VARCHAR(255),
    scopes TEXT[],
    scope_risk JSONB,
    google_event_key VARCHAR(255) NOT NULL,
    raw JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT app_access_events_org_key_unique UNIQUE (organization_id, google_event_key)
);

CREATE INDEX IF NOT EXISTS idx_app_access_events_org_name_time
    ON app_access_events (organization_id, event_name, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_access_events_org_client_time
    ON app_access_events (organization_id, client_id, occurred_at DESC);

COMMENT ON TABLE app_access_events IS
  'Copy of Google report events about third-party app access (requests, refused sign-ins, admin decisions, the unconfigured-apps setting).';

CREATE TABLE IF NOT EXISTS app_access_pull_state (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    last_attempt_at TIMESTAMPTZ,
    last_success_at TIMESTAMPTZ,
    last_error TEXT,
    covered_from TIMESTAMPTZ,
    truncated BOOLEAN NOT NULL DEFAULT false,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE app_access_pull_state IS
  'When Helios last read Google''s app access events and how far back the stored copy reaches.';

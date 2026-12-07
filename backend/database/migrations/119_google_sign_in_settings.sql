-- 119_google_sign_in_settings.sql
--
-- D-084: Sign in with Google is set up from Settings instead of the .env file.
-- The admin uploads the JSON file Google offers for download when the OAuth
-- client is created; Helios keeps the client id and the secret, the secret
-- encrypted as one envelope (the same AES-256-GCM helper as email_settings,
-- under EMAIL_ENCRYPTION_KEY). One row per organization. A row here takes
-- precedence over GOOGLE_SIGNIN_CLIENT_ID / _SECRET in the environment.
--
-- Additive only. Idempotent.

CREATE TABLE IF NOT EXISTS google_sign_in_settings (
    organization_id UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    secret_envelope TEXT NOT NULL,
    project_id TEXT,
    updated_by UUID,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE google_sign_in_settings IS
  'Sign in with Google OAuth client for the organization (D-084). The secret is encrypted in secret_envelope and never returned by the API.';

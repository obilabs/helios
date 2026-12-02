-- 115_email_settings.sql
--
-- Outgoing email settings and a send log, the same shape Aegis and Web use
-- with the shared @obilabs/email package.
--
--   email_settings  one row per organization: the provider (gmail-relay,
--                   gmail-smtp, resend, ses, sendgrid, smtp), the provider's
--                   settings encrypted as one envelope (v1.<nonce>.<ct>.<tag>,
--                   AES-256-GCM under EMAIL_ENCRYPTION_KEY), the sender, and
--                   the outcome of the last send and the last test send.
--                   config_envelope NULL means "not configured".
--   email_attempts  one row per send attempt, success or failure. It holds the
--                   recipient, subject and outcome; never the message body or
--                   any credential. Rows older than 90 days are removed by the
--                   backend when it records a new attempt.
--
-- Existing SMTP_* environment values: SQL cannot read the environment, so the
-- one-time import runs in the backend at startup, after migrations
-- (services/email-delivery.service.ts, importLegacySmtpEnv). It writes a row
-- only when SMTP_HOST is set and no email_settings row exists yet, so it runs
-- once and never overwrites what an admin saved.
--
-- The old smtp_settings table is left in place (no drops inside a major).
-- Nothing reads or writes it any more.
--
-- Additive only: two new tables and their indexes. Idempotent.

CREATE TABLE IF NOT EXISTS email_settings (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
    provider VARCHAR(20) NOT NULL DEFAULT 'gmail-relay',
    config_envelope TEXT,
    from_address VARCHAR(255) NOT NULL,
    from_name VARCHAR(255),
    reply_to VARCHAR(255),
    last_test_at TIMESTAMPTZ,
    last_test_status VARCHAR(20),
    last_test_error_message TEXT,
    last_send_at TIMESTAMPTZ,
    last_send_status VARCHAR(20),
    last_send_error_message TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    CONSTRAINT email_settings_provider_chk
      CHECK (provider IN ('gmail-relay','gmail-smtp','resend','ses','sendgrid','smtp')),
    CONSTRAINT email_settings_test_status_chk
      CHECK (last_test_status IS NULL OR last_test_status IN ('success','failed')),
    CONSTRAINT email_settings_send_status_chk
      CHECK (last_send_status IS NULL OR last_send_status IN ('success','failed'))
);

COMMENT ON TABLE email_settings IS
  'Outgoing email provider for the organization. Provider settings are encrypted in config_envelope; NULL means email is not configured.';

CREATE TABLE IF NOT EXISTS email_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    provider VARCHAR(20) NOT NULL,
    -- 'test' for the Settings test send, otherwise the kind of message
    -- (password_setup, lifecycle_notification, ...). Free text, for the list.
    purpose VARCHAR(50),
    to_address VARCHAR(320) NOT NULL,
    subject TEXT,
    status VARCHAR(20) NOT NULL,
    error_code VARCHAR(50),
    error_message TEXT,
    provider_message_id TEXT,
    queue_job_id TEXT,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT email_attempts_status_chk CHECK (status IN ('success','failed'))
);

COMMENT ON TABLE email_attempts IS
  'One row per outgoing email attempt (recipient, subject, outcome). No message bodies or credentials. Kept 90 days.';

CREATE INDEX IF NOT EXISTS idx_email_attempts_org_attempted_at
  ON email_attempts(organization_id, attempted_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_attempts_attempted_at
  ON email_attempts(attempted_at);

-- 127_email_queue.sql
--
-- Outgoing email queue: the admin's controls.
--
-- Until now every email got one attempt and a failure was only recorded
-- (email_attempts). Now each email is a job in an outgoing queue and is
-- retried with backoff until it is sent or reaches its attempt cap
-- (services/email-queue.service.ts, Settings > Email).
--
-- The queue itself is pg-boss, the Postgres job queue Aegis also uses. pg-boss
-- creates and versions its own tables, in the "pgboss" schema, when the
-- backend starts; they are not created here. A job holds what the email is
-- for (purpose, recipient, the person it is about, template inputs), never
-- the message, a link, a token or a password: the message is built when it is
-- sent, and a setup link's token is minted at that moment (only its SHA-256
-- is stored, migration 126).
--
-- This file adds the two settings the admin controls, on email_settings:
--   queue_paused           true holds every waiting email; nothing is sent
--   queue_rate_per_minute  most emails sent per minute (default 30)
--
-- Additive only: new columns with defaults and a check. Idempotent.

ALTER TABLE email_settings
    ADD COLUMN IF NOT EXISTS queue_paused BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS queue_paused_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS queue_paused_by UUID REFERENCES organization_users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS queue_rate_per_minute INTEGER NOT NULL DEFAULT 30;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'email_settings_queue_rate_chk'
  ) THEN
    ALTER TABLE email_settings
      ADD CONSTRAINT email_settings_queue_rate_chk
      CHECK (queue_rate_per_minute BETWEEN 1 AND 600);
  END IF;
END $$;

COMMENT ON COLUMN email_settings.queue_paused IS
  'True holds every waiting email: nothing is sent until an admin resumes.';
COMMENT ON COLUMN email_settings.queue_paused_at IS
  'When sending was paused.';
COMMENT ON COLUMN email_settings.queue_paused_by IS
  'The admin who paused sending.';
COMMENT ON COLUMN email_settings.queue_rate_per_minute IS
  'Most emails sent per minute for this organization.';

-- 123_blocked_people_and_task_reminders.sql
--
-- Two sets of columns the code writes:
--   - organization_users.blocked_at, blocked_by, blocked_reason: the security
--     lockout ("Block") in a person's panel records when, by whom and why
--     (routes/organization.routes.ts).
--   - lifecycle_tasks.reminder_sent_at, overdue_sent_at: the task notifier
--     marks a reminder or overdue email as sent so it is sent once
--     (services/lifecycle-notification.service.ts).
--
-- Additive only, idempotent. Nobody is blocked and no reminder is marked sent
-- by the upgrade.

ALTER TABLE organization_users
    ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS blocked_by UUID REFERENCES organization_users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS blocked_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_users_blocked
    ON organization_users (organization_id, blocked_at)
    WHERE blocked_at IS NOT NULL;

ALTER TABLE lifecycle_tasks
    ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS overdue_sent_at TIMESTAMPTZ;

COMMENT ON COLUMN organization_users.blocked_at IS 'When the person was blocked (security lockout).';
COMMENT ON COLUMN organization_users.blocked_by IS 'The admin who blocked the person.';
COMMENT ON COLUMN organization_users.blocked_reason IS 'Why the person was blocked.';
COMMENT ON COLUMN lifecycle_tasks.reminder_sent_at IS 'When the due-soon reminder was sent.';
COMMENT ON COLUMN lifecycle_tasks.overdue_sent_at IS 'When the overdue notice was sent.';

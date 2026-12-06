-- 125_sync_absence_reason.sql
--
-- organization_users.deleted_reason: why a person was marked deleted, when the
-- Google sync did it. The sync marks a person deleted only after Google answers
-- "not found" for their account; it records 'absent_from_google' here, so that
-- if Google lists the account again the sync can bring the person back. A
-- person an admin deleted has no reason recorded and is never brought back by
-- the sync (services/sync-scheduler.service.ts).
--
-- Additive only, idempotent. Existing rows keep NULL.

ALTER TABLE organization_users
    ADD COLUMN IF NOT EXISTS deleted_reason TEXT;

COMMENT ON COLUMN organization_users.deleted_reason IS 'Set by the Google sync (absent_from_google) when it marked the person deleted; NULL when an admin deleted them.';

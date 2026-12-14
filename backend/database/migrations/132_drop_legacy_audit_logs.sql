-- 132_drop_legacy_audit_logs.sql
--
-- Remove the old `audit_logs` table (user_id, action, resource, ...). Every
-- write that used it now goes through services/security-audit.service.ts into
-- security_audit_logs, which the Audit log page reads (audit_logs_unified).
-- The old table was never in that view, so nothing shown to an admin changes.
--
-- The name `audit_logs` is kept free for the shared audit log from
-- @obilabs/core. A fresh install no longer creates the old table
-- (database/schema_organization.sql was edited to match); this removes it from
-- databases that were set up before that.
--
-- Re-runnable. Only the old shape is dropped (it has `user_id` and
-- `resource`); a core audit_logs table is never touched.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'audit_logs' AND column_name = 'user_id')
     AND EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'audit_logs' AND column_name = 'resource') THEN
    DROP TABLE public.audit_logs;
  END IF;
END $$;

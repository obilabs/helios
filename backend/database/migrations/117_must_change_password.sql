-- 117_must_change_password.sql
--
-- D-084 (1): a password an admin sets (Add User with "Set password now", the
-- onboarding temporary password) must be changed at the person's first Helios
-- sign-in. While must_change_password is true the API refuses everything except
-- the password change itself, and the screen asks for a new password.
--
-- Set by: Add User (admin_set) and onboarding. Cleared by: Change Password and
-- the setup link (the person chose the password themselves).
--
-- Existing people keep false: there is no record of who chose their password.
--
-- Additive only: one column with a default. Idempotent.

ALTER TABLE organization_users
    ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN organization_users.must_change_password IS
  'True when an admin set this person''s Helios password; they must change it before using Helios (D-084).';

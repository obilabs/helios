-- 118_google_sign_in_link.sql
--
-- D-084 (3): Sign in with Google. A Google sign-in reaches a Helios account only
-- through a link Helios made itself: one auth_accounts row (provider 'google')
-- whose account_id is the person's Google user id. That id is what Helios
-- already stores as organization_users.google_workspace_id (the Directory API
-- user id), and it is the same id Google's sign-in reports as `sub`.
--
-- The sign-in library is configured never to create an account and never to
-- link one by email, so a Google account with no link is refused. The link
-- follows google_workspace_id through a trigger, whichever code path sets it
-- (Add User, sync, onboarding), and the statement at the end links the people
-- who already have one.
--
-- Additive and re-runnable.

CREATE OR REPLACE FUNCTION sync_google_sign_in_link() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.google_workspace_id IS NOT DISTINCT FROM OLD.google_workspace_id
     AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at THEN
    RETURN NEW;
  END IF;

  -- Drop this person's previous Google link, if any.
  DELETE FROM auth_accounts
   WHERE user_id = NEW.id
     AND provider_id = 'google'
     AND (NEW.google_workspace_id IS NULL OR NEW.deleted_at IS NOT NULL
          OR account_id IS DISTINCT FROM NEW.google_workspace_id);

  IF NEW.google_workspace_id IS NOT NULL AND NEW.google_workspace_id <> '' AND NEW.deleted_at IS NULL THEN
    INSERT INTO auth_accounts (id, user_id, account_id, provider_id, created_at, updated_at)
    VALUES (gen_random_uuid()::text, NEW.id, NEW.google_workspace_id, 'google', NOW(), NOW())
    ON CONFLICT (provider_id, account_id) DO UPDATE
      SET user_id = EXCLUDED.user_id, updated_at = NOW();
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_google_sign_in_link ON organization_users;
CREATE TRIGGER trg_sync_google_sign_in_link
  AFTER INSERT OR UPDATE OF google_workspace_id, deleted_at ON organization_users
  FOR EACH ROW
  EXECUTE FUNCTION sync_google_sign_in_link();

-- People who already have a Google account and no link.
INSERT INTO auth_accounts (id, user_id, account_id, provider_id, created_at, updated_at)
SELECT gen_random_uuid()::text, u.id, u.google_workspace_id, 'google', NOW(), NOW()
  FROM organization_users u
 WHERE u.google_workspace_id IS NOT NULL
   AND u.google_workspace_id <> ''
   AND u.deleted_at IS NULL
ON CONFLICT (provider_id, account_id) DO NOTHING;

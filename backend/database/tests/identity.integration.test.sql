-- Integration test: people, accounts and platform accounts on @obilabs/core.
--
-- Runs on an install with the @obilabs/core SQL and init.sql applied (CI
-- "Seed Schema Contract" job). Self-sufficient: makes its own organization and
-- people, and rolls back.
--
--   1. Every foreign key to organizations, people or accounts refuses a delete
--      (RESTRICT or NO ACTION), except the side tables of a core row.
--   2. A person is never hard-deleted.
--   3. A suspended or deleted Google Workspace / Microsoft 365 account, and a
--      person deleted in Helios, suspend the Helios account and end its
--      sessions in the same statement; reinstating lifts only that suspension.
--   4. A Google sign-in link follows the platform account it came from.
--   5. Erasing a person clears the Helios rows about them.

\set ON_ERROR_STOP on
\set VERBOSITY terse

BEGIN;

-- 1. References never orphan -------------------------------------------------
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(format('%s.%s (%s)', c.conrelid::regclass, a.attname, c.confdeltype), ', ')
    INTO bad
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
   WHERE c.contype = 'f'
     AND c.confrelid IN ('organizations'::regclass, 'people'::regclass, 'accounts'::regclass)
     AND c.confdeltype NOT IN ('r', 'a')
     AND c.conrelid::regclass::text LIKE 'helios\_%' IS NOT TRUE
     AND c.conrelid::regclass::text NOT IN (
       -- core's own tables (checked by check-core)
       'people', 'accounts', 'auth_accounts', 'auth_sessions', 'two_factor', 'passkeys', 'account_roles',
       'roles', 'role_permissions', 'groups', 'group_members', 'group_rules', 'api_keys', 'audit_logs',
       'email_settings', 'telemetry_settings', 'feature_flags', 'locations', 'companies', 'cost_centers',
       'departments', 'job_titles', 'employment_types', 'sign_in_providers', 'sign_in_domains',
       'sign_in_settings', 'sign_in_throttles', 'sign_in_known_addresses', 'account_role_versions');
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'foreign keys that cascade or clear on delete: %', bad;
  END IF;
  RAISE NOTICE 'identity 1 passed (every reference is RESTRICT)';
END $$;

INSERT INTO organizations (id, name, domain)
VALUES ('1d000000-0000-4000-8000-000000000001', 'Identity test', 'identity-test.example');

INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES
  ('1d000000-0000-4000-8000-0000000000a1', '1d000000-0000-4000-8000-000000000001', 'staff', 'Ann', 'Owner', 'ann@identity-test.example'),
  ('1d000000-0000-4000-8000-0000000000b1', '1d000000-0000-4000-8000-000000000001', 'staff', 'Bo', 'Staff', 'bo@identity-test.example');

INSERT INTO accounts (id, organization_id, person_id, email, status) VALUES
  ('1d000000-0000-4000-8000-0000000000a1', '1d000000-0000-4000-8000-000000000001', '1d000000-0000-4000-8000-0000000000a1', 'ann@identity-test.example', 'active'),
  ('1d000000-0000-4000-8000-0000000000b1', '1d000000-0000-4000-8000-000000000001', '1d000000-0000-4000-8000-0000000000b1', 'bo@identity-test.example', 'active');

INSERT INTO account_roles (account_id, role_id)
SELECT a, core_member_role('1d000000-0000-4000-8000-000000000001')
  FROM unnest(ARRAY['1d000000-0000-4000-8000-0000000000a1', '1d000000-0000-4000-8000-0000000000b1']::uuid[]) a;
INSERT INTO account_roles (account_id, role_id)
SELECT '1d000000-0000-4000-8000-0000000000a1', id FROM roles
 WHERE organization_id = '1d000000-0000-4000-8000-000000000001' AND name = 'owner';

-- 2. A person is never hard-deleted -------------------------------------------
DO $$
BEGIN
  BEGIN
    DELETE FROM people WHERE id = '1d000000-0000-4000-8000-0000000000b1';
    RAISE EXCEPTION 'DELETE FROM people was allowed';
  EXCEPTION WHEN others THEN
    IF SQLERRM = 'DELETE FROM people was allowed' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'identity 2 passed (people are not hard-deleted)';
END $$;

-- 3. Suspensions follow the platform account and the person -------------------
CREATE TEMP TABLE identity_sessions (n int);
DO $$
DECLARE
  bo  CONSTANT uuid := '1d000000-0000-4000-8000-0000000000b1';
  org CONSTANT uuid := '1d000000-0000-4000-8000-000000000001';
  s   accounts;
BEGIN
  INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
  VALUES ('identity-s1', bo, 'identity-t1', now() + interval '1 hour', 'helios', 'web', 'credential');
  INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
  VALUES (org, bo, 'google_workspace', 'identity-g-bo', 'bo@identity-test.example');

  -- 3a. suspended in Google Workspace
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-g-bo';
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.status <> 'suspended' OR s.suspended_reason <> 'Suspended in Google Workspace' THEN
    RAISE EXCEPTION '3a: account is %, %', s.status, s.suspended_reason;
  END IF;
  IF EXISTS (SELECT 1 FROM auth_sessions WHERE id = 'identity-s1' AND ended_at IS NULL) THEN
    RAISE EXCEPTION '3a: the session was not ended';
  END IF;

  -- 3b. active again in Google: only that suspension is lifted
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-g-bo';
  IF (SELECT status FROM accounts WHERE id = bo) <> 'active' THEN
    RAISE EXCEPTION '3b: the Google suspension was not lifted';
  END IF;

  -- 3c. an administrator's suspension is not lifted by Google
  UPDATE accounts SET status = 'suspended', suspended_at = now(), suspended_reason = 'Suspended by an administrator'
   WHERE id = bo;
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-g-bo';
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-g-bo';
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.status <> 'suspended' OR s.suspended_reason <> 'Suspended by an administrator' THEN
    RAISE EXCEPTION '3c: an administrator''s suspension was lifted (%, %)', s.status, s.suspended_reason;
  END IF;
  UPDATE accounts SET status = 'active', suspended_at = NULL, suspended_reason = NULL WHERE id = bo;

  -- 3d. deleted in Google Workspace
  INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
  VALUES ('identity-s2', bo, 'identity-t2', now() + interval '1 hour', 'helios', 'web', 'credential');
  UPDATE platform_accounts SET platform_state = 'deleted' WHERE external_id = 'identity-g-bo';
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.status <> 'suspended' OR s.suspended_reason <> 'Deleted in Google Workspace' THEN
    RAISE EXCEPTION '3d: account is %, %', s.status, s.suspended_reason;
  END IF;
  IF EXISTS (SELECT 1 FROM auth_sessions WHERE id = 'identity-s2' AND ended_at IS NULL) THEN
    RAISE EXCEPTION '3d: the session was not ended';
  END IF;
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-g-bo';

  -- 3e. suspended in Microsoft 365
  INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
  VALUES (org, bo, 'microsoft_365', 'identity-m-bo', 'bo@identity-test.example');
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-m-bo';
  IF (SELECT suspended_reason FROM accounts WHERE id = bo) <> 'Suspended in Microsoft 365' THEN
    RAISE EXCEPTION '3e: the Microsoft 365 suspension did not follow';
  END IF;
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-m-bo';

  -- 3f. the person deleted in Helios
  INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
  VALUES ('identity-s3', bo, 'identity-t3', now() + interval '1 hour', 'helios', 'web', 'credential');
  PERFORM helios_delete_person(bo, '1d000000-0000-4000-8000-0000000000a1', 'left');
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.status <> 'suspended' OR s.suspended_reason <> 'Person deleted' THEN
    RAISE EXCEPTION '3f: account is %, %', s.status, s.suspended_reason;
  END IF;
  IF EXISTS (SELECT 1 FROM auth_sessions WHERE id = 'identity-s3' AND ended_at IS NULL) THEN
    RAISE EXCEPTION '3f: the session was not ended';
  END IF;
  IF (SELECT status FROM person_directory WHERE id = bo) <> 'deleted' THEN
    RAISE EXCEPTION '3f: the directory does not show the person as deleted';
  END IF;

  -- 3g. a session is refused for the suspended account (core)
  BEGIN
    INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
    VALUES ('identity-s4', bo, 'identity-t4', now() + interval '1 hour', 'helios', 'web', 'credential');
    RAISE EXCEPTION '3g: a session was allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 3h. restore lifts the deletion's suspension only
  PERFORM helios_restore_person(bo, '1d000000-0000-4000-8000-0000000000a1');
  IF (SELECT status FROM accounts WHERE id = bo) <> 'active' THEN
    RAISE EXCEPTION '3h: the account was not reinstated';
  END IF;
  RAISE NOTICE 'identity 3 passed (suspensions follow the platform account and the person)';
END $$;

-- 4. A Google sign-in link follows its platform account ----------------------
DO $$
DECLARE
  org CONSTANT uuid := '1d000000-0000-4000-8000-000000000001';
  bo  CONSTANT uuid := '1d000000-0000-4000-8000-0000000000b1';
  ann CONSTANT uuid := '1d000000-0000-4000-8000-0000000000a1';
BEGIN
  -- Google sign-in for the organization's domain, so Cy's account is pinned to it.
  PERFORM set_config('obilabs.core_seed', 'on', true);
  INSERT INTO sign_in_providers (organization_id, kind, name) VALUES (org, 'social_google', 'Google');
  INSERT INTO sign_in_domains (organization_id, domain, audience, provider_id, default_role_id)
  SELECT org, 'identity-test.example', 'internal', id, core_member_role(org)
    FROM sign_in_providers WHERE organization_id = org AND provider_key = 'google';
  PERFORM set_config('obilabs.core_seed', 'off', true);

  INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
  VALUES ('1d000000-0000-4000-8000-0000000000c1', org, 'staff', 'Cy', 'Google', 'cy@identity-test.example');
  INSERT INTO accounts (id, organization_id, person_id, email, status)
  VALUES ('1d000000-0000-4000-8000-0000000000c1', org, '1d000000-0000-4000-8000-0000000000c1', 'cy@identity-test.example', 'active');
  INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email)
  VALUES (org, '1d000000-0000-4000-8000-0000000000c1', 'google_workspace', 'identity-g-cy', 'cy@identity-test.example');
  INSERT INTO auth_accounts (account_id, provider_id, provider_account_id)
  VALUES ('1d000000-0000-4000-8000-0000000000c1', 'google', 'identity-g-cy');

  -- 4a. the Google account is moved to another person: the link goes
  UPDATE platform_accounts SET person_id = ann WHERE external_id = 'identity-g-cy';
  IF EXISTS (SELECT 1 FROM auth_accounts WHERE provider_id = 'google' AND provider_account_id = 'identity-g-cy') THEN
    RAISE EXCEPTION '4a: the link stayed with the old person';
  END IF;

  -- 4b. the platform account is deleted: the link goes
  UPDATE platform_accounts SET person_id = '1d000000-0000-4000-8000-0000000000c1' WHERE external_id = 'identity-g-cy';
  INSERT INTO auth_accounts (account_id, provider_id, provider_account_id)
  VALUES ('1d000000-0000-4000-8000-0000000000c1', 'google', 'identity-g-cy');
  DELETE FROM platform_accounts WHERE external_id = 'identity-g-cy';
  IF EXISTS (SELECT 1 FROM auth_accounts WHERE provider_id = 'google' AND provider_account_id = 'identity-g-cy') THEN
    RAISE EXCEPTION '4b: the link outlived its platform account';
  END IF;

  -- 4c. one Google account per person and platform; one row per Google id
  BEGIN
    INSERT INTO platform_accounts (organization_id, person_id, source, external_id)
    VALUES (org, bo, 'google_workspace', 'identity-g-bo');
    RAISE EXCEPTION '4c: a second row for the same Google id was allowed';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  RAISE NOTICE 'identity 4 passed (Google sign-in links follow platform accounts)';
END $$;

-- 5. Erasing a person clears the Helios rows about them ----------------------
DO $$
DECLARE
  bo CONSTANT uuid := '1d000000-0000-4000-8000-0000000000b1';
BEGIN
  INSERT INTO helios_person_details (person_id, bio, linkedin_url) VALUES (bo, 'Bio', 'https://example.invalid/bo');
  INSERT INTO user_fun_facts (user_id, emoji, content, display_order) VALUES (bo, 'x', 'Fact', 1);
  PERFORM helios_delete_person(bo, '1d000000-0000-4000-8000-0000000000a1', 'left');
  PERFORM helios_erase_person(bo, '1d000000-0000-4000-8000-0000000000a1');
  IF EXISTS (SELECT 1 FROM helios_person_details WHERE person_id = bo)
     OR EXISTS (SELECT 1 FROM user_fun_facts WHERE user_id = bo) THEN
    RAISE EXCEPTION '5: rows about the erased person remain';
  END IF;
  IF EXISTS (SELECT 1 FROM platform_accounts WHERE person_id = bo OR email = 'bo@identity-test.example') THEN
    RAISE EXCEPTION '5: platform accounts still name the erased person';
  END IF;
  IF (SELECT erased_at FROM people WHERE id = bo) IS NULL
     OR (SELECT email FROM people WHERE id = bo) IS NOT NULL THEN
    RAISE EXCEPTION '5: the person was not erased';
  END IF;
  IF EXISTS (SELECT 1 FROM person_directory WHERE id = bo) THEN
    RAISE EXCEPTION '5: the erased person is still in the directory';
  END IF;
  RAISE NOTICE 'identity 5 passed (erasure clears the Helios rows)';
END $$;

ROLLBACK;

-- Integration test: people, accounts and platform accounts on @obilabs/core.
--
-- Runs on an install with the @obilabs/core SQL and init.sql applied (CI
-- "Seed Schema Contract" job). Self-sufficient: makes its own organization and
-- people, and rolls back.
--
--   1. Every foreign key to organizations, people or accounts refuses a delete
--      (RESTRICT or NO ACTION), Helios's helios_* side tables included.
--   2. A person is never hard-deleted.
--   3. A suspended or deleted Google Workspace / Microsoft 365 account, and a
--      person deleted in Helios, suspend the Helios account and end its
--      sessions in the same statement. Each cause (an administrator's block or
--      deactivation, each platform, the deletion) is kept on its own; lifting
--      one never lifts another, and the account comes back only when none
--      remains.
--   4. A Google sign-in link follows the platform account it came from, and
--      the sessions it made end with it. A domain added while Google is a
--      sign-in provider gets its rule.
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

  -- 3h. restore lifts the deletion's suspension only: a suspension in
  -- Google Workspace made while the person was deleted stays.
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-g-bo';
  PERFORM helios_restore_person(bo, '1d000000-0000-4000-8000-0000000000a1');
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.status <> 'suspended' OR s.suspended_reason <> 'Suspended in Google Workspace' THEN
    RAISE EXCEPTION '3h: restore lifted more than the deletion (%, %)', s.status, s.suspended_reason;
  END IF;
  IF EXISTS (SELECT 1 FROM helios_account_suspensions WHERE account_id = bo AND cause = 'person_deleted') THEN
    RAISE EXCEPTION '3h: the deletion''s cause was not lifted';
  END IF;
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-g-bo';
  IF (SELECT status FROM accounts WHERE id = bo) <> 'active' THEN
    RAISE EXCEPTION '3h: the account did not come back when its last cause went';
  END IF;

  -- 3i. Google suspends, then an administrator deactivates: Google coming
  -- back does not lift the administrator's suspension, whose reason is shown.
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-g-bo';
  IF NOT helios_suspend_account(bo, 'deactivated', 'Suspended by an administrator', '1d000000-0000-4000-8000-0000000000a1') THEN
    RAISE EXCEPTION '3i: the administrator''s suspension was not recorded on a suspended account';
  END IF;
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.suspended_reason <> 'Suspended by an administrator' THEN
    RAISE EXCEPTION '3i: the administrator''s reason is not shown (%)', s.suspended_reason;
  END IF;
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-g-bo';
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.status <> 'suspended' OR s.suspended_reason <> 'Suspended by an administrator' THEN
    RAISE EXCEPTION '3i: Google lifted an administrator''s suspension (%, %)', s.status, s.suspended_reason;
  END IF;
  PERFORM helios_reinstate_account(bo, false);
  IF (SELECT status FROM accounts WHERE id = bo) <> 'active' THEN
    RAISE EXCEPTION '3i: set active did not lift the deactivation';
  END IF;

  -- 3j. the platform state written before the administrator's suspension
  -- (PATCH status order): the administrator's reason still wins, and set
  -- active does not lift Google's suspension.
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-g-bo';
  PERFORM helios_suspend_account(bo, 'deactivated', 'Suspended by an administrator', NULL);
  IF (SELECT suspended_reason FROM accounts WHERE id = bo) <> 'Suspended by an administrator' THEN
    RAISE EXCEPTION '3j: the administrator''s reason was dropped';
  END IF;
  IF helios_reinstate_account(bo, false) THEN
    RAISE EXCEPTION '3j: set active lifted a suspension Google still holds';
  END IF;
  IF (SELECT suspended_reason FROM accounts WHERE id = bo) <> 'Suspended in Google Workspace' THEN
    RAISE EXCEPTION '3j: the remaining cause is not shown';
  END IF;
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-g-bo';
  IF (SELECT status FROM accounts WHERE id = bo) <> 'active' THEN
    RAISE EXCEPTION '3j: the account did not come back';
  END IF;

  -- 3k. suspended in Microsoft 365, then in Google, then active again in
  -- Microsoft 365: Google's suspension holds.
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-m-bo';
  UPDATE platform_accounts SET platform_state = 'suspended' WHERE external_id = 'identity-g-bo';
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-m-bo';
  SELECT * INTO s FROM accounts WHERE id = bo;
  IF s.status <> 'suspended' OR s.suspended_reason <> 'Suspended in Google Workspace' THEN
    RAISE EXCEPTION '3k: Microsoft 365 lifted Google''s suspension (%, %)', s.status, s.suspended_reason;
  END IF;
  UPDATE platform_accounts SET platform_state = 'active' WHERE external_id = 'identity-g-bo';
  IF (SELECT status FROM accounts WHERE id = bo) <> 'active' THEN
    RAISE EXCEPTION '3k: the account did not come back';
  END IF;

  -- 3l. a block is lifted only by an unblock.
  PERFORM helios_suspend_account(bo, 'blocked', 'Security lockout', NULL);
  PERFORM helios_suspend_account(bo, 'deactivated', 'Suspended by an administrator', NULL);
  IF (SELECT suspended_reason FROM accounts WHERE id = bo) <> 'Security lockout' THEN
    RAISE EXCEPTION '3l: the block''s reason is not shown';
  END IF;
  IF helios_reinstate_account(bo, false) THEN
    RAISE EXCEPTION '3l: set active lifted a block';
  END IF;
  IF NOT helios_reinstate_account(bo, true) THEN
    RAISE EXCEPTION '3l: the unblock did not lift the block';
  END IF;
  RAISE NOTICE 'identity 3 passed (suspensions follow the platform account and the person)';
END $$;

-- 3m. an invited account stays invited after a suspension is lifted
DO $$
DECLARE
  org CONSTANT uuid := '1d000000-0000-4000-8000-000000000001';
  dee CONSTANT uuid := '1d000000-0000-4000-8000-0000000000d1';
BEGIN
  INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
  VALUES (dee, org, 'staff', 'Dee', 'Invited', 'dee@identity-test.example');
  INSERT INTO accounts (id, organization_id, person_id, email, status)
  VALUES (dee, org, dee, 'dee@identity-test.example', 'invited');
  PERFORM helios_suspend_account(dee, 'deactivated', 'Suspended by an administrator', NULL);
  PERFORM helios_reinstate_account(dee, false);
  IF (SELECT status FROM accounts WHERE id = dee) <> 'invited' THEN
    RAISE EXCEPTION '3m: an invited account came back as %', (SELECT status FROM accounts WHERE id = dee);
  END IF;
  RAISE NOTICE 'identity 3m passed (an invited account stays invited)';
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

  -- 4a. the Google account is moved to another person: the link goes, and
  -- the Google session it made ends
  INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
  VALUES ('identity-g1', '1d000000-0000-4000-8000-0000000000c1', 'identity-gt1', now() + interval '1 hour', 'helios', 'web', 'google');
  UPDATE platform_accounts SET person_id = ann WHERE external_id = 'identity-g-cy';
  IF EXISTS (SELECT 1 FROM auth_accounts WHERE provider_id = 'google' AND provider_account_id = 'identity-g-cy') THEN
    RAISE EXCEPTION '4a: the link stayed with the old person';
  END IF;
  IF (SELECT ended_reason FROM auth_sessions WHERE id = 'identity-g1') IS DISTINCT FROM 'provider_unlinked' THEN
    RAISE EXCEPTION '4a: the Google session outlived its link';
  END IF;

  -- 4d. the Google account's id changes: the link and its session go
  UPDATE platform_accounts SET person_id = '1d000000-0000-4000-8000-0000000000c1' WHERE external_id = 'identity-g-cy';
  INSERT INTO auth_accounts (account_id, provider_id, provider_account_id)
  VALUES ('1d000000-0000-4000-8000-0000000000c1', 'google', 'identity-g-cy');
  INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
  VALUES ('identity-g2', '1d000000-0000-4000-8000-0000000000c1', 'identity-gt2', now() + interval '1 hour', 'helios', 'web', 'google');
  UPDATE platform_accounts SET external_id = 'identity-g-cy2' WHERE external_id = 'identity-g-cy';
  IF EXISTS (SELECT 1 FROM auth_accounts WHERE provider_id = 'google' AND provider_account_id = 'identity-g-cy') THEN
    RAISE EXCEPTION '4d: the link to the old Google id stayed';
  END IF;
  IF (SELECT ended_reason FROM auth_sessions WHERE id = 'identity-g2') IS DISTINCT FROM 'provider_unlinked' THEN
    RAISE EXCEPTION '4d: the Google session outlived its link';
  END IF;
  UPDATE platform_accounts SET external_id = 'identity-g-cy' WHERE external_id = 'identity-g-cy2';

  -- 4b. the platform account is deleted: the link goes
  UPDATE platform_accounts SET person_id = '1d000000-0000-4000-8000-0000000000c1' WHERE external_id = 'identity-g-cy';
  INSERT INTO auth_accounts (account_id, provider_id, provider_account_id)
  VALUES ('1d000000-0000-4000-8000-0000000000c1', 'google', 'identity-g-cy');
  INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
  VALUES ('identity-g3', '1d000000-0000-4000-8000-0000000000c1', 'identity-gt3', now() + interval '1 hour', 'helios', 'web', 'google');
  DELETE FROM platform_accounts WHERE external_id = 'identity-g-cy';
  IF EXISTS (SELECT 1 FROM auth_accounts WHERE provider_id = 'google' AND provider_account_id = 'identity-g-cy') THEN
    RAISE EXCEPTION '4b: the link outlived its platform account';
  END IF;
  IF (SELECT ended_reason FROM auth_sessions WHERE id = 'identity-g3') IS DISTINCT FROM 'provider_unlinked' THEN
    RAISE EXCEPTION '4b: the Google session outlived its platform account (disconnect)';
  END IF;

  -- 4c. one Google account per person and platform; one row per Google id
  BEGIN
    INSERT INTO platform_accounts (organization_id, person_id, source, external_id)
    VALUES (org, bo, 'google_workspace', 'identity-g-bo');
    RAISE EXCEPTION '4c: a second row for the same Google id was allowed';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  -- 4e. the Google rule is for the organization's domain, and only that one
  PERFORM helios_ensure_google_provider(org);
  IF NOT EXISTS (SELECT 1 FROM sign_in_domains d JOIN sign_in_providers p ON p.id = d.provider_id
                  WHERE d.organization_id = org AND d.domain = 'identity-test.example' AND p.provider_key = 'google') THEN
    RAISE EXCEPTION '4e: the organization''s domain has no Google rule';
  END IF;
  IF EXISTS (SELECT 1 FROM sign_in_domains d JOIN sign_in_providers p ON p.id = d.provider_id
              WHERE d.organization_id = org AND p.provider_key = 'google' AND d.domain <> 'identity-test.example') THEN
    RAISE EXCEPTION '4e: Google has a rule for a domain that is not the organization''s';
  END IF;
  RAISE NOTICE 'identity 4 passed (Google sign-in links follow platform accounts)';
END $$;

-- 5. Erasing a person clears the Helios rows about them ----------------------
DO $$
DECLARE
  bo CONSTANT uuid := '1d000000-0000-4000-8000-0000000000b1';
BEGIN
  INSERT INTO helios_person_details (person_id, bio, linkedin_url) VALUES (bo, 'Bio', 'https://example.invalid/bo');
  INSERT INTO user_fun_facts (user_id, emoji, content, display_order) VALUES (bo, 'x', 'Fact', 1);
  INSERT INTO user_interests (user_id, interest) VALUES (bo, 'Sailing');
  INSERT INTO helios_account_preferences (account_id, default_view) VALUES (bo, 'user');
  INSERT INTO login_activity (organization_id, user_email, login_timestamp, ip_address)
  VALUES ('1d000000-0000-4000-8000-000000000001', 'bo@identity-test.example', now(), '192.0.2.1');
  INSERT INTO user_requests (organization_id, request_type, email, first_name, last_name, personal_email, user_id)
  VALUES ('1d000000-0000-4000-8000-000000000001', 'offboard', 'bo@identity-test.example', 'Bo', 'Staff', 'bo@home.example', bo);
  PERFORM helios_suspend_account(bo, 'deactivated', 'Suspended by an administrator', NULL);
  PERFORM helios_delete_person(bo, '1d000000-0000-4000-8000-0000000000a1', 'left');
  PERFORM helios_erase_person(bo, '1d000000-0000-4000-8000-0000000000a1');
  IF EXISTS (SELECT 1 FROM helios_person_details WHERE person_id = bo)
     OR EXISTS (SELECT 1 FROM user_fun_facts WHERE user_id = bo)
     OR EXISTS (SELECT 1 FROM user_interests WHERE user_id = bo)
     OR EXISTS (SELECT 1 FROM helios_account_preferences WHERE account_id = bo)
     OR EXISTS (SELECT 1 FROM helios_account_suspensions WHERE account_id = bo)
     OR EXISTS (SELECT 1 FROM login_activity WHERE user_email = 'bo@identity-test.example') THEN
    RAISE EXCEPTION '5: rows about the erased person remain';
  END IF;
  IF EXISTS (SELECT 1 FROM user_requests
              WHERE user_id = bo AND (email = 'bo@identity-test.example' OR first_name <> '' OR last_name <> ''
                                      OR personal_email IS NOT NULL)) THEN
    RAISE EXCEPTION '5: a request still names the erased person';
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

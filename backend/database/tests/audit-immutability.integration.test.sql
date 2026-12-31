-- Integration test: Helios's audit trail is core's audit_logs, written
-- through helios_audit_write(), append-only and hash-chained.
--
-- Run: psql ... -v ON_ERROR_STOP=1 -f backend/database/tests/audit-immutability.integration.test.sql
-- (CI "Seed Schema Contract" job). Everything runs in one transaction that is
-- rolled back.
--
-- Each case performs the operation and checks what the database does. T08
-- tampers as the table's owner (disabling core's guard trigger, which only
-- the owner or a superuser can do), because a test that only tries what the
-- application can do would prove nothing about detection.

\set ON_ERROR_STOP on
\set VERBOSITY terse

BEGIN;

INSERT INTO organizations (id, name, domain)
VALUES ('a0d10000-0000-4000-8000-000000000001', 'Audit test', 'audit-test.example');

INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES
  ('a0d10000-0000-4000-8000-0000000000a1', 'a0d10000-0000-4000-8000-000000000001', 'staff', 'Ann', 'Owner', 'ann@audit-test.example'),
  ('a0d10000-0000-4000-8000-0000000000b1', 'a0d10000-0000-4000-8000-000000000001', 'staff', 'Bo', 'Staff', 'bo@audit-test.example');

INSERT INTO accounts (id, organization_id, person_id, email, status) VALUES
  ('a0d10000-0000-4000-8000-0000000000a1', 'a0d10000-0000-4000-8000-000000000001', 'a0d10000-0000-4000-8000-0000000000a1', 'ann@audit-test.example', 'active'),
  ('a0d10000-0000-4000-8000-0000000000b1', 'a0d10000-0000-4000-8000-000000000001', 'a0d10000-0000-4000-8000-0000000000b1', 'bo@audit-test.example', 'active');

INSERT INTO account_roles (account_id, role_id)
SELECT a, core_member_role('a0d10000-0000-4000-8000-000000000001')
  FROM unnest(ARRAY['a0d10000-0000-4000-8000-0000000000a1', 'a0d10000-0000-4000-8000-0000000000b1']::uuid[]) a;
INSERT INTO account_roles (account_id, role_id)
SELECT 'a0d10000-0000-4000-8000-0000000000a1', id FROM roles
 WHERE organization_id = 'a0d10000-0000-4000-8000-000000000001' AND name = 'owner';

INSERT INTO api_keys (id, organization_id, name, key_type, key_prefix, key_hash) VALUES
  ('a0d10000-0000-4000-8000-0000000000c1', 'a0d10000-0000-4000-8000-000000000001', 'Acme IT', 'vendor', 'helios_v', 'h-vendor'),
  ('a0d10000-0000-4000-8000-0000000000c2', 'a0d10000-0000-4000-8000-000000000001', 'Backup job', 'service', 'helios_s', 'h-service');

DO $$
DECLARE
  org      constant uuid := 'a0d10000-0000-4000-8000-000000000001';
  ann      constant uuid := 'a0d10000-0000-4000-8000-0000000000a1';
  bo       constant uuid := 'a0d10000-0000-4000-8000-0000000000b1';
  vendor   constant uuid := 'a0d10000-0000-4000-8000-0000000000c1';
  service  constant uuid := 'a0d10000-0000-4000-8000-0000000000c2';
  v_id     uuid;
  v_by_bo  uuid;
  v_about  uuid;
  v_hash   text;
  v_after  jsonb;
  r        record;
  v_caught text;
  v_ok     boolean;
  v_break  uuid;
BEGIN
  -- T01: a write through the one writer is a core row with the chain set,
  --      and the fields core has no column for are in changes_after._audit.
  v_id := helios_audit_write(org, 'account', ann, NULL, '203.0.113.9', 'person.update', 'admin',
                             'person', bo::text, 'bo@audit-test.example', '{"title": "a"}', '{"title": "b"}',
                             'success', '{"request_id": "req-1", "user_agent": "test", "empty": ""}');
  SELECT * INTO r FROM audit_logs WHERE id = v_id;
  ASSERT r.actor_type = 'account' AND r.actor_id = ann, 'T01: actor not the account';
  ASSERT r.actor_email = 'ann@audit-test.example', 'T01: the account''s email was not filled in';
  ASSERT host(r.actor_ip) = '203.0.113.9', 'T01: actor_ip';
  ASSERT r.chain_seq IS NOT NULL AND length(r.record_hash) = 64, 'T01: chain framing not set';
  ASSERT r.changes_after -> '_audit' = '{"request_id": "req-1", "user_agent": "test"}'::jsonb,
    format('T01: _audit is %s', r.changes_after -> '_audit');
  ASSERT r.changes_after ->> 'title' = 'b', 'T01: changes_after lost its fields';
  RAISE NOTICE 'T01 passed (write through helios_audit_write)';

  -- T02/T03/T04: the log refuses UPDATE, DELETE and TRUNCATE.
  BEGIN
    UPDATE audit_logs SET action = 'person.tampered' WHERE id = v_id;
    RAISE EXCEPTION 'T02: UPDATE was not refused';
  EXCEPTION WHEN integrity_constraint_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM audit_logs WHERE id = v_id;
    RAISE EXCEPTION 'T03: DELETE was not refused';
  EXCEPTION WHEN integrity_constraint_violation THEN NULL;
  END;
  BEGIN
    EXECUTE 'TRUNCATE audit_logs CASCADE';
    RAISE EXCEPTION 'T04: TRUNCATE was not refused';
  EXCEPTION WHEN integrity_constraint_violation THEN NULL;
  END;
  ASSERT (SELECT action FROM audit_logs WHERE id = v_id) = 'person.update', 'T02-04: the row changed';
  RAISE NOTICE 'T02-T04 passed (UPDATE, DELETE, TRUNCATE refused)';

  -- T05: a vendor key is a provider: actor_id the key, the reported person kept.
  v_id := helios_audit_write(org, 'provider', vendor, 'tech@acme.example', NULL, 'google_api.post', 'api',
                             'google_api', 'admin/directory/v1/users', NULL, NULL, NULL, 'success',
                             '{"key_type": "vendor", "ticket_reference": "T-42"}');
  SELECT * INTO r FROM helios_audit_entries WHERE id = v_id;
  ASSERT r.actor_type = 'provider' AND r.actor_id = vendor, 'T05: not a provider row';
  ASSERT r.provider_name = 'Acme IT', format('T05: provider_name %s', r.provider_name);
  ASSERT r.actor_name = 'tech@acme.example', format('T05: actor_name %s', r.actor_name);
  -- A service key is not a provider (core's check).
  BEGIN
    PERFORM helios_audit_write(org, 'provider', service, NULL, NULL, 'google_api.get', 'api',
                               NULL, NULL, NULL, NULL, NULL, 'success');
    RAISE EXCEPTION 'T05: a service key was accepted as a provider';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  -- An api_key row stores no email; core names the key.
  v_id := helios_audit_write(org, 'api_key', service, 'ignored@example.com', NULL, 'api_key.use', 'api',
                             NULL, NULL, NULL, NULL, NULL, 'success');
  SELECT * INTO r FROM helios_audit_entries WHERE id = v_id;
  ASSERT r.actor_email IS NULL AND r.actor_name = 'Backup job', 'T05: api_key row';
  RAISE NOTICE 'T05 passed (provider and api_key actors)';

  -- T06: an unknown account with an address keeps the address (a failed
  --      sign-in); with neither it is the system. An unknown type is refused.
  v_id := helios_audit_write(NULL, 'account', NULL, 'nobody@example.com', NULL, 'auth.sign_in.failure', 'auth',
                             'session', NULL, NULL, NULL, NULL, 'failure');
  SELECT * INTO r FROM audit_logs WHERE id = v_id;
  ASSERT r.actor_type = 'account' AND r.actor_id IS NULL AND r.actor_email = 'nobody@example.com', 'T06: unknown address';
  v_id := helios_audit_write(org, 'account', NULL, NULL, NULL, 'sync.google.start', 'sync',
                             NULL, NULL, NULL, NULL, NULL, 'success');
  ASSERT (SELECT actor_type FROM audit_logs WHERE id = v_id) = 'system', 'T06: no account, no email';
  BEGIN
    PERFORM helios_audit_write(org, 'user', ann, NULL, NULL, 'person.read', 'admin',
                               NULL, NULL, NULL, NULL, NULL, 'success');
    RAISE EXCEPTION 'T06: the old actor type user was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  -- _audit is the writer's: one in a caller's details is dropped.
  v_id := helios_audit_write(org, 'system', NULL, NULL, NULL, 'sync.google.start', 'sync', NULL, NULL, NULL,
                             '{"_audit": {"request_id": "forged"}}', '{"a": 1, "_audit": {"request_id": "forged"}}', 'success');
  SELECT * INTO r FROM audit_logs WHERE id = v_id;
  ASSERT r.changes_after = '{"a": 1}'::jsonb AND r.changes_before = '{}'::jsonb,
    format('T06: caller _audit kept: %s / %s', r.changes_before, r.changes_after);
  RAISE NOTICE 'T06 passed (unknown accounts, system, old actor types refused, caller _audit dropped)';

  -- T07: a flag and a review add to the entry's review history (append-only);
  --      the entry is unchanged; nobody reviews an entry about themselves.
  v_id := helios_audit_write(org, 'account', bo, NULL, NULL, 'api_key.revoke', 'api', 'api_key', service::text,
                             'Backup job', NULL, NULL, 'success', '{}', true);
  SELECT record_hash, changes_after INTO v_hash, v_after FROM audit_logs WHERE id = v_id;
  ASSERT (SELECT flagged AND reviewed_at IS NULL FROM helios_audit_review_state WHERE audit_log_id = v_id), 'T07: no open flag';
  BEGIN
    PERFORM helios_audit_review(v_id, org, bo, NULL, true, NULL);
    RAISE EXCEPTION 'T07: the actor reviewed their own entry';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM helios_audit_review(v_id, org, ann, NULL, true, 'expected');
  ASSERT (SELECT reviewed_by = ann AND note = 'expected' FROM helios_audit_review_state WHERE audit_log_id = v_id), 'T07: review not the state';
  ASSERT (SELECT count(*) FROM helios_audit_reviews WHERE audit_log_id = v_id) = 2, 'T07: the flag row was overwritten';
  BEGIN
    UPDATE helios_audit_reviews SET note = 'rewritten' WHERE audit_log_id = v_id;
    RAISE EXCEPTION 'T07: a review row was updated';
  EXCEPTION WHEN integrity_constraint_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM helios_audit_reviews WHERE audit_log_id = v_id;
    RAISE EXCEPTION 'T07: a review row was deleted';
  EXCEPTION WHEN integrity_constraint_violation THEN NULL;
  END;
  ASSERT (SELECT record_hash FROM audit_logs WHERE id = v_id) = v_hash, 'T07: the entry''s hash changed';
  ASSERT (SELECT changes_after FROM audit_logs WHERE id = v_id) IS NOT DISTINCT FROM v_after, 'T07: the entry changed';
  BEGIN
    INSERT INTO helios_audit_reviews (audit_log_id, organization_id, flagged, reviewed_at)
    VALUES (gen_random_uuid(), org, true, now());
    RAISE EXCEPTION 'T07: a review of no entry was accepted';
  EXCEPTION WHEN foreign_key_violation OR check_violation THEN NULL;
  END;
  RAISE NOTICE 'T07 passed (reviews never touch the entry)';

  -- T08: an erased person reads "Deleted user", as actor and as target, and
  --      the details of rows that mention them are hidden when read.
  v_by_bo := helios_audit_write(org, 'account', bo, NULL, '198.51.100.7', 'person.update', 'admin',
                                'person', ann::text, 'ann@audit-test.example', NULL, NULL, 'success');
  v_about := helios_audit_write(org, 'account', ann, NULL, NULL, 'person.update', 'admin',
                                'person', bo::text, 'bo@audit-test.example', NULL,
                                '{"note": "asked by BO@audit-test.example"}', 'success');
  ASSERT (SELECT actor_name FROM helios_audit_entries WHERE id = v_by_bo) <> 'Deleted user', 'T08: named before erase';
  PERFORM helios_delete_person(bo, ann, 'left');
  PERFORM helios_erase_person(bo, ann);
  SELECT * INTO r FROM helios_audit_entries WHERE id = v_by_bo;
  ASSERT r.actor_name = 'Deleted user', format('T08: actor_name %s', r.actor_name);
  ASSERT r.actor_email IS NULL, 'T08: the erased actor''s email is still served';
  ASSERT r.actor_ip IS NULL, 'T08: the erased actor''s address is still served';
  SELECT * INTO r FROM helios_audit_entries WHERE id = v_about;
  ASSERT r.target_name = 'Deleted user', 'T08: target still named';
  ASSERT r.changes_after = '{"_redacted": "erased person"}'::jsonb, format('T08: details still served: %s', r.changes_after);
  ASSERT (SELECT changes_after ->> 'note' FROM audit_logs WHERE id = v_about) LIKE 'asked by%', 'T08: the stored row changed';
  ASSERT EXISTS (SELECT 1 FROM helios_erased_people WHERE person_id = bo) AND EXISTS (SELECT 1 FROM helios_erased_names WHERE person_id = bo), 'T08: erasure not recorded';
  RAISE NOTICE 'T08 passed (erased person reads Deleted user)';

  -- T09: the whole chain verifies after the mixed writes above (and the
  --      group functions' rows, and core's person.erase row).
  SELECT ok INTO v_ok FROM verify_audit_logs_chain();
  ASSERT v_ok, 'T09: the chain does not verify';
  RAISE NOTICE 'T09 passed (chain verifies)';

  -- T10: tampering as the owner is caught by verify_audit_logs_chain().
  EXECUTE 'ALTER TABLE audit_logs DISABLE TRIGGER audit_logs_reject_update_delete';
  UPDATE audit_logs SET target_name = 'quietly-rewritten' WHERE id = v_about;
  EXECUTE 'ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_reject_update_delete';
  SELECT ok, first_break_id INTO v_ok, v_break FROM verify_audit_logs_chain();
  ASSERT NOT v_ok AND v_break = v_about, format('T10: break not found at the edited row (%s, %s)', v_ok, v_break);
  RAISE NOTICE 'T10 passed (tampering detected)';
END $$;

ROLLBACK;

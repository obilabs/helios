-- Integration test: the queries behind Signatures > Permissions run on a
-- fresh install and return what the screen shows (migration 120).
--
-- Run via: scripts/test-db.sh signature-permissions
--
-- The PREPARE statements below are the statements
-- backend/src/services/signature-permissions.service.ts sends, word for word,
-- with parameter types left for Postgres to infer the way it does for the
-- application. backend/src/__tests__/signature-permissions.sql.test.ts fails
-- when the service sends a statement that is not in this file, so a changed
-- query has to be brought here and run against a real database.
--
-- Why: the service's unit tests replace the database with a mock, and a mock
-- accepts any text. Only Postgres can say whether a statement runs.
--
-- Self-sufficient: creates its own organisation and people, and rolls back.
--
-- People (organisation a0e00000-0000-4000-8000-000000000001):
--   ...0a1  Ada Admin     admin, active
--   ...0b2  Ben Baker     user, active      granted, changed, revoked below
--   ...0c3  Cy Carter     user, active      never granted
--   ...0d4  Di Dormant    user, not active
--   ...0e5  Ed Erased     user, deleted
--   ...0f6  Flo Fisher    user, active      holds a grant that has expired

\set ON_ERROR_STOP on
\set VERBOSITY terse

BEGIN;

INSERT INTO organizations (id, name, domain)
VALUES ('a0e00000-0000-4000-8000-000000000001', 'Signature permission test', 'signature-permissions-test.invalid');

-- A person and their Helios account share one id. Ada holds the owner role
-- (an administrator); Di's account is suspended (not active); Ed is deleted.
INSERT INTO people (id, organization_id, person_type, email, first_name, last_name, deleted_at)
VALUES
  ('a0e00000-0000-4000-8000-0000000000a1', 'a0e00000-0000-4000-8000-000000000001', 'staff', 'ada@signature-permissions-test.invalid', 'Ada', 'Admin',   NULL),
  ('a0e00000-0000-4000-8000-0000000000b2', 'a0e00000-0000-4000-8000-000000000001', 'staff', 'ben@signature-permissions-test.invalid', 'Ben', 'Baker',   NULL),
  ('a0e00000-0000-4000-8000-0000000000c3', 'a0e00000-0000-4000-8000-000000000001', 'staff', 'cy@signature-permissions-test.invalid',  'Cy',  'Carter',  NULL),
  ('a0e00000-0000-4000-8000-0000000000d4', 'a0e00000-0000-4000-8000-000000000001', 'staff', 'di@signature-permissions-test.invalid',  'Di',  'Dormant', NULL),
  ('a0e00000-0000-4000-8000-0000000000e5', 'a0e00000-0000-4000-8000-000000000001', 'staff', 'ed@signature-permissions-test.invalid',  'Ed',  'Erased',  NOW()),
  ('a0e00000-0000-4000-8000-0000000000f6', 'a0e00000-0000-4000-8000-000000000001', 'staff', 'flo@signature-permissions-test.invalid', 'Flo', 'Fisher',  NULL);

INSERT INTO accounts (id, organization_id, person_id, email, status, suspended_at, suspended_reason)
SELECT id, organization_id, id, email,
       CASE WHEN last_name = 'Dormant' THEN 'suspended' ELSE 'active' END,
       CASE WHEN last_name = 'Dormant' THEN NOW() END,
       CASE WHEN last_name = 'Dormant' THEN 'signature permissions test' END
  FROM people WHERE organization_id = 'a0e00000-0000-4000-8000-000000000001';

INSERT INTO account_roles (account_id, role_id, granted_by)
SELECT 'a0e00000-0000-4000-8000-0000000000a1', r.id, NULL FROM roles r
 WHERE r.organization_id = 'a0e00000-0000-4000-8000-000000000001' AND r.is_built_in AND r.name = 'owner';

-- ===========================================================================
-- The statements the service sends.
-- ===========================================================================

-- getOrganizationPermissions
PREPARE sigperm_list AS
  SELECT
    usp.user_id,
    usp.email,
    usp.first_name,
    usp.last_name,
    ou.role,
    ou.is_active,
    usp.effective_permission,
    usp.explicit_permission,
    usp.granted_by,
    gb.first_name || ' ' || gb.last_name AS granter_name,
    usp.granted_at,
    usp.expires_at,
    sp.notes,
    usp.is_org_admin
  FROM user_signature_permissions usp
  JOIN person_directory ou ON ou.id = usp.user_id
  LEFT JOIN signature_permissions sp
    ON sp.organization_id = usp.organization_id
   AND sp.user_id = usp.user_id
   AND usp.explicit_permission IS NOT NULL
  LEFT JOIN person_directory gb ON gb.id = usp.granted_by
  WHERE usp.organization_id = $1
    AND ou.deleted_at IS NULL
    AND ($2::boolean OR ou.is_active = true)
    AND ($3::text IS NULL OR usp.effective_permission = $3::text)
  ORDER BY
    CASE usp.effective_permission
      WHEN 'admin' THEN 1
      WHEN 'designer' THEN 2
      WHEN 'campaign_manager' THEN 3
      WHEN 'helpdesk' THEN 4
      ELSE 5
    END,
    usp.last_name, usp.first_name;

-- getUserPermission
PREPARE sigperm_user AS
  SELECT
    usp.user_id,
    usp.email,
    usp.first_name,
    usp.last_name,
    ou.role,
    ou.is_active,
    usp.effective_permission,
    usp.explicit_permission,
    usp.granted_by,
    gb.first_name || ' ' || gb.last_name AS granter_name,
    usp.granted_at,
    usp.expires_at,
    sp.notes,
    usp.is_org_admin
  FROM user_signature_permissions usp
  JOIN person_directory ou ON ou.id = usp.user_id
  LEFT JOIN signature_permissions sp
    ON sp.organization_id = usp.organization_id
   AND sp.user_id = usp.user_id
   AND usp.explicit_permission IS NOT NULL
  LEFT JOIN person_directory gb ON gb.id = usp.granted_by
  WHERE usp.organization_id = $1
    AND ou.deleted_at IS NULL
    AND usp.user_id = $2;

-- getPermissionStats
PREPARE sigperm_stats AS
  SELECT
    COUNT(*) AS total,
    COUNT(*) FILTER (WHERE usp.is_org_admin) AS org_admins,
    COUNT(*) FILTER (WHERE usp.explicit_permission IS NOT NULL) AS with_explicit,
    COUNT(*) FILTER (WHERE usp.effective_permission = 'admin') AS level_admin,
    COUNT(*) FILTER (WHERE usp.effective_permission = 'designer') AS level_designer,
    COUNT(*) FILTER (WHERE usp.effective_permission = 'campaign_manager') AS level_campaign_manager,
    COUNT(*) FILTER (WHERE usp.effective_permission = 'helpdesk') AS level_helpdesk,
    COUNT(*) FILTER (WHERE usp.effective_permission = 'viewer') AS level_viewer
  FROM user_signature_permissions usp
  JOIN person_directory ou ON ou.id = usp.user_id
  WHERE usp.organization_id = $1
    AND ou.is_active = true
    AND ou.deleted_at IS NULL;

-- getEffectivePermissionLevel
PREPARE sigperm_level AS
  SELECT get_user_signature_permission_level($1) AS level;

-- hasPermission
PREPARE sigperm_has AS
  SELECT user_has_signature_permission($1, $2) AS has_permission;

-- grantPermission: the person exists in this organisation
PREPARE sigperm_grant_check AS
  SELECT id, role FROM person_directory
  WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL;

-- grantPermission
PREPARE sigperm_grant AS
  INSERT INTO signature_permissions (
    organization_id, user_id, permission_level,
    granted_by, expires_at, notes
  )
  VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (organization_id, user_id)
  DO UPDATE SET
    permission_level = EXCLUDED.permission_level,
    granted_by = EXCLUDED.granted_by,
    granted_at = NOW(),
    expires_at = EXCLUDED.expires_at,
    is_active = true,
    notes = COALESCE(EXCLUDED.notes, signature_permissions.notes),
    updated_at = NOW()
  RETURNING *;

-- revokePermission
PREPARE sigperm_revoke AS
  DELETE FROM signature_permissions
  WHERE organization_id = $1 AND user_id = $2
  RETURNING id;

-- getAuditLog, whole organisation
PREPARE sigperm_audit_count AS
  SELECT COUNT(*) as count
  FROM signature_permission_audit spa
  WHERE spa.organization_id = $1;

PREPARE sigperm_audit AS
  SELECT
    spa.*,
    pb.first_name || ' ' || pb.last_name AS performer_name,
    pb.email AS performer_email
  FROM signature_permission_audit spa
  LEFT JOIN person_directory pb ON pb.id = spa.performed_by
  WHERE spa.organization_id = $1
  ORDER BY spa.created_at DESC LIMIT $2 OFFSET $3;

-- getAuditLog, one person
PREPARE sigperm_audit_user_count AS
  SELECT COUNT(*) as count
  FROM signature_permission_audit spa
  WHERE spa.organization_id = $1
  AND spa.target_user_id = $2;

PREPARE sigperm_audit_user AS
  SELECT
    spa.*,
    pb.first_name || ' ' || pb.last_name AS performer_name,
    pb.email AS performer_email
  FROM signature_permission_audit spa
  LEFT JOIN person_directory pb ON pb.id = spa.performed_by
  WHERE spa.organization_id = $1
  AND spa.target_user_id = $2
  ORDER BY spa.created_at DESC LIMIT $3 OFFSET $4;

-- ===========================================================================
-- T01: before anyone is granted a level, the list shows the active, undeleted
--      people: the admin first, then everyone else as viewer, by name.
-- ===========================================================================
CREATE TEMP TABLE t01 ON COMMIT DROP AS
  EXECUTE sigperm_list('a0e00000-0000-4000-8000-000000000001', false, NULL);

DO $$
DECLARE
  v_names text[];
  v_row   record;
BEGIN
  -- A new table is filled in the order the query returned its rows.
  SELECT array_agg(last_name::text ORDER BY ctid) INTO v_names FROM t01;
  ASSERT v_names = ARRAY['Admin', 'Baker', 'Carter', 'Fisher'],
    format('T01: expected Admin, Baker, Carter, Fisher in that order, got %s', v_names);

  SELECT * INTO v_row FROM t01 WHERE last_name = 'Admin';
  ASSERT v_row.effective_permission = 'admin' AND v_row.is_org_admin AND v_row.explicit_permission IS NULL,
    'T01: the organisation admin should hold admin through their role, with no grant';
  ASSERT v_row.role = 'admin' AND v_row.is_active, 'T01: role and is_active should come back for the admin';

  SELECT * INTO v_row FROM t01 WHERE last_name = 'Baker';
  ASSERT v_row.effective_permission = 'viewer' AND NOT v_row.is_org_admin
     AND v_row.explicit_permission IS NULL AND v_row.granted_at IS NULL AND v_row.granter_name IS NULL,
    'T01: a person with no grant should be a viewer with nothing granted';
END $$;

-- ===========================================================================
-- T02: asking for people who are not active adds them. A deleted person is
--      never listed.
-- ===========================================================================
CREATE TEMP TABLE t02 ON COMMIT DROP AS
  EXECUTE sigperm_list('a0e00000-0000-4000-8000-000000000001', true, NULL);

DO $$
DECLARE
  v_names text[];
BEGIN
  SELECT array_agg(last_name::text ORDER BY ctid) INTO v_names FROM t02;
  ASSERT v_names = ARRAY['Admin', 'Baker', 'Carter', 'Dormant', 'Fisher'],
    format('T02: expected the inactive person as well and no deleted person, got %s', v_names);
  ASSERT (SELECT NOT is_active FROM t02 WHERE last_name = 'Dormant'), 'T02: Dormant should come back as not active';
END $$;

-- ===========================================================================
-- T03: the counts cover the same people as the default list.
-- ===========================================================================
CREATE TEMP TABLE t03 ON COMMIT DROP AS
  EXECUTE sigperm_stats('a0e00000-0000-4000-8000-000000000001');

DO $$
DECLARE
  v record;
BEGIN
  SELECT * INTO v FROM t03;
  ASSERT v.total = 4,          format('T03: expected 4 people, got %s', v.total);
  ASSERT v.org_admins = 1,     format('T03: expected 1 organisation admin, got %s', v.org_admins);
  ASSERT v.with_explicit = 0,  format('T03: expected no grants yet, got %s', v.with_explicit);
  ASSERT v.level_admin = 1 AND v.level_viewer = 3
     AND v.level_designer = 0 AND v.level_campaign_manager = 0 AND v.level_helpdesk = 0,
    'T03: expected 1 admin and 3 viewers';
END $$;

-- ===========================================================================
-- T04: granting a level. The list, the single-person read, the level
--      functions, the level filter, the counts and the history all show it.
-- ===========================================================================
CREATE TEMP TABLE t04_check ON COMMIT DROP AS
  EXECUTE sigperm_grant_check('a0e00000-0000-4000-8000-0000000000b2', 'a0e00000-0000-4000-8000-000000000001');
CREATE TEMP TABLE t04_check_deleted ON COMMIT DROP AS
  EXECUTE sigperm_grant_check('a0e00000-0000-4000-8000-0000000000e5', 'a0e00000-0000-4000-8000-000000000001');

EXECUTE sigperm_grant(
  'a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2', 'designer',
  'a0e00000-0000-4000-8000-0000000000a1', NULL, 'Runs the template refresh');

CREATE TEMP TABLE t04_list ON COMMIT DROP AS
  EXECUTE sigperm_list('a0e00000-0000-4000-8000-000000000001', false, NULL);
CREATE TEMP TABLE t04_user ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2');
CREATE TEMP TABLE t04_designers ON COMMIT DROP AS
  EXECUTE sigperm_list('a0e00000-0000-4000-8000-000000000001', false, 'designer');
CREATE TEMP TABLE t04_stats ON COMMIT DROP AS
  EXECUTE sigperm_stats('a0e00000-0000-4000-8000-000000000001');
CREATE TEMP TABLE t04_level ON COMMIT DROP AS
  EXECUTE sigperm_level('a0e00000-0000-4000-8000-0000000000b2');
CREATE TEMP TABLE t04_has_designer ON COMMIT DROP AS
  EXECUTE sigperm_has('a0e00000-0000-4000-8000-0000000000b2', 'designer');
CREATE TEMP TABLE t04_has_campaigns ON COMMIT DROP AS
  EXECUTE sigperm_has('a0e00000-0000-4000-8000-0000000000b2', 'campaign_manager');
CREATE TEMP TABLE t04_audit_count ON COMMIT DROP AS
  EXECUTE sigperm_audit_count('a0e00000-0000-4000-8000-000000000001');
CREATE TEMP TABLE t04_audit ON COMMIT DROP AS
  EXECUTE sigperm_audit('a0e00000-0000-4000-8000-000000000001', 50, 0);

DO $$
DECLARE
  v_names text[];
  v       record;
BEGIN
  ASSERT (SELECT COUNT(*) FROM t04_check) = 1,         'T04: the person to be granted should be found';
  ASSERT (SELECT COUNT(*) FROM t04_check_deleted) = 0, 'T04: a deleted person should not be found';

  SELECT array_agg(last_name::text ORDER BY ctid) INTO v_names FROM t04_list;
  ASSERT v_names = ARRAY['Admin', 'Baker', 'Carter', 'Fisher'],
    format('T04: expected the designer straight after the admin, got %s', v_names);

  SELECT * INTO v FROM t04_list WHERE last_name = 'Baker';
  ASSERT v.effective_permission = 'designer' AND v.explicit_permission = 'designer',
    format('T04: expected designer in the list, got %s / %s', v.effective_permission, v.explicit_permission);
  ASSERT v.granted_by = 'a0e00000-0000-4000-8000-0000000000a1' AND v.granter_name = 'Ada Admin',
    format('T04: expected the grant to name who made it, got %s', v.granter_name);
  ASSERT v.granted_at IS NOT NULL AND v.expires_at IS NULL, 'T04: expected a grant date and no expiry';
  ASSERT v.notes = 'Runs the template refresh', format('T04: expected the note back, got %s', v.notes);

  ASSERT (SELECT COUNT(*) FROM t04_user) = 1, 'T04: the single-person read should return one row';
  ASSERT (SELECT effective_permission = 'designer' AND notes = 'Runs the template refresh' FROM t04_user),
    'T04: the single-person read should show the grant';

  ASSERT (SELECT array_agg(last_name::text) FROM t04_designers) = ARRAY['Baker'],
    'T04: filtering on designer should return only the designer';

  SELECT * INTO v FROM t04_stats;
  ASSERT v.total = 4 AND v.with_explicit = 1 AND v.level_designer = 1 AND v.level_viewer = 2 AND v.level_admin = 1,
    format('T04: counts after one grant are wrong: total=%s explicit=%s designer=%s viewer=%s',
           v.total, v.with_explicit, v.level_designer, v.level_viewer);

  ASSERT (SELECT level FROM t04_level) = 'designer',  'T04: the level function should say designer';
  ASSERT (SELECT has_permission FROM t04_has_designer),      'T04: a designer should pass a designer check';
  ASSERT NOT (SELECT has_permission FROM t04_has_campaigns), 'T04: a designer should not pass a campaign manager check';

  ASSERT (SELECT count FROM t04_audit_count) = 1, 'T04: expected one history entry';
  SELECT * INTO v FROM t04_audit;
  ASSERT v.action = 'grant' AND v.old_permission_level IS NULL AND v.new_permission_level = 'designer'
     AND v.target_user_id = 'a0e00000-0000-4000-8000-0000000000b2',
    'T04: the history entry should record the grant';
  ASSERT v.performer_name = 'Ada Admin' AND v.performer_email = 'ada@signature-permissions-test.invalid',
    format('T04: the history entry should name who made the grant, got %s', v.performer_name);
END $$;

-- ===========================================================================
-- T05: granting again changes the level in place. One row per person, the
--      grant date moves to the change, and a grant that had been switched
--      off counts again.
-- ===========================================================================
UPDATE signature_permissions
   SET is_active = false, granted_at = NOW() - INTERVAL '30 days'
 WHERE user_id = 'a0e00000-0000-4000-8000-0000000000b2';

CREATE TEMP TABLE t05_inactive_level ON COMMIT DROP AS
  EXECUTE sigperm_level('a0e00000-0000-4000-8000-0000000000b2');
CREATE TEMP TABLE t05_inactive_user ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2');

EXECUTE sigperm_grant(
  'a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2', 'campaign_manager',
  'a0e00000-0000-4000-8000-0000000000a1', NULL, NULL);

CREATE TEMP TABLE t05_user ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2');
CREATE TEMP TABLE t05_audit_user_count ON COMMIT DROP AS
  EXECUTE sigperm_audit_user_count('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2');
CREATE TEMP TABLE t05_audit_user ON COMMIT DROP AS
  EXECUTE sigperm_audit_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2', 50, 0);

DO $$
DECLARE
  v record;
BEGIN
  ASSERT (SELECT level FROM t05_inactive_level) = 'viewer', 'T05: a grant that is switched off should not count';
  ASSERT (SELECT effective_permission = 'viewer' AND explicit_permission IS NULL AND notes IS NULL FROM t05_inactive_user),
    'T05: the screen should agree that a switched-off grant does not count';

  ASSERT (SELECT COUNT(*) FROM signature_permissions
           WHERE user_id = 'a0e00000-0000-4000-8000-0000000000b2') = 1,
    'T05: granting again should change the existing row, not add one';

  SELECT * INTO v FROM t05_user;
  ASSERT v.effective_permission = 'campaign_manager' AND v.explicit_permission = 'campaign_manager',
    format('T05: expected campaign_manager, got %s / %s', v.effective_permission, v.explicit_permission);
  ASSERT v.granted_at = NOW(), format('T05: the grant date should move to the change, got %s', v.granted_at);
  ASSERT v.notes = 'Runs the template refresh', 'T05: a change with no note should keep the earlier note';

  ASSERT (SELECT count FROM t05_audit_user_count) = 2, 'T05: expected two history entries for this person';
  ASSERT (SELECT COUNT(*) FROM t05_audit_user
           WHERE action = 'update' AND old_permission_level = 'designer'
             AND new_permission_level = 'campaign_manager') = 1,
    'T05: the history should record the change from designer to campaign_manager';
END $$;

-- ===========================================================================
-- T06: expiry. A grant whose expiry has passed counts as no grant; one that
--      has not yet expired counts.
-- ===========================================================================
EXECUTE sigperm_grant(
  'a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000f6', 'helpdesk',
  'a0e00000-0000-4000-8000-0000000000a1', NOW() - INTERVAL '1 day', NULL);

CREATE TEMP TABLE t06_expired_user ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000f6');
CREATE TEMP TABLE t06_expired_level ON COMMIT DROP AS
  EXECUTE sigperm_level('a0e00000-0000-4000-8000-0000000000f6');
CREATE TEMP TABLE t06_expired_stats ON COMMIT DROP AS
  EXECUTE sigperm_stats('a0e00000-0000-4000-8000-000000000001');

EXECUTE sigperm_grant(
  'a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000f6', 'helpdesk',
  'a0e00000-0000-4000-8000-0000000000a1', NOW() + INTERVAL '1 day', NULL);

CREATE TEMP TABLE t06_current_user ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000f6');
CREATE TEMP TABLE t06_current_level ON COMMIT DROP AS
  EXECUTE sigperm_level('a0e00000-0000-4000-8000-0000000000f6');

DO $$
BEGIN
  ASSERT (SELECT effective_permission = 'viewer' AND explicit_permission IS NULL FROM t06_expired_user),
    'T06: an expired grant should show as viewer with no grant';
  ASSERT (SELECT level FROM t06_expired_level) = 'viewer', 'T06: the level function should ignore an expired grant';
  ASSERT (SELECT with_explicit = 1 AND level_helpdesk = 0 FROM t06_expired_stats),
    'T06: an expired grant should not be counted';

  ASSERT (SELECT effective_permission = 'helpdesk' AND explicit_permission = 'helpdesk'
             AND expires_at = NOW() + INTERVAL '1 day' FROM t06_current_user),
    'T06: a grant that has not expired should show with its expiry';
  ASSERT (SELECT level FROM t06_current_level) = 'helpdesk', 'T06: the level function should honour an unexpired grant';
END $$;

-- ===========================================================================
-- T07: removing a grant returns the person to viewer and is recorded.
-- ===========================================================================
EXECUTE sigperm_revoke('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2');

CREATE TEMP TABLE t07_user ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2');
CREATE TEMP TABLE t07_level ON COMMIT DROP AS
  EXECUTE sigperm_level('a0e00000-0000-4000-8000-0000000000b2');
CREATE TEMP TABLE t07_audit_user ON COMMIT DROP AS
  EXECUTE sigperm_audit_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000b2', 50, 0);

DO $$
BEGIN
  ASSERT (SELECT COUNT(*) FROM signature_permissions
           WHERE user_id = 'a0e00000-0000-4000-8000-0000000000b2') = 0,
    'T07: the grant should be gone';
  ASSERT (SELECT effective_permission = 'viewer' AND explicit_permission IS NULL
             AND granted_at IS NULL AND notes IS NULL FROM t07_user),
    'T07: the person should be back to viewer with nothing granted';
  ASSERT (SELECT level FROM t07_level) = 'viewer', 'T07: the level function should say viewer';
  ASSERT (SELECT COUNT(*) FROM t07_audit_user
           WHERE action = 'revoke' AND old_permission_level = 'campaign_manager'
             AND new_permission_level IS NULL) = 1,
    'T07: the history should record the removal';
END $$;

-- ===========================================================================
-- T08: the single-person read stays inside the organisation and leaves out a
--      deleted person.
-- ===========================================================================
CREATE TEMP TABLE t08_deleted ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-000000000001', 'a0e00000-0000-4000-8000-0000000000e5');
CREATE TEMP TABLE t08_other_org ON COMMIT DROP AS
  EXECUTE sigperm_user('a0e00000-0000-4000-8000-0000000000ff', 'a0e00000-0000-4000-8000-0000000000b2');

DO $$
BEGIN
  ASSERT (SELECT COUNT(*) FROM t08_deleted) = 0,   'T08: a deleted person should not be returned';
  ASSERT (SELECT COUNT(*) FROM t08_other_org) = 0, 'T08: a person should not be returned for another organisation';
  RAISE NOTICE 'signature-permissions: all cases passed';
END $$;

ROLLBACK;

DEALLOCATE ALL;

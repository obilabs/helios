-- Integration test: the signature tracking retention job removes the events
-- that are older than the retention period, for the organisation it is asked
-- about, and nothing else.
--
-- Run via: scripts/test-db.sh tracking-retention
--
-- The PREPARE statements below are the statements
-- backend/src/jobs/tracking-retention.job.ts sends, word for word, with
-- parameter types left for Postgres to infer the way it does for the
-- application. backend/src/__tests__/tracking-retention.job.test.ts fails when
-- the job sends a statement that is not in this file.
--
-- signature_tracking_events has no organization_id. An event belongs to the
-- organisation of the person whose signature was opened (user_id).
--
-- Self-sufficient: creates its own organisations, people, campaigns and
-- events, and rolls back.
--
-- Organisation A (b0e00000-0000-4000-8000-000000000001), events by age in days:
--   ...0a1  Ann Archer            200, 120, 91, 89, 1
--   ...0a2  Abe Alder (deleted)   100
-- Organisation B (b0e00000-0000-4000-8000-000000000002):
--   ...0b1  Bea Brook             300, 95, 1

\set ON_ERROR_STOP on
\set VERBOSITY terse

BEGIN;

INSERT INTO organizations (id, name, domain)
VALUES
  ('b0e00000-0000-4000-8000-000000000001', 'Tracking retention test A', 'tracking-retention-a.invalid'),
  ('b0e00000-0000-4000-8000-000000000002', 'Tracking retention test B', 'tracking-retention-b.invalid');

INSERT INTO organization_users (id, organization_id, email, first_name, last_name, role, deleted_at)
VALUES
  ('b0e00000-0000-4000-8000-0000000000a1', 'b0e00000-0000-4000-8000-000000000001', 'ann@tracking-retention-a.invalid', 'Ann', 'Archer', 'user', NULL),
  ('b0e00000-0000-4000-8000-0000000000a2', 'b0e00000-0000-4000-8000-000000000001', 'abe@tracking-retention-a.invalid', 'Abe', 'Alder',  'user', NOW()),
  ('b0e00000-0000-4000-8000-0000000000b1', 'b0e00000-0000-4000-8000-000000000002', 'bea@tracking-retention-b.invalid', 'Bea', 'Brook',  'user', NULL);

INSERT INTO signature_templates (id, organization_id, name, html_content)
VALUES
  ('b0e00000-0000-4000-8000-0000000000c1', 'b0e00000-0000-4000-8000-000000000001', 'Retention test template A', '<p>A</p>'),
  ('b0e00000-0000-4000-8000-0000000000c2', 'b0e00000-0000-4000-8000-000000000002', 'Retention test template B', '<p>B</p>');

INSERT INTO signature_campaigns (id, organization_id, name, template_id, start_date, end_date)
VALUES
  ('b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-000000000001', 'Retention test campaign A',
   'b0e00000-0000-4000-8000-0000000000c1', NOW() - INTERVAL '400 days', NOW() + INTERVAL '30 days'),
  ('b0e00000-0000-4000-8000-0000000000d2', 'b0e00000-0000-4000-8000-000000000002', 'Retention test campaign B',
   'b0e00000-0000-4000-8000-0000000000c2', NOW() - INTERVAL '400 days', NOW() + INTERVAL '30 days');

INSERT INTO signature_tracking_pixels (id, campaign_id, user_id, pixel_token)
VALUES
  ('b0e00000-0000-4000-8000-0000000000e1', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a1', 'retention-test-pixel-a1'),
  ('b0e00000-0000-4000-8000-0000000000e2', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a2', 'retention-test-pixel-a2'),
  ('b0e00000-0000-4000-8000-0000000000e3', 'b0e00000-0000-4000-8000-0000000000d2', 'b0e00000-0000-4000-8000-0000000000b1', 'retention-test-pixel-b1');

INSERT INTO signature_tracking_events (pixel_id, campaign_id, user_id, "timestamp")
VALUES
  ('b0e00000-0000-4000-8000-0000000000e1', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a1', NOW() - INTERVAL '200 days'),
  ('b0e00000-0000-4000-8000-0000000000e1', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a1', NOW() - INTERVAL '120 days'),
  ('b0e00000-0000-4000-8000-0000000000e1', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a1', NOW() - INTERVAL '91 days'),
  ('b0e00000-0000-4000-8000-0000000000e1', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a1', NOW() - INTERVAL '89 days'),
  ('b0e00000-0000-4000-8000-0000000000e1', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a1', NOW() - INTERVAL '1 day'),
  ('b0e00000-0000-4000-8000-0000000000e2', 'b0e00000-0000-4000-8000-0000000000d1', 'b0e00000-0000-4000-8000-0000000000a2', NOW() - INTERVAL '100 days'),
  ('b0e00000-0000-4000-8000-0000000000e3', 'b0e00000-0000-4000-8000-0000000000d2', 'b0e00000-0000-4000-8000-0000000000b1', NOW() - INTERVAL '300 days'),
  ('b0e00000-0000-4000-8000-0000000000e3', 'b0e00000-0000-4000-8000-0000000000d2', 'b0e00000-0000-4000-8000-0000000000b1', NOW() - INTERVAL '95 days'),
  ('b0e00000-0000-4000-8000-0000000000e3', 'b0e00000-0000-4000-8000-0000000000d2', 'b0e00000-0000-4000-8000-0000000000b1', NOW() - INTERVAL '1 day');

-- ===========================================================================
-- The statements the job sends.
-- ===========================================================================

-- every organisation, and one organisation
PREPARE retention_orgs AS
  SELECT id, name FROM organizations;

PREPARE retention_org AS
  SELECT id, name FROM organizations WHERE id = $1;

-- the retention setting
PREPARE retention_setting AS
  SELECT value FROM organization_settings
  WHERE organization_id = $1 AND key = 'tracking_retention_days';

-- one batch of the purge
PREPARE retention_purge AS
  DELETE FROM signature_tracking_events
  WHERE id IN (
    SELECT ste.id
    FROM signature_tracking_events ste
    JOIN organization_users ou ON ou.id = ste.user_id
    WHERE ou.organization_id = $1
      AND ste.timestamp < $2
    LIMIT $3
  )
  RETURNING id;

-- how many events are waiting to be purged
PREPARE retention_pending AS
  SELECT COUNT(*)::integer AS count
  FROM signature_tracking_events ste
  JOIN organization_users ou ON ou.id = ste.user_id
  WHERE ou.organization_id = $1
    AND ste.timestamp < $2;

-- ===========================================================================
-- T01: the job finds the organisations, an organisation with no setting has
--      no row (the job then uses 90 days), and the pending count is per
--      organisation: 4 for A (a deleted person's events included), 2 for B.
-- ===========================================================================
CREATE TEMP TABLE t01_orgs ON COMMIT DROP AS
  EXECUTE retention_orgs;
CREATE TEMP TABLE t01_org ON COMMIT DROP AS
  EXECUTE retention_org('b0e00000-0000-4000-8000-000000000001');
CREATE TEMP TABLE t01_setting ON COMMIT DROP AS
  EXECUTE retention_setting('b0e00000-0000-4000-8000-000000000001');
CREATE TEMP TABLE t01_pending_a ON COMMIT DROP AS
  EXECUTE retention_pending('b0e00000-0000-4000-8000-000000000001', NOW() - INTERVAL '90 days');
CREATE TEMP TABLE t01_pending_b ON COMMIT DROP AS
  EXECUTE retention_pending('b0e00000-0000-4000-8000-000000000002', NOW() - INTERVAL '90 days');

DO $$
BEGIN
  ASSERT (SELECT COUNT(*) FROM t01_orgs
           WHERE id IN ('b0e00000-0000-4000-8000-000000000001', 'b0e00000-0000-4000-8000-000000000002')) = 2,
    'T01: both organisations should be listed';
  ASSERT (SELECT name FROM t01_org) = 'Tracking retention test A', 'T01: one organisation should be found by id';
  ASSERT (SELECT COUNT(*) FROM t01_setting) = 0, 'T01: no retention setting has been saved yet';
  ASSERT (SELECT count FROM t01_pending_a) = 4,
    format('T01: expected 4 events past 90 days for organisation A, got %s', (SELECT count FROM t01_pending_a));
  ASSERT (SELECT count FROM t01_pending_b) = 2,
    format('T01: expected 2 events past 90 days for organisation B, got %s', (SELECT count FROM t01_pending_b));
END $$;

-- ===========================================================================
-- T02: a batch removes no more than its size; batches continue until none
--      are left. Newer events and the other organisation's events stay.
-- ===========================================================================
EXECUTE retention_purge('b0e00000-0000-4000-8000-000000000001', NOW() - INTERVAL '90 days', 3);

CREATE TEMP TABLE t02_after_first ON COMMIT DROP AS
  EXECUTE retention_pending('b0e00000-0000-4000-8000-000000000001', NOW() - INTERVAL '90 days');

EXECUTE retention_purge('b0e00000-0000-4000-8000-000000000001', NOW() - INTERVAL '90 days', 3);

CREATE TEMP TABLE t02_after_second ON COMMIT DROP AS
  EXECUTE retention_pending('b0e00000-0000-4000-8000-000000000001', NOW() - INTERVAL '90 days');
CREATE TEMP TABLE t02_pending_b ON COMMIT DROP AS
  EXECUTE retention_pending('b0e00000-0000-4000-8000-000000000002', NOW() - INTERVAL '90 days');

DO $$
BEGIN
  ASSERT (SELECT count FROM t02_after_first) = 1,
    format('T02: a batch of 3 should leave 1 of 4, left %s', (SELECT count FROM t02_after_first));
  ASSERT (SELECT count FROM t02_after_second) = 0,
    format('T02: the second batch should leave none, left %s', (SELECT count FROM t02_after_second));

  ASSERT (SELECT COUNT(*) FROM signature_tracking_events
           WHERE user_id IN ('b0e00000-0000-4000-8000-0000000000a1', 'b0e00000-0000-4000-8000-0000000000a2')) = 2,
    'T02: organisation A should keep its two events from inside the period';
  ASSERT (SELECT COUNT(*) FROM signature_tracking_events
           WHERE user_id = 'b0e00000-0000-4000-8000-0000000000a1'
             AND "timestamp" > NOW() - INTERVAL '90 days') = 2,
    'T02: the events kept should be the ones of 89 days and 1 day';

  ASSERT (SELECT count FROM t02_pending_b) = 2, 'T02: organisation B''s old events should not be touched';
  ASSERT (SELECT COUNT(*) FROM signature_tracking_events
           WHERE user_id = 'b0e00000-0000-4000-8000-0000000000b1') = 3,
    'T02: organisation B should still have all 3 of its events';
END $$;

-- ===========================================================================
-- T03: a saved retention setting is read back, and the shorter period removes
--      what it covers.
-- ===========================================================================
INSERT INTO organization_settings (organization_id, key, value)
VALUES ('b0e00000-0000-4000-8000-000000000001', 'tracking_retention_days', '30');

CREATE TEMP TABLE t03_setting ON COMMIT DROP AS
  EXECUTE retention_setting('b0e00000-0000-4000-8000-000000000001');
CREATE TEMP TABLE t03_pending ON COMMIT DROP AS
  EXECUTE retention_pending('b0e00000-0000-4000-8000-000000000001', NOW() - INTERVAL '30 days');

EXECUTE retention_purge('b0e00000-0000-4000-8000-000000000001', NOW() - INTERVAL '30 days', 1000);

DO $$
BEGIN
  ASSERT (SELECT value FROM t03_setting) = '30', 'T03: the saved retention setting should be read back';
  ASSERT (SELECT count FROM t03_pending) = 1, 'T03: one event is older than 30 days';
  ASSERT (SELECT COUNT(*) FROM signature_tracking_events
           WHERE user_id IN ('b0e00000-0000-4000-8000-0000000000a1', 'b0e00000-0000-4000-8000-0000000000a2')) = 1,
    'T03: organisation A should keep only its event from yesterday';
  RAISE NOTICE 'tracking-retention: all cases passed';
END $$;

ROLLBACK;

DEALLOCATE ALL;

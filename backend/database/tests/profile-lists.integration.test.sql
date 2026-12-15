-- Integration test: the three Add actions on My Profile > Fun Facts &
-- Interests run on an install with the @obilabs/core SQL and init.sql applied
-- (migration 129, now part of init.sql).
--
-- Run via: scripts/test-db.sh profile-lists
--
-- The PREPARE statements below are the statements
-- backend/src/routes/me.routes.ts sends, word for word.
-- backend/src/__tests__/profile-lists.sql.test.ts fails when the route sends a
-- statement that is not in this file, so a changed query has to be brought
-- here and run against a real database.
--
-- Why: the route's unit tests replace the database with a mock, and a mock
-- accepts any text. Each of these three statements was refused by Postgres on
-- every call (a NOT NULL column the route never wrote; ON CONFLICT targets
-- with no unique index behind them) while every unit test passed.
--
-- Self-sufficient: creates its own organisation and person, and rolls back.

\set ON_ERROR_STOP on
\set VERBOSITY terse

BEGIN;

INSERT INTO organizations (id, name, domain)
VALUES ('a0e00000-0000-4000-8000-000000000129', 'Profile lists test', 'profile-lists-test.invalid');

INSERT INTO people (id, organization_id, person_type, email, first_name, last_name)
VALUES ('a0e00000-0000-4000-8000-0000000129a1', 'a0e00000-0000-4000-8000-000000000129', 'staff', 'pat@profile-lists-test.invalid', 'Pat', 'Lee');

-- ===========================================================================
-- The statements the route sends.
-- ===========================================================================

-- POST /me/fun-facts
PREPARE profile_add_fun_fact AS
  INSERT INTO user_fun_facts (user_id, emoji, content, display_order)
       VALUES ($1, $2, $3, $4)
       RETURNING id, emoji, content, display_order;

-- POST /me/interests
PREPARE profile_add_interest AS
  INSERT INTO user_interests (user_id, interest, category)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, interest) DO NOTHING
       RETURNING id, interest, category;

-- POST /me/expertise
PREPARE profile_add_expertise AS
  INSERT INTO user_expertise_topics (user_id, topic, skill_level)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, topic) DO NOTHING
       RETURNING id, topic, skill_level;

-- ===========================================================================
-- They run, and a repeat is a no-op rather than a second row.
-- ===========================================================================

EXECUTE profile_add_fun_fact('a0e00000-0000-4000-8000-0000000129a1', NULL, 'Keeps bees', 0);
EXECUTE profile_add_interest('a0e00000-0000-4000-8000-0000000129a1', 'cycling', NULL);
EXECUTE profile_add_interest('a0e00000-0000-4000-8000-0000000129a1', 'cycling', NULL);
EXECUTE profile_add_expertise('a0e00000-0000-4000-8000-0000000129a1', 'postgres', NULL);
EXECUTE profile_add_expertise('a0e00000-0000-4000-8000-0000000129a1', 'postgres', NULL);

DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM user_fun_facts WHERE user_id = 'a0e00000-0000-4000-8000-0000000129a1' AND content = 'Keeps bees';
  ASSERT n = 1, format('fun fact: expected 1 row, found %s', n);
  SELECT count(*) INTO n FROM user_interests WHERE user_id = 'a0e00000-0000-4000-8000-0000000129a1';
  ASSERT n = 1, format('interest added twice: expected 1 row, found %s', n);
  SELECT count(*) INTO n FROM user_expertise_topics WHERE user_id = 'a0e00000-0000-4000-8000-0000000129a1';
  ASSERT n = 1, format('expertise topic added twice: expected 1 row, found %s', n);
END $$;

ROLLBACK;

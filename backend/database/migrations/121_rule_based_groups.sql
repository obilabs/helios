-- 121_rule_based_groups.sql
--
-- Rule-based (dynamic) group membership: a Helios group whose members are the
-- people matching its rules (department, location, job title, reports to, org
-- unit, ...), kept up to date when the rules are applied. The service and
-- routes use these columns (services/dynamic-group.service.ts,
-- routes/access-groups.routes.ts).
--
-- The install schema has a dynamic_group_rules table with a different shape
-- (group_id pointing at user_groups, rule_type, field_name) that no code reads
-- or writes. This adds what the rule code needs:
--   - access_groups: membership_type, rule_logic, refresh_interval,
--     last_rule_evaluation; is_system (also used by email forwarding groups);
--   - dynamic_group_rules: access_group_id, field, case_sensitive,
--     include_nested, created_by; the old columns become optional;
--   - access_group_members: membership_source, rule_matched_at.
--
-- field and operator are limited to the known values: the rule field names a
-- column of organization_users.
--
-- Additive only, idempotent. Existing groups stay static (manual membership).

ALTER TABLE access_groups
    ADD COLUMN IF NOT EXISTS membership_type VARCHAR(20) NOT NULL DEFAULT 'static',
    ADD COLUMN IF NOT EXISTS rule_logic VARCHAR(10) NOT NULL DEFAULT 'AND',
    ADD COLUMN IF NOT EXISTS refresh_interval INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_rule_evaluation TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE access_group_members
    ADD COLUMN IF NOT EXISTS membership_source VARCHAR(20) NOT NULL DEFAULT 'manual',
    ADD COLUMN IF NOT EXISTS rule_matched_at TIMESTAMPTZ;

ALTER TABLE dynamic_group_rules
    ADD COLUMN IF NOT EXISTS access_group_id UUID REFERENCES access_groups(id) ON DELETE CASCADE,
    ADD COLUMN IF NOT EXISTS field VARCHAR(50),
    ADD COLUMN IF NOT EXISTS case_sensitive BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS include_nested BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES organization_users(id) ON DELETE SET NULL;

ALTER TABLE dynamic_group_rules ALTER COLUMN group_id DROP NOT NULL;
ALTER TABLE dynamic_group_rules ALTER COLUMN rule_type DROP NOT NULL;
ALTER TABLE dynamic_group_rules ALTER COLUMN field_name DROP NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'access_groups_membership_type_check') THEN
        ALTER TABLE access_groups ADD CONSTRAINT access_groups_membership_type_check
            CHECK (membership_type IN ('static', 'dynamic'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'access_groups_rule_logic_check') THEN
        ALTER TABLE access_groups ADD CONSTRAINT access_groups_rule_logic_check
            CHECK (rule_logic IN ('AND', 'OR'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'access_group_members_membership_source_check') THEN
        ALTER TABLE access_group_members ADD CONSTRAINT access_group_members_membership_source_check
            CHECK (membership_source IN ('manual', 'dynamic', 'sync'));
    END IF;
    -- NOT VALID: rows in the old shape have no field; new and changed rows are checked.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dynamic_group_rules_field_check') THEN
        ALTER TABLE dynamic_group_rules ADD CONSTRAINT dynamic_group_rules_field_check
            CHECK (field IS NULL OR field IN (
                'department', 'department_id', 'location', 'location_id', 'job_title',
                'reports_to', 'manager_id', 'org_unit_path', 'employee_type', 'user_type',
                'cost_center', 'email'
            )) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dynamic_group_rules_operator_check') THEN
        ALTER TABLE dynamic_group_rules ADD CONSTRAINT dynamic_group_rules_operator_check
            CHECK (operator IN (
                'equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with',
                'regex', 'in_list', 'not_in_list', 'is_empty', 'is_not_empty',
                'is_under', 'is_not_under'
            )) NOT VALID;
    END IF;
    -- A rule belongs to a group in one shape or the other.
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'dynamic_group_rules_group_check') THEN
        ALTER TABLE dynamic_group_rules ADD CONSTRAINT dynamic_group_rules_group_check
            CHECK (access_group_id IS NOT NULL OR group_id IS NOT NULL) NOT VALID;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_dynamic_group_rules_access_group
    ON dynamic_group_rules (access_group_id);
CREATE INDEX IF NOT EXISTS idx_access_groups_dynamic
    ON access_groups (organization_id) WHERE membership_type = 'dynamic';
CREATE INDEX IF NOT EXISTS idx_access_group_members_source
    ON access_group_members (access_group_id, membership_source);

COMMENT ON COLUMN access_groups.membership_type IS
  'static = members added by hand; dynamic = members are the people matching the group''s rules.';
COMMENT ON COLUMN access_groups.refresh_interval IS
  'Minutes between automatic re-evaluation of the rules; 0 = only when applied by hand.';
COMMENT ON COLUMN access_group_members.membership_source IS
  'How the member was added: manual, dynamic (a rule) or sync (from Google or Microsoft).';
COMMENT ON COLUMN dynamic_group_rules.field IS
  'The person attribute the rule matches: department, location, job_title, reports_to, ...';

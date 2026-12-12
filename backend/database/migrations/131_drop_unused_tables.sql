-- 131_drop_unused_tables.sql
--
-- Remove tables and columns that no code reads or writes. A fresh install no
-- longer creates them (database/schema_organization.sql and migrations 069,
-- 077 and 121 were edited to match); this removes them from databases that
-- were set up before that.
--
--   user_groups, user_group_memberships  groups are access_groups / access_group_members
--   assets, user_assets, current_user_assets view
--                                         sample IT asset register, never used
--   helpdesk_tickets                      tickets live in Aegis
--   smtp_settings                         email_settings
--   user_signatures                       user_signature_assignments / user_signature_status
--   user_sessions                         auth_sessions (sign-in library)
--   sso_providers                         sign-in SSO plugin, never switched on
--   user_addresses, user_secondary_emails columns on organization_users and Google aliases
--   custom_field_values                   organization_users.custom_fields
--   master_data_settings                  never used
--   available_modules                     modules / organization_modules
--   module_entity_providers, get_available_entities()
--                                         entity-availability.service.ts (in code)
--   workflows                             never used
--   dynamic_group_rules.group_id, rule_type, field_name, logic_operator
--                                         replaced by access_group_id, field (mig 121)
--   organization_users.two_factor_secret  two_factor table (sign-in library)
--
-- Re-runnable.

DROP VIEW IF EXISTS public.current_user_assets;
DROP FUNCTION IF EXISTS public.get_available_entities(uuid);

ALTER TABLE public.dynamic_group_rules
  DROP CONSTRAINT IF EXISTS dynamic_group_rules_group_check,
  DROP COLUMN IF EXISTS group_id,
  DROP COLUMN IF EXISTS rule_type,
  DROP COLUMN IF EXISTS field_name,
  DROP COLUMN IF EXISTS logic_operator;

-- Every rule now belongs to a Helios group.
DELETE FROM public.dynamic_group_rules WHERE access_group_id IS NULL;
ALTER TABLE public.dynamic_group_rules ALTER COLUMN access_group_id SET NOT NULL;

-- org_chart_members is SELECT * FROM organization_users, so on a database that
-- had the column it holds it too. Recreated as in migration 097.
DROP VIEW IF EXISTS public.org_chart_members;
ALTER TABLE public.organization_users DROP COLUMN IF EXISTS two_factor_secret;
CREATE VIEW public.org_chart_members AS
SELECT *
  FROM public.organization_users
 WHERE is_active = true
   AND deleted_at IS NULL
   AND user_type IN ('staff', 'local')
   AND account_purpose = 'person';
COMMENT ON VIEW public.org_chart_members IS
  'Who appears on the org chart: active, not deleted, staff or local, and a person (not a shared mailbox, service or resource account). The single definition; do not re-state it in queries.';

DROP TABLE IF EXISTS public.user_assets;
DROP TABLE IF EXISTS public.assets;
DROP TABLE IF EXISTS public.user_group_memberships;
DROP TABLE IF EXISTS public.user_groups;
DROP TABLE IF EXISTS public.helpdesk_tickets;
DROP TABLE IF EXISTS public.smtp_settings;
DROP TABLE IF EXISTS public.user_signatures;
DROP TABLE IF EXISTS public.user_sessions;
DROP TABLE IF EXISTS public.sso_providers;
DROP TABLE IF EXISTS public.user_addresses;
DROP TABLE IF EXISTS public.user_secondary_emails;
DROP TABLE IF EXISTS public.custom_field_values;
DROP TABLE IF EXISTS public.master_data_settings;
DROP TABLE IF EXISTS public.available_modules;
DROP TABLE IF EXISTS public.module_entity_providers;
DROP TABLE IF EXISTS public.workflows;

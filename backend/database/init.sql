--
-- Helios: fresh-install schema (Helios's own tables)
--
-- A fresh install applies the @obilabs/core SQL FIRST (the backend does it at
-- start-up, backend/src/database/init.ts, and records each file in
-- schema_migrations as core/NNN), THEN this file (recorded as helios/init).
-- The core owns organizations, people, accounts and the sign-in tables,
-- locations, departments, job titles, employment types, cost centers, groups,
-- roles, audit_logs, api_keys, settings and feature flags; this file never
-- creates, alters or drops one of them (check-core in CI fails if it does).
-- Fields only Helios needs live in helios_* side tables keyed by the core row,
-- and the Google Workspace and Microsoft 365 accounts Helios manages live in
-- platform_accounts. Every foreign key to organizations, people or accounts
-- is ON DELETE RESTRICT: people are soft-deleted (helios_delete_person()),
-- then erased (helios_erase_person(), which ends in core's erase_person()).
--
-- It is COMPLETE on its own: nothing before v1.0.0 is carried over. New
-- migrations go in backend/database/migrations/ and are applied after it.
--
-- TO REGENERATE: build a database from the core SQL, this file and any new
-- migration, then
--   pg_dump --schema-only --no-owner --no-privileges --exclude-schema=pgboss "$DB" \
--     | node scripts/build-init-sql.mjs
-- It replaces the dump section below and drops every core object from it.
-- The seed rows after the dump are kept as they are; they must be
-- schema-qualified (pg_dump resets search_path to '').
--

-- ======== BEGIN DUMP (scripts/build-init-sql.mjs) ========

--
-- PostgreSQL database dump
--

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';

--
-- Name: uuid-ossp; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;

--
-- Name: EXTENSION "uuid-ossp"; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION "uuid-ossp" IS 'generate universally unique identifiers (UUIDs)';

--
-- Name: calculate_profile_completeness(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.calculate_profile_completeness(p_user_id uuid) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_score INTEGER := 0;
  v_user RECORD;
BEGIN
  SELECT
    COALESCE(first_name, '') <> '' AS has_first_name,
    COALESCE(last_name, '') <> '' AS has_last_name,
    COALESCE(photo_url, '') <> '' AS has_photo,
    COALESCE(bio, '') <> '' AS has_bio,
    COALESCE(job_title_name, '') <> '' AS has_title,
    COALESCE(pronouns, '') <> '' AS has_pronouns
  INTO v_user
  FROM person_directory WHERE id = p_user_id;

  IF v_user.has_first_name THEN v_score := v_score + 10; END IF;
  IF v_user.has_last_name THEN v_score := v_score + 10; END IF;
  IF v_user.has_photo THEN v_score := v_score + 10; END IF;
  IF v_user.has_bio THEN v_score := v_score + 10; END IF;
  IF v_user.has_title THEN v_score := v_score + 5; END IF;
  IF v_user.has_pronouns THEN v_score := v_score + 5; END IF;
  IF EXISTS (SELECT 1 FROM user_media WHERE user_id = p_user_id) THEN v_score := v_score + 15; END IF;
  IF EXISTS (SELECT 1 FROM user_fun_facts WHERE user_id = p_user_id) THEN v_score := v_score + 15; END IF;
  IF EXISTS (SELECT 1 FROM user_interests WHERE user_id = p_user_id) THEN v_score := v_score + 10; END IF;
  IF EXISTS (SELECT 1 FROM user_expertise_topics WHERE user_id = p_user_id) THEN v_score := v_score + 10; END IF;
  RETURN v_score;
END $$;

--
-- Name: ensure_single_default_offboarding_template(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ensure_single_default_offboarding_template() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.is_default = true THEN
        UPDATE offboarding_templates
        SET is_default = false
        WHERE organization_id = NEW.organization_id
        AND id != NEW.id
        AND is_default = true;
    END IF;
    RETURN NEW;
END;
$$;

--
-- Name: ensure_single_default_onboarding_template(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ensure_single_default_onboarding_template() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.is_default = true THEN
        UPDATE onboarding_templates
        SET is_default = false
        WHERE organization_id = NEW.organization_id
        AND id != NEW.id
        AND is_default = true;
    END IF;
    RETURN NEW;
END;
$$;

--
-- Name: ensure_single_default_signature_template(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ensure_single_default_signature_template() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.is_default = true THEN
        UPDATE signature_templates
        SET is_default = false
        WHERE organization_id = NEW.organization_id
        AND id != NEW.id
        AND is_default = true;
    END IF;
    RETURN NEW;
END;
$$;

--
-- Name: generate_media_asset_token(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.generate_media_asset_token() RETURNS character varying
    LANGUAGE plpgsql
    AS $$
DECLARE
    new_token VARCHAR(100);
    token_exists BOOLEAN;
BEGIN
    LOOP
        new_token := replace(replace(encode(uuid_generate_v4()::text::bytea, 'base64'), '+', '-'), '/', '_');
        new_token := substring(new_token, 1, 22);
        SELECT EXISTS (SELECT 1 FROM media_assets WHERE access_token = new_token) INTO token_exists;
        EXIT WHEN NOT token_exists;
    END LOOP;
    RETURN new_token;
END;
$$;

--
-- Name: get_campaign_stats(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_campaign_stats(p_campaign_id uuid) RETURNS TABLE(total_opens bigint, unique_opens bigint, unique_recipients bigint, top_performer_user_id uuid, top_performer_opens bigint)
    LANGUAGE plpgsql STABLE
    AS $$
BEGIN
    RETURN QUERY
    SELECT
        COUNT(*)::BIGINT AS total_opens,
        COUNT(*) FILTER (WHERE is_unique = true)::BIGINT AS unique_opens,
        COUNT(DISTINCT ip_address_hash)::BIGINT AS unique_recipients,
        (
            SELECT ste.user_id
            FROM signature_tracking_events ste JOIN people p ON p.id = ste.user_id AND p.deleted_at IS NULL
            WHERE ste.campaign_id = p_campaign_id
            GROUP BY ste.user_id
            ORDER BY COUNT(*) DESC
            LIMIT 1
        ) AS top_performer_user_id,
        (
            SELECT COUNT(*)::BIGINT
            FROM signature_tracking_events ste JOIN people p ON p.id = ste.user_id AND p.deleted_at IS NULL
            WHERE ste.campaign_id = p_campaign_id
            GROUP BY ste.user_id
            ORDER BY COUNT(*) DESC
            LIMIT 1
        ) AS top_performer_opens
    FROM signature_tracking_events
    WHERE campaign_id = p_campaign_id;
END;
$$;

--
-- Name: get_direct_reports_count(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_direct_reports_count(user_id uuid) RETURNS integer
    LANGUAGE sql STABLE
    AS $$
  SELECT count(*)::int FROM person_directory WHERE reports_to_id = user_id AND is_active;
$$;

--
-- Name: get_org_hierarchy(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_org_hierarchy(root_user_id uuid DEFAULT NULL::uuid) RETURNS TABLE(user_id uuid, email text, first_name text, last_name text, job_title_name text, department text, photo_url text, reports_to_id uuid, level integer, path uuid[])
    LANGUAGE sql STABLE
    AS $$
  WITH RECURSIVE org_tree AS (
    SELECT ou.id, ou.email, ou.first_name, ou.last_name, ou.job_title_name, ou.department, ou.photo_url,
           ou.reports_to_id, 0 AS level, ARRAY[ou.id] AS path
      FROM org_chart_members ou
     WHERE (root_user_id IS NULL AND ou.reports_to_id IS NULL) OR ou.id = root_user_id
    UNION ALL
    SELECT ou.id, ou.email, ou.first_name, ou.last_name, ou.job_title_name, ou.department, ou.photo_url,
           ou.reports_to_id, ot.level + 1, ot.path || ou.id
      FROM org_chart_members ou
      JOIN org_tree ot ON ou.reports_to_id = ot.id
     WHERE NOT (ou.id = ANY (ot.path))
  )
  SELECT * FROM org_tree ORDER BY level, last_name, first_name;
$$;

--
-- Name: get_organization_setting(uuid, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_organization_setting(org_id uuid, setting_key text, default_value text DEFAULT NULL::text) RETURNS text
    LANGUAGE plpgsql
    AS $$
DECLARE
    result TEXT;
BEGIN
    SELECT value INTO result
    FROM organization_settings
    WHERE organization_id = org_id AND key = setting_key;

    IF NOT FOUND AND default_value IS NOT NULL THEN
        INSERT INTO organization_settings (organization_id, key, value)
        VALUES (org_id, setting_key, default_value)
        ON CONFLICT (organization_id, key) DO NOTHING;
        RETURN default_value;
    END IF;

    RETURN result;
END;
$$;

--
-- Name: get_total_reports_count(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_total_reports_count(user_id uuid) RETURNS integer
    LANGUAGE sql STABLE
    AS $$
  WITH RECURSIVE subordinates AS (
    SELECT id FROM person_directory WHERE reports_to_id = user_id AND is_active
    UNION
    SELECT pd.id FROM person_directory pd JOIN subordinates s ON pd.reports_to_id = s.id WHERE pd.is_active
  )
  SELECT count(*)::int FROM subordinates;
$$;

--
-- Name: helios_account_permissions(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_account_permissions(p_account_id uuid) RETURNS text[]
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(array_agg(DISTINCT rp.permission ORDER BY rp.permission), '{}'::text[])
    FROM account_roles ar
    JOIN role_permissions rp ON rp.role_id = ar.role_id
   WHERE ar.account_id = p_account_id;
$$;

--
-- Name: FUNCTION helios_account_permissions(p_account_id uuid); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.helios_account_permissions(p_account_id uuid) IS 'The permissions an account holds: the union of its roles'' role_permissions (core). admin:full grants every other name.';

--
-- Name: helios_account_role_names(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_account_role_names(p_account_id uuid) RETURNS text[]
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE WHEN p_account_id IS NULL THEN NULL::text[] ELSE
    COALESCE((SELECT array_agg(r.name ORDER BY r.is_built_in DESC,
                     array_position(ARRAY['owner','admin','technician','reader','member','recovery'], r.name), r.name)
                FROM account_roles ar JOIN roles r ON r.id = ar.role_id
               WHERE ar.account_id = p_account_id), '{}'::text[]) END;
$$;

--
-- Name: helios_add_group_member(uuid, uuid, uuid, text, text, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_add_group_member(p_group uuid, p_person uuid, p_actor uuid, p_source text DEFAULT 'assigned'::text, p_role text DEFAULT NULL::text, p_context jsonb DEFAULT '{}'::jsonb) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  g       groups%ROWTYPE;
  v_row   group_members%ROWTYPE;
  v_email text;
  v_old   text;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helios_add_group_member: no such group' USING ERRCODE = 'no_data_found';
  END IF;
  SELECT email INTO v_email FROM people
   WHERE id = p_person AND organization_id = g.organization_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helios_add_group_member: not a current person of this organization'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'helios_group_member_person';
  END IF;
  INSERT INTO group_members (group_id, person_id, membership_source, rule_matched_at, created_by)
  VALUES (p_group, p_person, p_source, CASE WHEN p_source = 'dynamic' THEN now() END, p_actor)
  ON CONFLICT (group_id, person_id) DO NOTHING
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    IF p_role IS NOT NULL THEN
      SELECT role INTO v_old FROM helios_group_member_roles WHERE group_id = p_group AND person_id = p_person;
      IF v_old IS DISTINCT FROM p_role THEN
        INSERT INTO helios_group_member_roles (group_id, person_id, role) VALUES (p_group, p_person, p_role)
        ON CONFLICT (group_id, person_id) DO UPDATE SET role = EXCLUDED.role;
        PERFORM helios_group_audit(g.organization_id, p_actor, 'group_member.update', g.id,
          COALESCE(g.email, g.name) || ', member ' || COALESCE(v_email, p_person::text),
          jsonb_build_object('person_id', p_person, 'role', v_old),
          jsonb_build_object('person_id', p_person, 'role', p_role), p_context);
        RETURN true;
      END IF;
    END IF;
    RETURN false;
  END IF;
  IF p_role IS NOT NULL THEN
    INSERT INTO helios_group_member_roles (group_id, person_id, role) VALUES (p_group, p_person, p_role);
  END IF;
  PERFORM helios_group_audit(g.organization_id, p_actor, 'group_member.add', g.id,
    COALESCE(g.email, g.name) || ', member ' || COALESCE(v_email, p_person::text),
    NULL, to_jsonb(v_row) || jsonb_build_object('role', p_role), p_context);
  RETURN true;
END $$;

--
-- Name: helios_audit_actor_erased(public.audit_logs); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_audit_actor_erased(r public.audit_logs) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT (r.actor_type = 'account' AND r.actor_id IS NOT NULL AND EXISTS (SELECT 1 FROM helios_erased_people e WHERE e.account_id = r.actor_id))
      OR (r.actor_type = 'provider' AND r.actor_email IS NOT NULL AND helios_text_names_erased(NULL, r.actor_email, r.created_at));
$$;

--
-- Name: helios_audit_mentions_erased(public.audit_logs); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_audit_mentions_erased(r public.audit_logs) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT EXISTS (SELECT 1 FROM helios_erased_people)
     AND (helios_audit_actor_erased(r)
          OR helios_text_names_erased(r.organization_id, concat_ws(' ', r.target_id, r.target_name, r.actor_email,
                                                                   r.changes_before::text, r.changes_after::text), r.created_at));
$$;

--
-- Name: helios_audit_review(uuid, uuid, uuid, boolean, boolean, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_audit_review(p_audit_log_id uuid, p_organization_id uuid, p_by uuid, p_flagged boolean, p_reviewed boolean, p_note text) RETURNS TABLE(state_before jsonb, state_after jsonb)
    LANGUAGE plpgsql
    AS $$
DECLARE
  e        audit_logs%ROWTYPE;
  v_person uuid;
  prev     helios_audit_review_state%ROWTYPE;
  v_flag   boolean;
  v_at     timestamptz;
  v_by     uuid;
  v_note   text;
BEGIN
  SELECT * INTO e FROM audit_logs WHERE id = p_audit_log_id AND organization_id = p_organization_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT person_id INTO v_person FROM accounts WHERE id = p_by;
  IF (e.actor_type = 'account' AND e.actor_id = p_by)
     OR e.target_id = p_by::text OR (v_person IS NOT NULL AND e.target_id = v_person::text) THEN
    RAISE EXCEPTION 'helios_audit_review: nobody reviews an entry about themselves'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT * INTO prev FROM helios_audit_review_state WHERE audit_log_id = p_audit_log_id;
  v_flag := COALESCE(p_flagged, prev.flagged, false);
  v_note := CASE WHEN p_note IS NULL THEN prev.note ELSE NULLIF(btrim(p_note), '') END;
  IF p_reviewed IS TRUE THEN
    v_at := COALESCE(prev.reviewed_at, now());
    v_by := COALESCE(prev.reviewed_by, p_by);
  ELSIF p_reviewed IS FALSE THEN
    v_at := NULL; v_by := NULL;
  ELSE
    v_at := prev.reviewed_at; v_by := prev.reviewed_by;
  END IF;

  INSERT INTO helios_audit_reviews (audit_log_id, organization_id, flagged, reviewed_at, reviewed_by, note, recorded_by)
  VALUES (p_audit_log_id, p_organization_id, v_flag, v_at, v_by, v_note, p_by);

  state_before := jsonb_build_object('flagged', COALESCE(prev.flagged, false),
                                     'reviewed', prev.reviewed_at IS NOT NULL,
                                     'reviewed_by', prev.reviewed_by, 'note', prev.note);
  state_after := jsonb_build_object('flagged', v_flag, 'reviewed', v_at IS NOT NULL,
                                    'reviewed_by', v_by, 'note', v_note);
  RETURN NEXT;
END $$;

--
-- Name: helios_audit_reviews_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_audit_reviews_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'helios_audit_reviews is append-only: a change of review is a new row'
    USING ERRCODE = 'integrity_constraint_violation';
END $$;

--
-- Name: helios_audit_write(uuid, text, uuid, text, text, text, text, text, text, text, jsonb, jsonb, text, jsonb, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_audit_write(p_organization_id uuid, p_actor_type text, p_actor_id uuid, p_actor_email text, p_actor_ip text, p_action text, p_action_category text, p_target_type text, p_target_id text, p_target_name text, p_changes_before jsonb, p_changes_after jsonb, p_outcome text, p_context jsonb DEFAULT '{}'::jsonb, p_flagged boolean DEFAULT false) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_org     uuid := p_organization_id;
  v_type    text := p_actor_type;
  v_id      uuid := p_actor_id;
  v_email   text := NULLIF(btrim(p_actor_email), '');
  v_account_email text;
  v_ip      inet;
  v_context jsonb;
  v_before  jsonb := p_changes_before;
  v_after   jsonb := p_changes_after;
  v_row     uuid;
BEGIN
  IF v_type NOT IN ('account', 'api_key', 'provider', 'system') THEN
    RAISE EXCEPTION 'helios_audit_write: unknown actor type %', v_type USING ERRCODE = 'check_violation';
  END IF;
  IF v_org IS NULL AND (SELECT count(*) FROM organizations) = 1 THEN
    SELECT id INTO v_org FROM organizations;
  END IF;
  IF v_type = 'account' THEN
    -- SELECT INTO clears its targets when no row is found, so the account's
    -- address goes into its own variable.
    SELECT a.id, a.email INTO v_id, v_account_email FROM accounts a WHERE a.id = p_actor_id;
    v_email := COALESCE(v_email, v_account_email);
    IF v_id IS NULL AND v_email IS NULL THEN v_type := 'system'; END IF;
  ELSIF v_type = 'api_key' THEN
    v_email := NULL;
  ELSIF v_type = 'system' THEN
    v_id := NULL;
    v_email := NULL;
  END IF;

  BEGIN
    v_ip := NULLIF(btrim(p_actor_ip), '')::inet;
  EXCEPTION WHEN others THEN
    v_ip := NULL;
  END;

  -- _audit is written here only, from p_context.
  IF jsonb_typeof(v_before) = 'object' THEN v_before := v_before - '_audit'; END IF;
  IF jsonb_typeof(v_after) = 'object' THEN v_after := v_after - '_audit'; END IF;

  SELECT jsonb_object_agg(key, value) INTO v_context
    FROM jsonb_each(COALESCE(p_context, '{}'::jsonb))
   WHERE value IS NOT NULL AND value <> 'null'::jsonb AND value <> '""'::jsonb;
  IF v_context IS NOT NULL THEN
    v_after := CASE WHEN jsonb_typeof(v_after) = 'object' THEN v_after
                    WHEN v_after IS NULL THEN '{}'::jsonb
                    ELSE jsonb_build_object('value', v_after) END
               || jsonb_build_object('_audit', v_context);
  END IF;

  INSERT INTO audit_logs (organization_id, actor_type, actor_id, actor_email, actor_ip,
                          action, action_category, target_type, target_id, target_name,
                          changes_before, changes_after, outcome, record_hash, chain_seq)
  VALUES (v_org, v_type, v_id, v_email, v_ip,
          p_action, p_action_category, p_target_type, p_target_id, left(p_target_name, 500),
          v_before, v_after, COALESCE(p_outcome, 'success'), '', 0)
  RETURNING id INTO v_row;

  IF p_flagged THEN
    INSERT INTO helios_audit_reviews (audit_log_id, organization_id, flagged)
    VALUES (v_row, v_org, true);
  END IF;
  RETURN v_row;
END $$;

--
-- Name: helios_delete_group(uuid, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_delete_group(p_group uuid, p_actor uuid, p_context jsonb DEFAULT '{}'::jsonb) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  g        groups%ROWTYPE;
  v_person uuid;
  v_rules  jsonb;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  FOR v_person IN SELECT person_id FROM group_members WHERE group_id = p_group LOOP
    PERFORM helios_remove_group_member(p_group, v_person, p_actor,
                                       p_context || jsonb_build_object('reason', 'group deleted'));
  END LOOP;
  SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.sort_order), '[]'::jsonb) INTO v_rules
    FROM group_rules r WHERE r.group_id = p_group;
  DELETE FROM groups WHERE id = p_group;
  PERFORM helios_group_audit(g.organization_id, p_actor, 'group.delete', g.id,
    COALESCE(g.email, g.name), to_jsonb(g) || jsonb_build_object('rules', v_rules), NULL, p_context);
  RETURN true;
END $$;

--
-- Name: helios_delete_person(uuid, uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_delete_person(p_person_id uuid, p_by uuid, p_reason text) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_by uuid;
BEGIN
  -- The organization's only active owner is never deleted: an owner must be
  -- made first (the last owner is kept).
  IF EXISTS (SELECT 1 FROM accounts a WHERE a.person_id = p_person_id AND helios_is_last_active_owner(a.id)) THEN
    RETURN false;
  END IF;
  v_by := (SELECT id FROM accounts WHERE id = p_by);
  UPDATE people
     SET deleted_at = now(), deleted_by = v_by, deleted_reason = COALESCE(p_reason, 'Deleted in Helios')
   WHERE id = p_person_id AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  PERFORM helios_suspend_account(a.id, 'person_deleted', 'Person deleted', v_by)
     FROM accounts a WHERE a.person_id = p_person_id;
  DELETE FROM auth_accounts l
   USING accounts a
   WHERE a.id = l.account_id AND a.person_id = p_person_id AND l.provider_id = 'google';
  RETURN true;
END $$;

--
-- Name: helios_end_google_sessions(uuid[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_end_google_sessions(p_account_ids uuid[]) RETURNS integer
    LANGUAGE sql
    AS $$
  SELECT core_end_sessions(ARRAY(
    SELECT id FROM auth_sessions
     WHERE account_id = ANY (p_account_ids) AND ended_at IS NULL AND sign_in_method = 'google'),
    NULL, 'provider_unlinked');
$$;

--
-- Name: helios_ensure_google_provider(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_ensure_google_provider(p_organization_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $_$
DECLARE
  v_seed text := current_setting('obilabs.core_seed', true);
BEGIN
  -- core_seed: core's own writes, without an administrator as updated_by.
  PERFORM set_config('obilabs.core_seed', 'on', true);
  INSERT INTO sign_in_providers (organization_id, kind, name)
  VALUES (p_organization_id, 'social_google', 'Google')
  ON CONFLICT (organization_id, provider_key) DO NOTHING;
  INSERT INTO sign_in_domains (organization_id, domain, audience, provider_id, default_role_id)
  SELECT DISTINCT p_organization_id, d.domain, 'internal', p.id, core_member_role(p_organization_id)
    FROM (SELECT lower(domain) AS domain FROM organizations WHERE id = p_organization_id AND domain IS NOT NULL) d
    JOIN sign_in_providers p ON p.organization_id = p_organization_id AND p.provider_key = 'google'
   WHERE core_member_role(p_organization_id) IS NOT NULL
     AND NOT core_is_personal_email_domain(d.domain)
     AND d.domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$'
  ON CONFLICT (organization_id, domain) DO NOTHING;
  PERFORM set_config('obilabs.core_seed', COALESCE(v_seed, 'off'), true);
END $_$;

--
-- Name: helios_erase_person(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_erase_person(p_person_id uuid, p_erased_by uuid) RETURNS uuid
    LANGUAGE plpgsql
    AS $_$
DECLARE
  v_org     uuid;
  v_account uuid;
  v_names   jsonb;
  v_list    text[];
  v_google  text[];
  v_ms      text[];
BEGIN
  SELECT organization_id INTO v_org FROM people
   WHERE id = p_person_id AND deleted_at IS NOT NULL AND erased_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helios_erase_person: delete the person before erasing them'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'helios_erase_not_deleted';
  END IF;
  IF EXISTS (SELECT 1 FROM helios_person_holds WHERE person_id = p_person_id) THEN
    RAISE EXCEPTION 'helios_erase_person: the details of this person are on hold'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'helios_erase_on_hold';
  END IF;
  IF EXISTS (SELECT 1 FROM scheduled_user_actions WHERE user_id = p_person_id AND status = 'in_progress') THEN
    RAISE EXCEPTION 'helios_erase_person: an action for this person is being carried out'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'helios_erase_action_running';
  END IF;
  SELECT id INTO v_account FROM accounts WHERE person_id = p_person_id;
  v_names := helios_person_names(p_person_id);
  v_list := ARRAY(SELECT jsonb_object_keys(v_names));
  v_google := ARRAY(SELECT x FROM unnest(v_list) x WHERE x ~ '^[0-9]+$');
  v_ms := ARRAY(SELECT external_id FROM platform_accounts WHERE person_id = p_person_id AND source = 'microsoft_365');

  INSERT INTO helios_erase_salts (organization_id) VALUES (v_org) ON CONFLICT DO NOTHING;
  INSERT INTO helios_erased_people (person_id, organization_id, account_id) VALUES (p_person_id, v_org, v_account);
  INSERT INTO helios_erased_names (organization_id, name_hash, person_id, held_from, held_until)
  SELECT v_org, helios_erased_name_hash(s.salt, n.key), p_person_id, (n.value ->> 0)::timestamptz, (n.value ->> 1)::timestamptz
    FROM jsonb_each(v_names) n, helios_erase_salts s WHERE s.organization_id = v_org;

  -- Their profile, and what Helios keeps for their account.
  INSERT INTO helios_erased_files (organization_id, person_id, storage_path)
  SELECT DISTINCT v_org, p_person_id, f.path FROM user_media m, LATERAL (VALUES (m.storage_path), (m.thumbnail_path)) f(path)
   WHERE m.user_id = p_person_id AND f.path IS NOT NULL;
  DELETE FROM user_media WHERE user_id = p_person_id;
  DELETE FROM user_fun_facts WHERE user_id = p_person_id;
  DELETE FROM user_interests WHERE user_id = p_person_id;
  DELETE FROM user_expertise_topics WHERE user_id = p_person_id;
  DELETE FROM user_field_visibility WHERE user_id = p_person_id;
  DELETE FROM user_field_drift WHERE user_id = p_person_id;
  DELETE FROM user_google_snapshots WHERE user_id = p_person_id OR (user_id IS NULL AND google_workspace_id = ANY (v_google));
  DELETE FROM helios_person_details WHERE person_id = p_person_id;
  DELETE FROM user_dashboard_widgets WHERE user_id = v_account;
  DELETE FROM helios_account_preferences WHERE account_id = v_account;
  DELETE FROM helios_account_suspensions WHERE account_id = v_account;
  DELETE FROM ai_chat_history WHERE user_id = v_account;
  DELETE FROM password_setup_tokens WHERE account_id = v_account;
  DELETE FROM workspace_members WHERE user_id = v_account;
  UPDATE ai_usage_log SET error_message = NULL WHERE user_id = v_account AND error_message IS NOT NULL;
  DELETE FROM auth_verifications WHERE helios_text_names(v_names, identifier || ' ' || value, created_at);

  -- Signatures, assignments and rules that were for them.
  DELETE FROM user_signature_status WHERE user_id = p_person_id;
  DELETE FROM user_signature_assignments WHERE user_id = p_person_id;
  DELETE FROM template_assignments WHERE target_user_id = p_person_id;
  DELETE FROM signature_assignments WHERE organization_id = v_org AND (target_id = p_person_id OR helios_name_held(v_names, target_value, created_at));
  DELETE FROM campaign_assignments WHERE target_id = p_person_id OR helios_name_held(v_names, target_value, created_at);
  DELETE FROM rule_evaluation_log WHERE user_id = p_person_id;

  -- What Google and Microsoft reported about their accounts.
  DELETE FROM platform_accounts WHERE person_id = p_person_id;
  DELETE FROM gw_synced_users g WHERE g.organization_id = v_org
     AND (g.google_id = ANY (v_google) OR (helios_name_held(v_names, g.email, g.last_sync_at) AND NOT EXISTS (
           SELECT 1 FROM platform_accounts x WHERE x.organization_id = v_org AND x.source = 'google_workspace' AND x.external_id = g.google_id AND x.person_id IS NOT NULL)));
  DELETE FROM ms_synced_users m WHERE m.organization_id = v_org
     AND (m.ms_id = ANY (v_ms) OR ((helios_name_held(v_names, m.upn, m.last_sync_at) OR helios_name_held(v_names, m.email, m.last_sync_at)) AND NOT EXISTS (
           SELECT 1 FROM platform_accounts x WHERE x.organization_id = v_org AND x.source = 'microsoft_365' AND x.external_id = m.ms_id AND x.person_id IS NOT NULL)));
  DELETE FROM login_activity WHERE organization_id = v_org
     AND (user_id = ANY (v_google) OR (lower(user_email) = ANY (v_list) AND helios_name_held(v_names, user_email, login_timestamp)));
  DELETE FROM app_access_events WHERE organization_id = v_org
     AND (actor_profile_id = ANY (v_google) OR (lower(actor_email) = ANY (v_list) AND helios_name_held(v_names, actor_email, occurred_at)));
  DELETE FROM user_oauth_tokens WHERE organization_id = v_org
     AND (user_key = ANY (v_google) OR helios_name_held(v_names, user_email, COALESCE(synced_at, created_at)));
  DELETE FROM user_initial_passwords WHERE organization_id = v_org AND helios_name_held(v_names, user_email, created_at);

  -- What was done for them keeps when, what and how it ended, not who it was.
  DELETE FROM scheduled_user_actions WHERE user_id = p_person_id
     OR (user_id IS NULL AND organization_id = v_org AND helios_name_held(v_names, target_email, created_at));
  UPDATE user_requests
     SET email = 'erased-' || id::text || '@erased.invalid', first_name = '', last_name = '', personal_email = NULL,
         job_title_name = NULL, location = NULL, metadata = '{}', rejection_reason = NULL
   WHERE user_id = p_person_id
      OR (user_id IS NULL AND organization_id = v_org AND (helios_name_held(v_names, email, created_at) OR helios_name_held(v_names, personal_email, created_at)));
  UPDATE onboarding_requests SET data = '{}', comments = NULL
   WHERE organization_id = v_org AND helios_text_names(v_names, data::text, created_at);
  UPDATE lifecycle_tasks SET title = 'Task for an erased person', description = NULL, completion_notes = NULL, action_config = '{}'
   WHERE user_id = p_person_id;
  UPDATE user_lifecycle_logs
     SET user_email = NULL, step_description = NULL, details = '{}', error_message = NULL, error_details = NULL,
         api_request = NULL, api_response = NULL, target_resource_id = NULL, target_resource_name = NULL, ip_address = NULL, user_agent = NULL
   WHERE organization_id = v_org AND (user_id = p_person_id OR (user_id IS NULL AND helios_name_held(v_names, user_email, created_at)));
  UPDATE user_lifecycle_logs SET ip_address = NULL, user_agent = NULL
   WHERE triggered_by_user_id = v_account AND (ip_address IS NOT NULL OR user_agent IS NOT NULL);
  UPDATE security_events
     SET user_email = NULL, title = event_type, description = NULL, metadata = NULL, details = NULL, ip_address = NULL, user_agent = NULL,
         resolution_notes = NULL, acknowledged_note = NULL
   WHERE organization_id = v_org AND (user_id IN (p_person_id, v_account) OR helios_name_held(v_names, user_email, created_at));
  UPDATE security_events SET actor_email = NULL, actor_name = NULL, ip_address = NULL, user_agent = NULL
   WHERE organization_id = v_org AND (actor_id IN (p_person_id, v_account) OR helios_name_held(v_names, actor_email, created_at));

  -- Training: the requirement stays as a count; what they answered and signed goes.
  UPDATE training_requirements SET subject_email = 'erased@erased.invalid', reason_ref = NULL, waived_reason = NULL, metadata = '{}',
         satisfied_by_completion_id = NULL
   WHERE user_id = p_person_id;
  DELETE FROM training_webhook_deliveries d USING training_requirements r WHERE r.id = d.requirement_id AND r.user_id = p_person_id;
  UPDATE user_training_progress SET quiz_answers = NULL, signature_data = NULL, signature_ip = NULL, signature_user_agent = NULL
   WHERE user_id = p_person_id;
  PERFORM set_config('helios.purge_evidence', 'on', true);
  DELETE FROM training_completions WHERE organization_id = v_org
     AND (user_id = p_person_id OR (user_id IS NULL AND helios_name_held(v_names, actor_identifier, occurred_at)));
  PERFORM set_config('helios.purge_evidence', 'off', true);

  -- Mail: what was sent to them, waits for them, or was searched for by them.
  UPDATE email_attempts SET to_address = 'erased@erased.invalid', subject = NULL, error_message = NULL
   WHERE organization_id = v_org AND helios_text_names(v_names, to_address, attempted_at);
  IF to_regclass('pgboss.job') IS NOT NULL THEN
    EXECUTE $q$DELETE FROM pgboss.job WHERE data ->> 'organizationId' = $1::text
                  AND (data ->> 'subjectUserId' = $2::text OR helios_text_names($3, data::text, created_on))$q$
      USING v_org, p_person_id, v_names;
  END IF;
  DELETE FROM mail_search_matches WHERE organization_id = v_org AND helios_name_held(v_names, mailbox, created_at);
  UPDATE mail_search_matches SET sender = '[erased]' WHERE organization_id = v_org AND helios_text_names(v_names, sender, created_at);
  UPDATE mail_search_jobs
     SET created_by_email = helios_forget_text(v_names, created_by_email, created_at),
         search_value = helios_forget_text(v_names, search_value, created_at),
         gmail_query = helios_forget_text(v_names, gmail_query, created_at),
         error_message = helios_forget_text(v_names, error_message, created_at)
   WHERE organization_id = v_org AND helios_text_names(v_names, concat_ws(' ', created_by_email, search_value, gmail_query, error_message), created_at);

  -- Finished work for others that names them. Work that is still to be done stays
  -- as it was asked for.
  UPDATE bulk_operations
     SET input_data = helios_forget_json(v_names, input_data, created_at), parameters = helios_forget_json(v_names, parameters, created_at),
         results = helios_forget_json(v_names, results, created_at), error_log = helios_forget_json(v_names, error_log, created_at),
         error_message = helios_forget_text(v_names, error_message, created_at), operation_name = helios_forget_text(v_names, operation_name, created_at)
   WHERE organization_id = v_org AND completed_at IS NOT NULL
     AND helios_text_names(v_names, concat_ws(' ', operation_name, input_data::text, parameters::text, results::text, error_log::text, error_message), created_at);
  UPDATE scheduled_user_actions
     SET action_config = helios_forget_json(v_names, action_config, created_at), config_overrides = helios_forget_json(v_names, config_overrides, created_at),
         error_details = helios_forget_json(v_names, error_details, created_at), error_message = helios_forget_text(v_names, error_message, created_at),
         approval_notes = helios_forget_text(v_names, approval_notes, created_at), rejection_reason = helios_forget_text(v_names, rejection_reason, created_at),
         cancellation_reason = helios_forget_text(v_names, cancellation_reason, created_at)
   WHERE organization_id = v_org AND status IN ('completed', 'failed', 'cancelled', 'skipped')
     AND helios_text_names(v_names, concat_ws(' ', action_config::text, config_overrides::text, error_details::text, error_message,
                                              approval_notes, rejection_reason, cancellation_reason), created_at);
  UPDATE user_lifecycle_logs
     SET details = helios_forget_json(v_names, details, created_at), error_details = helios_forget_json(v_names, error_details, created_at),
         api_request = helios_forget_json(v_names, api_request, created_at), api_response = helios_forget_json(v_names, api_response, created_at),
         step_description = helios_forget_text(v_names, step_description, created_at), error_message = helios_forget_text(v_names, error_message, created_at),
         target_resource_id = helios_forget_text(v_names, target_resource_id, created_at), target_resource_name = helios_forget_text(v_names, target_resource_name, created_at),
         user_email = CASE WHEN helios_name_held(v_names, user_email, created_at) THEN NULL ELSE user_email END
   WHERE organization_id = v_org
     AND helios_text_names(v_names, concat_ws(' ', details::text, error_details::text, api_request::text, api_response::text,
                                              step_description, error_message, target_resource_id, target_resource_name, user_email), created_at);
  UPDATE security_events
     SET title = helios_forget_text(v_names, title, created_at), description = helios_forget_text(v_names, description, created_at),
         metadata = helios_forget_json(v_names, metadata, created_at), details = helios_forget_json(v_names, details, created_at),
         resolution_notes = helios_forget_text(v_names, resolution_notes, created_at), acknowledged_note = helios_forget_text(v_names, acknowledged_note, created_at),
         actor_name = CASE WHEN helios_name_held(v_names, actor_email, created_at) THEN NULL ELSE helios_forget_text(v_names, actor_name, created_at) END,
         user_email = CASE WHEN helios_name_held(v_names, user_email, created_at) THEN NULL ELSE user_email END,
         actor_email = CASE WHEN helios_name_held(v_names, actor_email, created_at) THEN NULL ELSE actor_email END
   WHERE organization_id = v_org
     AND helios_text_names(v_names, concat_ws(' ', title, description, metadata::text, details::text, resolution_notes, acknowledged_note,
                                              user_email, actor_email, actor_name), created_at);
  UPDATE signature_sync_logs
     SET detailed_errors = helios_forget_json(v_names, detailed_errors, started_at), error_summary = helios_forget_text(v_names, error_summary, started_at)
   WHERE organization_id = v_org AND helios_text_names(v_names, concat_ws(' ', detailed_errors::text, error_summary), started_at);
  UPDATE offboarding_templates
     SET notification_email_addresses = ARRAY(SELECT a FROM unnest(notification_email_addresses) a WHERE NOT helios_name_held(v_names, a, now()))
   WHERE organization_id = v_org AND EXISTS (SELECT 1 FROM unnest(notification_email_addresses) a WHERE helios_name_held(v_names, a, now()));

  RETURN erase_person(p_person_id, p_erased_by);
END $_$;

--
-- Name: helios_erased_name_hash(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_erased_name_hash(p_salt text, p_name text) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT encode(sha256(convert_to(p_salt || lower(btrim(p_name)), 'UTF8')), 'hex');
$$;

--
-- Name: helios_evaluate_group(uuid, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_evaluate_group(p_group uuid, p_actor uuid, p_context jsonb DEFAULT '{}'::jsonb) RETURNS TABLE(added integer, removed integer, unchanged integer)
    LANGUAGE plpgsql
    AS $$
DECLARE
  g         groups%ROWTYPE;
  v_match   uuid[];
  v_current uuid[];
  v_id      uuid;
  v_added   integer := 0;
  v_removed integer := 0;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helios_evaluate_group: no such group' USING ERRCODE = 'no_data_found';
  END IF;
  IF g.membership_type <> 'dynamic' THEN
    RAISE EXCEPTION 'helios_evaluate_group: not a dynamic group' USING ERRCODE = 'check_violation';
  END IF;
  v_match := helios_group_rule_people(p_group);
  v_current := ARRAY(SELECT person_id FROM group_members WHERE group_id = p_group AND membership_source = 'dynamic');
  FOR v_id IN SELECT unnest(v_match) EXCEPT SELECT unnest(v_current) LOOP
    IF helios_add_group_member(p_group, v_id, p_actor, 'dynamic', NULL,
                               p_context || jsonb_build_object('reason', 'matches the group rules')) THEN
      v_added := v_added + 1;
    END IF;
  END LOOP;
  FOR v_id IN SELECT unnest(v_current) EXCEPT SELECT unnest(v_match) LOOP
    IF helios_remove_group_member(p_group, v_id, p_actor,
                                  p_context || jsonb_build_object('reason', 'no longer matches the group rules')) THEN
      v_removed := v_removed + 1;
    END IF;
  END LOOP;
  UPDATE groups SET last_evaluated_at = now() WHERE id = p_group;
  RETURN QUERY SELECT v_added, v_removed, COALESCE(array_length(v_match, 1), 0) - v_added;
END $$;

--
-- Name: helios_forget_json(jsonb, jsonb, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_forget_json(p_names jsonb, p_json jsonb, p_at timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    AS $$
BEGIN
  IF p_json IS NULL OR NOT helios_text_names(p_names, p_json::text, p_at) THEN
    RETURN p_json;
  END IF;
  IF jsonb_typeof(p_json) = 'array' THEN
    RETURN (SELECT jsonb_agg(helios_forget_json(p_names, e.value, p_at) ORDER BY e.ordinality)
              FROM jsonb_array_elements(p_json) WITH ORDINALITY e);
  END IF;
  -- An object that names the person itself is about them: its other fields too.
  IF jsonb_typeof(p_json) = 'object' AND NOT EXISTS (
       SELECT 1 FROM jsonb_each(p_json) e
        WHERE helios_text_names(p_names, e.key, p_at)
           OR (jsonb_typeof(e.value) NOT IN ('array', 'object') AND helios_text_names(p_names, e.value #>> '{}', p_at))) THEN
    RETURN (SELECT jsonb_object_agg(e.key, helios_forget_json(p_names, e.value, p_at)) FROM jsonb_each(p_json) e);
  END IF;
  RETURN CASE jsonb_typeof(p_json) WHEN 'object' THEN '{"_redacted": "erased person"}'::jsonb ELSE '"[erased]"'::jsonb END;
END $$;

--
-- Name: FUNCTION helios_forget_json(p_names jsonb, p_json jsonb, p_at timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.helios_forget_json(p_names jsonb, p_json jsonb, p_at timestamp with time zone) IS 'The same JSON without the parts that name the person: an object that holds one of their names becomes {"_redacted": "erased person"}.';

--
-- Name: helios_forget_text(jsonb, text, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_forget_text(p_names jsonb, p_text text, p_at timestamp with time zone) RETURNS text
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE WHEN helios_text_names(p_names, p_text, p_at) THEN '[erased]' ELSE p_text END;
$$;

--
-- Name: helios_group_audit(uuid, uuid, text, uuid, text, jsonb, jsonb, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_group_audit(p_org uuid, p_actor uuid, p_action text, p_group uuid, p_identifier text, p_before jsonb, p_after jsonb, p_context jsonb) RETURNS void
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_type text := COALESCE(p_context ->> 'actor_type', 'account');
  v_id   uuid;
BEGIN
  IF v_type IN ('api_key', 'provider') THEN
    v_id := NULLIF(p_context ->> 'actor_id', '')::uuid;
  ELSE
    v_type := CASE WHEN p_actor IS NULL THEN 'system' ELSE 'account' END;
    v_id := p_actor;
  END IF;
  PERFORM helios_audit_write(
    p_org, v_type, v_id, p_context ->> 'actor_email', p_context ->> 'actor_ip',
    p_action, COALESCE(p_context ->> 'category', 'admin'), 'group', p_group::text, left(p_identifier, 255),
    p_before, p_after, 'success',
    jsonb_build_object('request_id', left(p_context ->> 'request_id', 64),
                       'user_agent', p_context ->> 'actor_user_agent',
                       'reason', left(p_context ->> 'reason', 255)));
END $$;

--
-- Name: helios_group_rule_columns(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_group_rule_columns() RETURNS jsonb
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT '{"department": "department", "department_id": "department_id",
           "location": "location", "location_id": "location_id",
           "job_title": "job_title_name", "reports_to": "reports_to_id", "manager_id": "reports_to_id",
           "org_unit_path": "organizational_unit", "employee_type": "employment_type_name",
           "person_type": "person_type", "has_guest_account": "has_guest_account", "cost_center": "cost_center_name", "email": "email"}'::jsonb;
$$;

--
-- Name: FUNCTION helios_group_rule_columns(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.helios_group_rule_columns() IS 'The fields a group rule may use, and the person_directory column each matches. Mirrored by RULE_FIELD_COLUMNS in backend/src/lib/group-rule-fields.ts (a test compares them).';

--
-- Name: helios_group_rule_matches(uuid, text, text, text, boolean, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_group_rule_matches(p_org uuid, p_field text, p_operator text, p_value text, p_case_sensitive boolean DEFAULT false, p_include_nested boolean DEFAULT false) RETURNS uuid[]
    LANGUAGE plpgsql STABLE
    AS $_$
DECLARE
  v_column text := helios_group_rule_columns() ->> p_field;
  v_col    text;
  v_cmp    text;
  v_arg    text;
  v_cond   text;
  v_list   text[];
  v_like   text;
  v_out    uuid[];
BEGIN
  IF v_column IS NULL THEN
    RAISE EXCEPTION 'group rule: unknown field %', p_field USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT (p_operator = ANY (helios_group_rule_operators())) THEN
    RAISE EXCEPTION 'group rule: unknown operator %', p_operator USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_col := quote_ident(v_column) || '::text';
  -- Compare as written, or both sides lower-cased.
  v_cmp := CASE WHEN p_case_sensitive THEN v_col ELSE 'lower(' || v_col || ')' END;
  v_arg := CASE WHEN p_case_sensitive THEN '$2' ELSE 'lower($2)' END;
  -- The value as a LIKE pattern: % and _ in it match themselves.
  v_like := 'replace(replace(replace(' || v_arg || ', ''\'', ''\\''), ''%'', ''\%''), ''_'', ''\_'')';
  IF p_operator NOT IN ('is_empty', 'is_not_empty') AND btrim(COALESCE(p_value, '')) = '' THEN
    RAISE EXCEPTION 'group rule: % needs a value', p_operator USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_list := ARRAY(SELECT CASE WHEN p_case_sensitive THEN btrim(x) ELSE lower(btrim(x)) END
                     FROM unnest(string_to_array(COALESCE(p_value, ''), ',')) AS x);

  CASE p_operator
    WHEN 'equals'       THEN v_cond := v_cmp || ' = ' || v_arg;
    WHEN 'not_equals'   THEN v_cond := '(' || v_col || ' IS NULL OR ' || v_cmp || ' <> ' || v_arg || ')';
    WHEN 'contains'     THEN v_cond := v_cmp || ' LIKE ''%'' || ' || v_like || ' || ''%''';
    WHEN 'not_contains' THEN v_cond := '(' || v_col || ' IS NULL OR ' || v_cmp || ' NOT LIKE ''%'' || ' || v_like || ' || ''%'')';
    WHEN 'starts_with'  THEN v_cond := v_cmp || ' LIKE ' || v_like || ' || ''%''';
    WHEN 'ends_with'    THEN v_cond := v_cmp || ' LIKE ''%'' || ' || v_like;
    WHEN 'regex'        THEN v_cond := v_col || ' ~ $2';
    WHEN 'in_list'      THEN v_cond := v_cmp || ' = ANY ($3)';
    WHEN 'not_in_list'  THEN v_cond := '(' || v_col || ' IS NULL OR ' || v_cmp || ' <> ALL ($3))';
    WHEN 'is_empty'     THEN v_cond := '(' || v_col || ' IS NULL OR ' || v_col || ' = '''')';
    WHEN 'is_not_empty' THEN v_cond := '(' || v_col || ' IS NOT NULL AND ' || v_col || ' <> '''')';
    WHEN 'is_not_under' THEN v_cond := '(' || v_col || ' IS NULL OR ' || v_cmp || ' NOT LIKE ' || v_like || ' || ''%'')';
    WHEN 'is_under' THEN
      IF p_field IN ('department', 'department_id') THEN
        v_cond := 'department_id IN (WITH RECURSIVE t AS (
                     SELECT id FROM departments WHERE organization_id = $1 AND (id::text = $2 OR lower(name) = lower($2))
                     UNION ALL SELECT d.id FROM departments d JOIN t ON d.parent_id = t.id)
                   SELECT id FROM t)';
      ELSIF p_field IN ('location', 'location_id') THEN
        v_cond := 'location_id IN (WITH RECURSIVE t AS (
                     SELECT id FROM locations WHERE organization_id = $1 AND (id::text = $2 OR lower(name) = lower($2))
                     UNION ALL SELECT l.id FROM locations l JOIN t ON l.parent_id = t.id)
                   SELECT id FROM t)';
      ELSIF p_field IN ('reports_to', 'manager_id') THEN
        -- The manager is named by id, address or full name; nested counts
        -- indirect reports too (at most 20 levels).
        v_cond := 'id IN (WITH RECURSIVE m AS (
                     SELECT id FROM person_directory WHERE organization_id = $1
                        AND (id::text = $2 OR lower(email) = lower($2)
                             OR lower(concat(first_name, '' '', last_name)) = lower($2))),
                   r AS (SELECT pd.id, 1 AS depth FROM person_directory pd JOIN m ON pd.reports_to_id = m.id
                          WHERE pd.organization_id = $1
                         UNION ALL
                         SELECT pd.id, r.depth + 1 FROM person_directory pd JOIN r ON pd.reports_to_id = r.id
                          WHERE pd.organization_id = $1 AND $4 AND r.depth < 20)
                   SELECT id FROM r)';
      ELSE
        v_cond := v_cmp || ' LIKE ' || v_like || ' || ''%''';
      END IF;
  END CASE;

  -- An invalid regular expression is an error, not "matches nobody": a rule
  -- that matched nobody would remove every member when applied.
  EXECUTE 'SELECT ARRAY(SELECT id FROM person_directory
                         WHERE organization_id = $1 AND status = ''active'' AND deleted_at IS NULL
                           AND ' || v_cond || ')'
    INTO v_out USING p_org, p_value, v_list, p_include_nested;
  RETURN COALESCE(v_out, '{}'::uuid[]);
END $_$;

--
-- Name: helios_group_rule_operators(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_group_rule_operators() RETURNS text[]
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT ARRAY['equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with',
               'regex', 'in_list', 'not_in_list', 'is_empty', 'is_not_empty', 'is_under', 'is_not_under'];
$$;

--
-- Name: helios_group_rule_people(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_group_rule_people(p_group uuid) RETURNS uuid[]
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
  g       groups%ROWTYPE;
  r       record;
  v_rule  uuid[];
  v_match uuid[];
  v_first boolean := true;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helios_group_rule_people: no such group' USING ERRCODE = 'no_data_found';
  END IF;
  FOR r IN SELECT gr.*, COALESCE(o.case_sensitive, false) AS cs, COALESCE(o.include_nested, false) AS nested
             FROM group_rules gr LEFT JOIN helios_group_rule_options o ON o.rule_id = gr.id
            WHERE gr.group_id = p_group ORDER BY gr.sort_order, gr.created_at LOOP
    v_rule := helios_group_rule_matches(g.organization_id, r.field, r.operator, r.value, r.cs, r.nested);
    IF v_first THEN
      v_match := v_rule;
      v_first := false;
    ELSIF g.rule_logic = 'and' THEN
      v_match := ARRAY(SELECT unnest(v_match) INTERSECT SELECT unnest(v_rule));
    ELSE
      v_match := ARRAY(SELECT unnest(v_match) UNION SELECT unnest(v_rule));
    END IF;
  END LOOP;
  RETURN COALESCE(v_match, '{}'::uuid[]);
END $$;

--
-- Name: helios_is_last_active_owner(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_is_last_active_owner(p_account_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE((
    SELECT a.status = 'active' AND core_account_holds_owner(a.id)
           AND core_active_owner_count(a.organization_id) <= 1
      FROM accounts a WHERE a.id = p_account_id), false);
$$;

--
-- Name: FUNCTION helios_is_last_active_owner(p_account_id uuid); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.helios_is_last_active_owner(p_account_id uuid) IS 'True for the organization''s only active owner. Neither a directory sync nor a deletion takes that account away.';

--
-- Name: helios_lift_suspension(uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_lift_suspension(p_account_id uuid, p_cause text) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_account accounts;
  v_lifted  text;
  v_before  text;
  v_top     helios_account_suspensions;
BEGIN
  SELECT * INTO v_account FROM accounts WHERE id = p_account_id FOR UPDATE;
  DELETE FROM helios_account_suspensions WHERE account_id = p_account_id AND cause = p_cause
  RETURNING reason, status_before INTO v_lifted, v_before;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_account.status IS DISTINCT FROM 'suspended' THEN
    RETURN true;
  END IF;
  -- A suspension Helios did not make (its reason is none of the causes) stays.
  IF v_account.suspended_reason IS DISTINCT FROM v_lifted
     AND NOT EXISTS (SELECT 1 FROM helios_account_suspensions
                      WHERE account_id = p_account_id AND reason = v_account.suspended_reason) THEN
    RETURN true;
  END IF;
  SELECT * INTO v_top FROM helios_account_suspensions WHERE account_id = p_account_id
   ORDER BY helios_suspension_rank(cause), created_at DESC LIMIT 1;
  IF FOUND THEN
    UPDATE accounts SET suspended_reason = v_top.reason, suspended_by = v_top.suspended_by
     WHERE id = p_account_id;
  ELSIF NOT v_account.is_archived THEN
    -- No cause remains: back to what it was (an invited account stays invited).
    UPDATE accounts
       SET status = v_before,
           suspended_at = NULL, suspended_by = NULL, suspended_reason = NULL, suspended_until = NULL
     WHERE id = p_account_id;
  END IF;
  RETURN true;
END $$;

--
-- Name: helios_name_held(jsonb, text, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_name_held(p_names jsonb, p_name text, p_at timestamp with time zone) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT COALESCE(p_at IS NULL OR p_at BETWEEN (p_names #>> ARRAY[lower(btrim(p_name)), '0'])::timestamptz
                                           AND (p_names #>> ARRAY[lower(btrim(p_name)), '1'])::timestamptz, false)
     AND p_names ? lower(btrim(p_name));
$$;

--
-- Name: helios_names_in(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_names_in(p_text text) RETURNS TABLE(name text)
    LANGUAGE sql IMMUTABLE
    AS $$
  -- An address, a Google account id, or a uuid (a Microsoft account id, a person, an account).
  SELECT DISTINCT lower(m[1])
    FROM regexp_matches(p_text, '([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}|[0-9]{15,30})', 'g') m;
$$;

--
-- Name: FUNCTION helios_names_in(p_text text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.helios_names_in(p_text text) IS 'What in a text can name a person: addresses, Google account ids and uuids, in lower case.';

--
-- Name: helios_person_names(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_person_names(p_person_id uuid) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    AS $_$
DECLARE
  v_org     uuid;
  v_left    timestamptz;
  v_google  text[];
  v_ms      text[];
  v_names   jsonb;
BEGIN
  SELECT organization_id, COALESCE(deleted_at, now()) INTO v_org, v_left FROM people WHERE id = p_person_id;
  v_google := ARRAY(
    SELECT external_id FROM platform_accounts WHERE person_id = p_person_id AND source = 'google_workspace'
    UNION SELECT google_workspace_id FROM user_google_snapshots WHERE user_id = p_person_id AND google_workspace_id IS NOT NULL
    UNION SELECT restored_google_workspace_id FROM user_google_snapshots WHERE user_id = p_person_id AND restored_google_workspace_id IS NOT NULL);
  v_ms := ARRAY(SELECT external_id FROM platform_accounts WHERE person_id = p_person_id AND source = 'microsoft_365');
  WITH found AS (
    -- An address, until when it was theirs at least, and whether it is one of their own outside the organization.
    SELECT email AS name, v_left AS left_at, false AS private FROM people WHERE id = p_person_id
    UNION ALL SELECT email, v_left, false FROM accounts WHERE person_id = p_person_id
    UNION ALL SELECT email, v_left, false FROM platform_accounts WHERE person_id = p_person_id
    UNION ALL SELECT a.name, v_left, false FROM gw_synced_users g,
                LATERAL (SELECT g.email AS name UNION ALL SELECT jsonb_array_elements_text(CASE jsonb_typeof(g.raw_data->'aliases') WHEN 'array' THEN g.raw_data->'aliases' ELSE '[]' END)) a
               WHERE g.organization_id = v_org AND g.google_id = ANY (v_google)
    UNION ALL SELECT a.name, v_left, false FROM ms_synced_users m, LATERAL (VALUES (m.upn), (m.email)) a(name)
               WHERE m.organization_id = v_org AND m.ms_id = ANY (v_ms)
    UNION ALL SELECT a.name, v_left, false FROM user_google_snapshots s,
                LATERAL (SELECT s.primary_email AS name UNION ALL SELECT jsonb_array_elements_text(CASE jsonb_typeof(s.snapshot #> '{profile,aliases}') WHEN 'array' THEN s.snapshot #> '{profile,aliases}' ELSE '[]' END)) a
               WHERE s.user_id = p_person_id
    UNION ALL SELECT target_email, v_left, false FROM scheduled_user_actions WHERE user_id = p_person_id
    UNION ALL SELECT email, v_left, false FROM user_requests WHERE user_id = p_person_id
    -- Written down while it was theirs.
    UNION ALL SELECT user_email, created_at, false FROM user_lifecycle_logs WHERE user_id = p_person_id
    UNION ALL SELECT user_email, created_at, false FROM security_events WHERE user_id = p_person_id
    -- Changed from: theirs until then.
    UNION ALL SELECT a.name, l.created_at, false FROM audit_logs l,
                LATERAL (SELECT l.changes_before ->> 'email' AS name
                         UNION ALL SELECT o.value #>> '{}'
                           FROM jsonb_path_query(COALESCE(l.changes_before, '{}'), '$.accounts[*].old_emails[*]') o(value)) a
               WHERE l.organization_id = v_org AND l.target_type = 'person' AND l.target_id = p_person_id::text
                 AND l.action IN ('person.email.update', 'person.email.update.requested')
    UNION ALL SELECT alternate_email, v_left, true FROM helios_person_details WHERE person_id = p_person_id
    UNION ALL SELECT personal_email, v_left, true FROM user_requests WHERE user_id = p_person_id
    UNION ALL SELECT target_personal_email, v_left, true FROM scheduled_user_actions WHERE user_id = p_person_id
  ), names AS (
    SELECT lower(btrim(name)) AS name, max(left_at) AS left_at, bool_and(private) AS private
      FROM found WHERE name LIKE '%_@_%' GROUP BY 1
  ), theirs AS (
    SELECT n.*,
           -- Someone else, or a group, has it now.
           EXISTS (SELECT 1 FROM people p WHERE p.organization_id = v_org AND p.id <> p_person_id AND lower(p.email) = n.name)
           OR EXISTS (SELECT 1 FROM helios_person_details d JOIN people p ON p.id = d.person_id
                       WHERE p.organization_id = v_org AND p.id <> p_person_id AND lower(d.alternate_email) = n.name)
           OR EXISTS (SELECT 1 FROM platform_accounts x WHERE x.organization_id = v_org AND x.person_id <> p_person_id AND lower(x.email) = n.name)
           OR EXISTS (SELECT 1 FROM gw_synced_users g JOIN platform_accounts x ON x.organization_id = v_org AND x.source = 'google_workspace' AND x.external_id = g.google_id
                       WHERE g.organization_id = v_org AND x.person_id <> p_person_id AND lower(g.email) = n.name)
           OR EXISTS (SELECT 1 FROM ms_synced_users m JOIN platform_accounts x ON x.organization_id = v_org AND x.source = 'microsoft_365' AND x.external_id = m.ms_id
                       WHERE m.organization_id = v_org AND x.person_id <> p_person_id AND n.name IN (lower(m.upn), lower(m.email)))
           OR EXISTS (SELECT 1 FROM groups g WHERE g.organization_id = v_org AND lower(g.email) = n.name)
           OR EXISTS (SELECT 1 FROM gw_groups g WHERE g.organization_id = v_org AND lower(g.email) = n.name)
           OR EXISTS (SELECT 1 FROM ms_synced_groups g WHERE g.organization_id = v_org AND lower(g.mail) = n.name) AS taken,
           -- Someone else had it before them.
           (SELECT max(l.created_at) FROM audit_logs l
             WHERE l.organization_id = v_org AND l.target_type = 'person' AND l.target_id <> p_person_id::text
               AND l.action = 'person.email.update.requested' AND l.created_at < n.left_at
               AND EXISTS (SELECT 1 FROM helios_names_in(l.changes_before::text) x WHERE x.name = n.name)) AS had_before
      FROM names n
  )
  SELECT COALESCE(jsonb_object_agg(name, jsonb_build_array(
           COALESCE(had_before, '-infinity'), CASE WHEN taken THEN left_at ELSE 'infinity' END)), '{}')
    INTO v_names
    -- A private address two people share says nothing about which of them is meant.
    FROM theirs WHERE NOT (private AND taken);
  RETURN v_names || COALESCE((SELECT jsonb_object_agg(lower(x), '["-infinity", "infinity"]'::jsonb) FROM unnest(v_google || v_ms) x), '{}');
END $_$;

--
-- Name: FUNCTION helios_person_names(p_person_id uuid); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.helios_person_names(p_person_id uuid) IS 'Every address and every Google or Microsoft account id of a person, now and before, with the time it was theirs. An address someone else or a group has now counts only until the person left it.';

--
-- Name: helios_platform_suspension_reason(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_platform_suspension_reason(p_source text, p_state text) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE p_state WHEN 'suspended' THEN 'Suspended in ' WHEN 'deleted' THEN 'Deleted in ' END
      || CASE p_source WHEN 'google_workspace' THEN 'Google Workspace' ELSE 'Microsoft 365' END;
$$;

--
-- Name: helios_reinstate_account(uuid, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_reinstate_account(p_account_id uuid, p_unblock boolean) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- An administrator's "set active": lifts the administrator's deactivation,
  -- the block only when asked, and a platform cause whose platform account is
  -- no longer suspended or deleted (unlinked or disconnected).
  PERFORM helios_lift_suspension(p_account_id, 'deactivated');
  IF p_unblock THEN
    PERFORM helios_lift_suspension(p_account_id, 'blocked');
  END IF;
  PERFORM helios_lift_suspension(p_account_id, s.cause)
     FROM helios_account_suspensions s JOIN accounts a ON a.id = s.account_id
    WHERE s.account_id = p_account_id AND s.cause IN ('google_workspace', 'microsoft_365')
      AND NOT EXISTS (SELECT 1 FROM platform_accounts pa
                       WHERE pa.person_id = a.person_id AND pa.source = s.cause
                         AND pa.platform_state IN ('suspended', 'deleted'));
  RETURN EXISTS (SELECT 1 FROM accounts WHERE id = p_account_id AND status IN ('active', 'invited'));
END $$;

--
-- Name: helios_remove_group_member(uuid, uuid, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_remove_group_member(p_group uuid, p_person uuid, p_actor uuid, p_context jsonb DEFAULT '{}'::jsonb) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  g       groups%ROWTYPE;
  v_row   group_members%ROWTYPE;
  v_role  text;
  v_email text;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  SELECT role INTO v_role FROM helios_group_member_roles WHERE group_id = p_group AND person_id = p_person;
  DELETE FROM group_members WHERE group_id = p_group AND person_id = p_person
  RETURNING * INTO v_row;
  IF v_row.id IS NULL THEN
    RETURN false;
  END IF;
  SELECT email INTO v_email FROM people WHERE id = p_person;
  PERFORM helios_group_audit(g.organization_id, p_actor, 'group_member.remove', g.id,
    COALESCE(g.email, g.name) || ', member ' || COALESCE(v_email, p_person::text),
    to_jsonb(v_row) || jsonb_build_object('role', v_role), NULL, p_context);
  RETURN true;
END $$;

--
-- Name: helios_reports_to_loops(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_reports_to_loops(p_person_id uuid, p_manager_id uuid) RETURNS boolean
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
  v_current uuid := p_manager_id;
  v_depth   int := 0;
BEGIN
  IF p_manager_id IS NULL THEN
    RETURN false;
  END IF;
  IF p_manager_id = p_person_id THEN
    RETURN true;
  END IF;
  WHILE v_current IS NOT NULL AND v_depth < 1000 LOOP
    SELECT reports_to_id INTO v_current FROM people WHERE id = v_current;
    IF v_current = p_person_id THEN
      RETURN true;
    END IF;
    v_depth := v_depth + 1;
  END LOOP;
  RETURN false;
END $$;

--
-- Name: helios_restore_person(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_restore_person(p_person_id uuid, p_by uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_by uuid;
BEGIN
  v_by := (SELECT id FROM accounts WHERE id = p_by);
  UPDATE people
     SET deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL, restored_at = now(), restored_by = v_by
   WHERE id = p_person_id AND deleted_at IS NOT NULL AND erased_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  -- Lifts the deletion's cause only: a platform's or an administrator's stays.
  PERFORM helios_lift_suspension(a.id, 'person_deleted')
     FROM accounts a WHERE a.person_id = p_person_id;
  RETURN true;
END $$;

--
-- Name: helios_suspend_account(uuid, text, text, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_suspend_account(p_account_id uuid, p_cause text, p_reason text, p_by uuid) RETURNS boolean
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_account accounts;
  v_by      uuid;
  v_ours    boolean;
  v_top     helios_account_suspensions;
BEGIN
  SELECT * INTO v_account FROM accounts WHERE id = p_account_id FOR UPDATE;
  IF NOT FOUND OR v_account.status NOT IN ('active', 'invited', 'suspended') THEN
    RETURN false;
  END IF;
  v_by := (SELECT id FROM accounts WHERE id = p_by);
  -- The account's suspension is Helios's when its reason is one of its causes.
  v_ours := v_account.status = 'suspended' AND EXISTS (
    SELECT 1 FROM helios_account_suspensions WHERE account_id = p_account_id AND reason = v_account.suspended_reason);
  -- The status the account goes back to when no cause remains (invited stays invited).
  INSERT INTO helios_account_suspensions (account_id, cause, reason, suspended_by, status_before)
  VALUES (p_account_id, p_cause, p_reason, v_by,
          CASE WHEN v_account.status IN ('active', 'invited') THEN v_account.status
               ELSE COALESCE((SELECT status_before FROM helios_account_suspensions
                               WHERE account_id = p_account_id LIMIT 1), 'active') END)
  ON CONFLICT (account_id, cause) DO UPDATE
    SET reason = EXCLUDED.reason, suspended_by = EXCLUDED.suspended_by, created_at = now();
  IF v_account.status IN ('active', 'invited') THEN
    UPDATE accounts SET status = 'suspended', suspended_at = now(), suspended_by = v_by, suspended_reason = p_reason
     WHERE id = p_account_id;
  ELSIF v_ours THEN
    -- The reason shown is the weightiest cause: an administrator's before a platform's.
    SELECT * INTO v_top FROM helios_account_suspensions WHERE account_id = p_account_id
     ORDER BY helios_suspension_rank(cause), created_at DESC LIMIT 1;
    UPDATE accounts SET suspended_reason = v_top.reason, suspended_by = v_top.suspended_by
     WHERE id = p_account_id AND suspended_reason IS DISTINCT FROM v_top.reason;
  END IF;
  RETURN true;
END $$;

--
-- Name: helios_suspension_rank(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_suspension_rank(p_cause text) RETURNS integer
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT CASE p_cause WHEN 'blocked' THEN 1 WHEN 'deactivated' THEN 2 WHEN 'person_deleted' THEN 3 ELSE 4 END;
$$;

--
-- Name: helios_sync_group_members(uuid, jsonb, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_sync_group_members(p_group uuid, p_members jsonb, p_actor uuid, p_context jsonb DEFAULT '{}'::jsonb) RETURNS TABLE(added integer, removed integer, unchanged integer)
    LANGUAGE plpgsql
    AS $$
DECLARE
  g         groups%ROWTYPE;
  m         record;
  v_ids     uuid[];
  v_id      uuid;
  v_added   integer := 0;
  v_removed integer := 0;
BEGIN
  SELECT * INTO g FROM groups WHERE id = p_group;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'helios_sync_group_members: no such group' USING ERRCODE = 'no_data_found';
  END IF;
  IF g.external_source IS NULL THEN
    RAISE EXCEPTION 'helios_sync_group_members: only a group with an external_source has synced members'
      USING ERRCODE = 'check_violation';
  END IF;
  p_context := COALESCE(p_context, '{}'::jsonb) || jsonb_build_object('category', COALESCE(p_context ->> 'category', 'sync'));
  v_ids := ARRAY(SELECT DISTINCT (x ->> 'person_id')::uuid FROM jsonb_array_elements(COALESCE(p_members, '[]'::jsonb)) AS x
                  WHERE x ->> 'person_id' IS NOT NULL);
  FOR m IN SELECT DISTINCT ON ((x ->> 'person_id')::uuid) (x ->> 'person_id')::uuid AS person_id, x ->> 'role' AS role
             FROM jsonb_array_elements(COALESCE(p_members, '[]'::jsonb)) AS x
            WHERE x ->> 'person_id' IS NOT NULL LOOP
    IF EXISTS (SELECT 1 FROM people WHERE id = m.person_id AND organization_id = g.organization_id AND deleted_at IS NULL) THEN
      IF helios_add_group_member(p_group, m.person_id, p_actor, 'synced', m.role, p_context) THEN
        v_added := v_added + 1;
      END IF;
    END IF;
  END LOOP;
  FOR v_id IN SELECT person_id FROM group_members
               WHERE group_id = p_group AND membership_source = 'synced' AND NOT (person_id = ANY (v_ids)) LOOP
    IF helios_remove_group_member(p_group, v_id, p_actor, p_context) THEN
      v_removed := v_removed + 1;
    END IF;
  END LOOP;
  UPDATE helios_group_details SET synced_at = now(), updated_at = now() WHERE group_id = p_group;
  RETURN QUERY SELECT v_added, v_removed,
    (SELECT count(*)::int FROM group_members WHERE group_id = p_group AND membership_source = 'synced') - v_added;
END $$;

--
-- Name: helios_sync_writer(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_sync_writer() RETURNS text
    LANGUAGE plpgsql STABLE
    AS $_$
DECLARE
  v text := NULLIF(btrim(current_setting('helios.sync_source', true)), '');
BEGIN
  IF v IS NULL THEN RETURN 'manual'; END IF;
  IF v !~ '^[a-z][a-z0-9_]*$' THEN
    RAISE EXCEPTION 'helios.sync_source must be an integration name, got %', v
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  RETURN v;
END;
$_$;

--
-- Name: FUNCTION helios_sync_writer(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.helios_sync_writer() IS 'The writer of this transaction: manual (a person or any code outside a sync), or the integration named by SET LOCAL helios.sync_source.';

--
-- Name: helios_text_names(jsonb, text, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_text_names(p_names jsonb, p_text text, p_at timestamp with time zone) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT p_text IS NOT NULL AND EXISTS (SELECT 1 FROM helios_names_in(p_text) n WHERE helios_name_held(p_names, n.name, p_at));
$$;

--
-- Name: helios_text_names_erased(uuid, text, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_text_names_erased(p_org uuid, p_text text, p_at timestamp with time zone) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
  SELECT EXISTS (
    SELECT 1 FROM helios_erase_salts s, helios_names_in(p_text) x
     WHERE (p_org IS NULL OR s.organization_id = p_org)
       AND (EXISTS (SELECT 1 FROM helios_erased_names n
                     WHERE n.organization_id = s.organization_id AND n.name_hash = helios_erased_name_hash(s.salt, x.name)
                       AND p_at BETWEEN n.held_from AND n.held_until)
            OR (x.name ~ '^[0-9a-f]{8}-' AND EXISTS (SELECT 1 FROM helios_erased_people e
                     WHERE e.organization_id = s.organization_id AND x.name IN (e.person_id::text, e.account_id::text)))));
$$;

--
-- Name: helios_upsert_external_group(uuid, text, text, text, text, text, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.helios_upsert_external_group(p_org uuid, p_source text, p_external_id text, p_name text, p_email text, p_description text, p_details jsonb DEFAULT '{}'::jsonb) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_id   uuid;
  v_name text := COALESCE(NULLIF(btrim(p_name), ''), NULLIF(p_email, ''), p_external_id);
BEGIN
  IF p_source NOT IN ('google_workspace', 'microsoft_365') OR COALESCE(p_external_id, '') = '' THEN
    RAISE EXCEPTION 'helios_upsert_external_group: a source and an external id are required'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  SELECT id INTO v_id FROM groups
   WHERE organization_id = p_org AND external_source = p_source AND external_id = p_external_id;
  IF EXISTS (SELECT 1 FROM groups WHERE organization_id = p_org AND lower(name) = lower(v_name)
                AND id IS DISTINCT FROM v_id) THEN
    v_name := v_name || ' (' || COALESCE(NULLIF(p_email, ''), p_external_id) || ')';
  END IF;
  IF v_id IS NULL THEN
    BEGIN
      INSERT INTO groups (organization_id, name, description, email, external_source, external_id)
      VALUES (p_org, v_name, NULLIF(p_description, ''), NULLIF(p_email, ''), p_source, p_external_id)
      RETURNING id INTO v_id;
    EXCEPTION WHEN unique_violation THEN
      -- Written meanwhile by another sync or call: use that row.
      SELECT id INTO v_id FROM groups
       WHERE organization_id = p_org AND external_source = p_source AND external_id = p_external_id;
      IF v_id IS NULL THEN
        RAISE;
      END IF;
    END;
  ELSE
    -- A system group (mail forwarding) keeps the name Helios gave it.
    UPDATE groups SET name = CASE WHEN is_system THEN name ELSE v_name END,
                      description = NULLIF(p_description, ''), email = NULLIF(p_email, '')
     WHERE id = v_id
       AND (CASE WHEN is_system THEN name ELSE v_name END, description, email)
           IS DISTINCT FROM (name, NULLIF(p_description, ''), NULLIF(p_email, ''));
  END IF;
  INSERT INTO helios_group_details (group_id, group_type, external_url, metadata, synced_at)
  VALUES (v_id,
          COALESCE(p_details ->> 'group_type', CASE p_source WHEN 'google_workspace' THEN 'google_group' ELSE 'microsoft_group' END),
          p_details ->> 'external_url',
          COALESCE(p_details -> 'metadata', '{}'::jsonb),
          now())
  ON CONFLICT (group_id) DO UPDATE
     SET group_type   = CASE WHEN helios_group_details.group_type LIKE 'system\_%'
                             THEN helios_group_details.group_type ELSE EXCLUDED.group_type END,
         external_url = COALESCE(EXCLUDED.external_url, helios_group_details.external_url),
         metadata     = helios_group_details.metadata || EXCLUDED.metadata,
         synced_at    = now(),
         updated_at   = now();
  RETURN v_id;
END $$;

--
-- Name: initialize_default_custom_fields(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.initialize_default_custom_fields(org_id uuid, created_by_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO custom_field_definitions (
        organization_id, field_key, field_label, display_name, field_type, field_category,
        field_options, placeholder, help_text, display_order, icon_name,
        created_by, is_active
    )
    SELECT org_id, field_key, field_label, field_label, field_type, field_category,
           field_options, placeholder, help_text, display_order, icon_name,
           created_by_id, TRUE
      FROM default_custom_fields
     WHERE field_key IN ('professional_designation', 'preferred_contact', 'office_hours')
    ON CONFLICT (organization_id, field_key) DO NOTHING;
END;
$$;

--
-- Name: initialize_organization_labels(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.initialize_organization_labels() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    PERFORM seed_default_labels(NEW.id);
    RETURN NEW;
END;
$$;

--
-- Name: initialize_user_visibility_settings(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.initialize_user_visibility_settings(p_user_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO user_field_visibility (user_id, field_name, visibility)
  VALUES
    (p_user_id, 'email', 'everyone'),
    (p_user_id, 'phone', 'manager'),
    (p_user_id, 'bio', 'everyone'),
    (p_user_id, 'voice_intro', 'everyone'),
    (p_user_id, 'video_intro', 'everyone'),
    (p_user_id, 'fun_facts', 'everyone'),
    (p_user_id, 'interests', 'everyone'),
    (p_user_id, 'personal_email', 'none')
  ON CONFLICT (user_id, field_name) DO NOTHING;
END;
$$;

--
-- Name: platform_accounts_follow(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.platform_accounts_follow() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_unlinked uuid[];
BEGIN
  -- A Google sign-in link that goes takes the sessions it made with it.
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.source = 'google_workspace' THEN
    IF TG_OP = 'DELETE'
       OR NEW.external_id IS DISTINCT FROM OLD.external_id
       OR NEW.person_id IS DISTINCT FROM OLD.person_id
       OR NEW.platform_state = 'deleted' THEN
      WITH gone AS (
        DELETE FROM auth_accounts
         WHERE provider_id = 'google' AND provider_account_id = OLD.external_id
        RETURNING account_id)
      SELECT array_agg(account_id) INTO v_unlinked FROM gone;
      PERFORM helios_end_google_sessions(v_unlinked);
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.source = 'google_workspace' THEN
    -- A link to this Google account belongs to this person's account only.
    WITH gone AS (
      DELETE FROM auth_accounts l
       WHERE l.provider_id = 'google' AND l.provider_account_id = NEW.external_id
         AND (NEW.person_id IS NULL OR NEW.platform_state = 'deleted'
              OR NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = l.account_id AND a.person_id = NEW.person_id))
      RETURNING account_id)
    SELECT array_agg(account_id) INTO v_unlinked FROM gone;
    PERFORM helios_end_google_sessions(v_unlinked);
  END IF;

  IF NEW.person_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.platform_state IN ('suspended', 'deleted')
     AND (TG_OP = 'INSERT' OR NEW.platform_state IS DISTINCT FROM OLD.platform_state
          OR NEW.person_id IS DISTINCT FROM OLD.person_id) THEN
    -- The platform is one cause of the suspension; others are kept beside it.
    -- The organization's only active owner keeps Helios: a suspension in
    -- Google Workspace or Microsoft 365 alone would leave nobody able to
    -- administer Helios. It is recorded as a critical security event instead.
    PERFORM helios_suspend_account(a.id, NEW.source,
                                   helios_platform_suspension_reason(NEW.source, NEW.platform_state), NULL)
       FROM accounts a WHERE a.person_id = NEW.person_id AND NOT helios_is_last_active_owner(a.id);
    INSERT INTO security_events (organization_id, user_id, event_type, severity, source, title, description, user_email, details)
    SELECT a.organization_id, a.id, 'owner_kept_active', 'critical', NEW.source,
           'Only owner kept active',
           helios_platform_suspension_reason(NEW.source, NEW.platform_state)
             || ', but this is the only active owner, so the Helios account was not suspended. Make another person an owner, then suspend this account in Helios.',
           a.email, jsonb_build_object('platform_state', NEW.platform_state, 'platform_account_id', NEW.id)
      FROM accounts a WHERE a.person_id = NEW.person_id AND helios_is_last_active_owner(a.id);
  ELSIF TG_OP = 'UPDATE' AND NEW.platform_state = 'active' AND OLD.platform_state IN ('suspended', 'deleted') THEN
    -- Lifts this platform's cause only: the account comes back when no cause remains.
    PERFORM helios_lift_suspension(a.id, NEW.source)
       FROM accounts a WHERE a.person_id = NEW.person_id;
  END IF;
  RETURN NEW;
END $$;

--
-- Name: platform_licenses_sync_rule(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.platform_licenses_sync_rule() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_writer text := public.helios_sync_writer();
BEGIN
  IF v_writer = 'manual' THEN
    RAISE EXCEPTION 'platform_licenses: filled by sync only; % refused outside a sync', TG_OP
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.source IS DISTINCT FROM v_writer THEN
      RAISE EXCEPTION 'platform_licenses: the % sync may only add licenses with source %, not %', v_writer, v_writer, NEW.source
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.source <> v_writer THEN
    RAISE EXCEPTION 'platform_licenses: the % sync may only change or remove its own licenses (this one is %)', v_writer, OLD.source
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.source IS DISTINCT FROM OLD.source THEN
    RAISE EXCEPTION 'platform_licenses: source never changes'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    RAISE EXCEPTION 'platform_licenses: organization never changes'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: FUNCTION platform_licenses_sync_rule(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.platform_licenses_sync_rule() IS 'The sync rule: platform_licenses is filled by sync only. A sync (helios.sync_source) adds, changes and removes only rows whose source is its own; source and organization never change; nothing else writes.';

--
-- Name: seed_default_labels(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.seed_default_labels(org_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO custom_labels (organization_id, canonical_name, label_singular, label_plural)
    VALUES
        (org_id, 'entity.user', 'User', 'Users'),
        (org_id, 'entity.workspace', 'Space', 'Spaces'),
        (org_id, 'entity.access_group', 'Group', 'Groups'),
        (org_id, 'entity.policy_container', 'Org Unit', 'Org Units'),
        (org_id, 'entity.device', 'Device', 'Devices')
    ON CONFLICT (organization_id, canonical_name) DO NOTHING;
END;
$$;

--
-- Name: set_media_asset_access_token(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_media_asset_access_token() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.access_token IS NULL OR NEW.access_token = '' THEN
        NEW.access_token := generate_media_asset_token();
    END IF;
    RETURN NEW;
END;
$$;

--
-- Name: training_completions_immutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.training_completions_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('helios.purge_evidence', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'training_completions is append-only (attempted %) — correct a record by appending a new statement, or SET LOCAL helios.purge_evidence = ''on'' to erase a customer',
    TG_OP;
END;
$$;

--
-- Name: training_effective_status(character varying, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.training_effective_status(stored_status character varying, due_at timestamp with time zone) RETURNS character varying
    LANGUAGE sql STABLE
    AS $$
  SELECT CASE
    WHEN stored_status <> 'pending' THEN stored_status
    WHEN due_at IS NULL THEN 'pending'
    WHEN due_at < now() THEN 'overdue'
    ELSE 'pending'
  END;
$$;

--
-- Name: update_connected_app_person_count(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_connected_app_person_count() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
        UPDATE connected_apps
        SET person_count = (
            SELECT COUNT(DISTINCT user_email)
            FROM user_oauth_tokens
            WHERE organization_id = NEW.organization_id
              AND client_id = NEW.client_id
        ), last_seen_at = NOW()
        WHERE organization_id = NEW.organization_id
          AND client_id = NEW.client_id;
        RETURN NEW;
    ELSIF TG_OP = 'DELETE' THEN
        UPDATE connected_apps
        SET person_count = (
            SELECT COUNT(DISTINCT user_email)
            FROM user_oauth_tokens
            WHERE organization_id = OLD.organization_id
              AND client_id = OLD.client_id
        )
        WHERE organization_id = OLD.organization_id
          AND client_id = OLD.client_id;
        RETURN OLD;
    END IF;
    RETURN NULL;
END;
$$;

--
-- Name: update_lifecycle_tasks_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_lifecycle_tasks_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

--
-- Name: update_named_condition_usage(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_named_condition_usage() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- When a rule is created or updated, update usage counts
    IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
        -- Decrement old references if update
        IF TG_OP = 'UPDATE' AND OLD.references_conditions IS NOT NULL THEN
            UPDATE named_conditions
            SET usage_count = usage_count - 1
            WHERE id = ANY(OLD.references_conditions);
        END IF;

        -- Increment new references
        IF NEW.references_conditions IS NOT NULL THEN
            UPDATE named_conditions
            SET usage_count = usage_count + 1
            WHERE id = ANY(NEW.references_conditions);
        END IF;
    END IF;

    -- When a rule is deleted, decrement usage counts
    IF TG_OP = 'DELETE' THEN
        IF OLD.references_conditions IS NOT NULL THEN
            UPDATE named_conditions
            SET usage_count = usage_count - 1
            WHERE id = ANY(OLD.references_conditions);
        END IF;
        RETURN OLD;
    END IF;

    RETURN NEW;
END;
$$;

--
-- Name: update_request_task_counts(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_request_task_counts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  total_count INTEGER;
  completed_count INTEGER;
BEGIN
  -- Get the request_id from either OLD or NEW
  DECLARE
    req_id UUID;
  BEGIN
    IF TG_OP = 'DELETE' THEN
      req_id := OLD.request_id;
    ELSE
      req_id := NEW.request_id;
    END IF;

    IF req_id IS NOT NULL THEN
      SELECT
        COUNT(*),
        COUNT(*) FILTER (WHERE status = 'completed')
      INTO total_count, completed_count
      FROM lifecycle_tasks
      WHERE request_id = req_id;

      UPDATE user_requests
      SET tasks_total = total_count,
          tasks_completed = completed_count,
          status = CASE
            WHEN completed_count = total_count AND total_count > 0 THEN 'completed'
            WHEN completed_count > 0 THEN 'in_progress'
            ELSE status
          END
      WHERE id = req_id;
    END IF;
  END;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

--
-- Name: update_rules_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_rules_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

--
-- Name: update_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;

--
-- Name: update_user_requests_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_user_requests_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

--
-- Name: ai_chat_history; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_chat_history (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    session_id uuid NOT NULL,
    role character varying(20) NOT NULL,
    content text NOT NULL,
    tool_calls jsonb,
    tool_call_id character varying(100),
    tool_name character varying(100),
    page_context character varying(255),
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: ai_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_config (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    primary_endpoint_url character varying(500) NOT NULL,
    primary_api_key_encrypted text,
    primary_model character varying(100) NOT NULL,
    fallback_endpoint_url character varying(500),
    fallback_api_key_encrypted text,
    fallback_model character varying(100),
    tool_call_model character varying(100),
    is_enabled boolean DEFAULT false,
    max_tokens_per_request integer DEFAULT 4096,
    temperature numeric(3,2) DEFAULT 0.7,
    context_window_tokens integer DEFAULT 8000,
    requests_per_minute_limit integer DEFAULT 20,
    tokens_per_day_limit integer DEFAULT 100000,
    mcp_enabled boolean DEFAULT false,
    mcp_server_url character varying(500),
    system_prompt text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    mcp_tools jsonb DEFAULT '{"help": true, "users": true, "groups": true, "reports": true, "commands": true}'::jsonb,
    use_custom_prompt boolean DEFAULT false,
    custom_system_prompt text,
    ai_role character varying(20) DEFAULT 'viewer'::character varying,
    CONSTRAINT ai_config_ai_role_check CHECK (((ai_role)::text = ANY (ARRAY[('viewer'::character varying)::text, ('operator'::character varying)::text, ('admin'::character varying)::text])))
);

--
-- Name: ai_usage_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_usage_log (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    endpoint_used character varying(50),
    model_used character varying(100),
    request_type character varying(50),
    prompt_tokens integer,
    completion_tokens integer,
    total_tokens integer,
    latency_ms integer,
    was_tool_call boolean DEFAULT false,
    tools_invoked text[],
    was_successful boolean DEFAULT true,
    error_message text,
    error_code character varying(50),
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: api_key_usage_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_key_usage_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    api_key_id uuid NOT NULL,
    endpoint character varying(255) NOT NULL,
    method character varying(10) NOT NULL,
    status_code integer,
    response_time_ms integer,
    ip_address inet,
    user_agent text,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: app_access_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.app_access_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    source character varying(20) NOT NULL,
    event_name character varying(100) NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    actor_email character varying(255),
    actor_profile_id character varying(64),
    actor_caller_type character varying(32),
    client_id character varying(255),
    app_name character varying(255),
    org_unit character varying(255),
    old_value character varying(255),
    new_value character varying(255),
    scopes text[],
    scope_risk jsonb,
    google_event_key character varying(255) NOT NULL,
    raw jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE app_access_events; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.app_access_events IS 'Copy of Google report events about third-party app access (requests, refused sign-ins, admin decisions, the unconfigured-apps setting).';

--
-- Name: app_access_policy_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.app_access_policy_state (
    organization_id uuid NOT NULL,
    last_attempt_at timestamp with time zone,
    last_success_at timestamp with time zone,
    last_error text,
    last_error_kind character varying(32),
    policies jsonb,
    truncated boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE app_access_policy_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.app_access_policy_state IS 'Google''s setting for unconfigured third-party apps (Policy API), as last read, and the state of that read.';

--
-- Name: app_access_pull_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.app_access_pull_state (
    organization_id uuid NOT NULL,
    last_attempt_at timestamp with time zone,
    last_success_at timestamp with time zone,
    last_error text,
    covered_from timestamp with time zone,
    truncated boolean DEFAULT false NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE app_access_pull_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.app_access_pull_state IS 'When Helios last read Google''s app access events and how far back the stored copy reaches.';

--
-- Name: automation_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.automation_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    rule_type character varying(50) NOT NULL,
    conditions jsonb NOT NULL,
    priority integer DEFAULT 0,
    is_enabled boolean DEFAULT true,
    nesting_depth integer DEFAULT 0,
    condition_count integer DEFAULT 0,
    references_conditions uuid[] DEFAULT '{}'::uuid[],
    config jsonb DEFAULT '{}'::jsonb,
    last_evaluated_at timestamp with time zone,
    last_match_count integer DEFAULT 0,
    created_by uuid,
    updated_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: TABLE automation_rules; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.automation_rules IS 'Unified rules for dynamic groups, template matching, training assignment, etc.';

--
-- Name: COLUMN automation_rules.rule_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.automation_rules.rule_type IS 'Type: dynamic_group, template_match, training_assign, notification, workflow';

--
-- Name: bulk_operation_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bulk_operation_templates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    operation_type character varying(50) NOT NULL,
    template_data jsonb NOT NULL,
    is_shared boolean DEFAULT false,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: TABLE bulk_operation_templates; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.bulk_operation_templates IS 'Reusable templates for bulk operations';

--
-- Name: bulk_operations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bulk_operations (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    operation_type character varying(50) NOT NULL,
    status character varying(20) DEFAULT 'pending'::character varying,
    total_items integer DEFAULT 0,
    processed_items integer DEFAULT 0,
    failed_items integer DEFAULT 0,
    parameters jsonb DEFAULT '{}'::jsonb,
    results jsonb DEFAULT '[]'::jsonb,
    error_log jsonb DEFAULT '[]'::jsonb,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    operation_name character varying(255),
    input_data jsonb,
    success_count integer DEFAULT 0 NOT NULL,
    failure_count integer DEFAULT 0 NOT NULL,
    error_message text
);

--
-- Name: campaign_analytics_summary; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.campaign_analytics_summary AS
SELECT
    NULL::uuid AS campaign_id,
    NULL::uuid AS organization_id,
    NULL::character varying(255) AS name,
    NULL::character varying(20) AS status,
    NULL::timestamp with time zone AS start_date,
    NULL::timestamp with time zone AS end_date,
    NULL::boolean AS tracking_enabled,
    NULL::bigint AS enrolled_users,
    NULL::bigint AS total_opens,
    NULL::bigint AS unique_opens,
    NULL::bigint AS unique_recipients,
    NULL::numeric AS opens_per_user;

--
-- Name: campaign_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_assignments (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    campaign_id uuid NOT NULL,
    assignment_type character varying(30) NOT NULL,
    target_id uuid,
    target_value character varying(500),
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT campaign_assignments_assignment_type_check CHECK (((assignment_type)::text = ANY (ARRAY[('user'::character varying)::text, ('group'::character varying)::text, ('dynamic_group'::character varying)::text, ('department'::character varying)::text, ('ou'::character varying)::text, ('organization'::character varying)::text])))
);

--
-- Name: connected_apps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.connected_apps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    client_id character varying(255) NOT NULL,
    display_name character varying(255),
    scopes text[],
    risk_level character varying(20) DEFAULT 'unknown'::character varying,
    person_count integer DEFAULT 0,
    first_seen_at timestamp with time zone DEFAULT now(),
    last_seen_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT connected_apps_risk_level_check CHECK (((risk_level)::text = ANY (ARRAY[('low'::character varying)::text, ('medium'::character varying)::text, ('high'::character varying)::text, ('unknown'::character varying)::text])))
);

--
-- Name: TABLE connected_apps; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.connected_apps IS 'Third-party apps that people in the organization have granted access to their accounts';

--
-- Name: custom_field_definitions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_field_definitions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    field_key character varying(100) NOT NULL,
    display_name character varying(255),
    description text,
    field_type character varying(50) NOT NULL,
    entity_type character varying(50) DEFAULT 'user'::character varying NOT NULL,
    options jsonb,
    validation_rules jsonb,
    is_required boolean DEFAULT false,
    is_searchable boolean DEFAULT true,
    is_filterable boolean DEFAULT true,
    display_order integer DEFAULT 0,
    section character varying(100),
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    field_label character varying(255),
    field_category character varying(50) DEFAULT 'general'::character varying,
    is_visible_to_user boolean DEFAULT true,
    is_visible_in_directory boolean DEFAULT true,
    is_visible_in_profile boolean DEFAULT true,
    is_used_in_signatures boolean DEFAULT false,
    field_options jsonb DEFAULT '[]'::jsonb,
    placeholder character varying(255),
    help_text text,
    default_value text,
    icon_name character varying(50),
    max_file_size integer,
    allowed_file_types jsonb DEFAULT '["image/png", "image/jpeg", "image/svg+xml"]'::jsonb,
    image_dimensions jsonb,
    created_by uuid
);

--
-- Name: COLUMN custom_field_definitions.is_used_in_signatures; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.custom_field_definitions.is_used_in_signatures IS 'Whether the field can be used in email signature templates.';

--
-- Name: custom_labels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_labels (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    canonical_name character varying(100) NOT NULL,
    label_singular character varying(30) NOT NULL,
    label_plural character varying(30) NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    created_by uuid,
    updated_by uuid,
    CONSTRAINT custom_labels_label_plural_check CHECK ((char_length((label_plural)::text) <= 30)),
    CONSTRAINT custom_labels_label_plural_check1 CHECK (((label_plural)::text <> ''::text)),
    CONSTRAINT custom_labels_label_singular_check CHECK ((char_length((label_singular)::text) <= 30)),
    CONSTRAINT custom_labels_label_singular_check1 CHECK (((label_singular)::text <> ''::text))
);

--
-- Name: gw_synced_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gw_synced_users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    google_id character varying(255) NOT NULL,
    email character varying(255) NOT NULL,
    given_name character varying(255),
    family_name character varying(255),
    full_name character varying(255),
    is_admin boolean DEFAULT false,
    is_suspended boolean DEFAULT false,
    org_unit_path character varying(255),
    department character varying(255),
    job_title_name character varying(255),
    last_login_time timestamp with time zone,
    creation_time timestamp with time zone,
    raw_data jsonb,
    last_sync_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    is_enrolled_2sv boolean DEFAULT false,
    is_enforced_2sv boolean DEFAULT false
);

--
-- Name: COLUMN gw_synced_users.is_enrolled_2sv; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gw_synced_users.is_enrolled_2sv IS 'Whether user has enrolled in 2-step verification';

--
-- Name: COLUMN gw_synced_users.is_enforced_2sv; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gw_synced_users.is_enforced_2sv IS 'Whether 2-step verification is enforced for user';

--
-- Name: helios_account_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_account_preferences (
    account_id uuid NOT NULL,
    default_view text,
    preferences jsonb DEFAULT '{}'::jsonb NOT NULL,
    user_preferences jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: helios_person_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_person_details (
    person_id uuid NOT NULL,
    bio text,
    timezone text,
    preferred_language text,
    work_phone_extension text,
    professional_designation text,
    professional_designations text,
    linkedin_url text,
    twitter_url text,
    github_username text,
    slack_user_id text,
    jumpcloud_user_id text,
    associate_id text,
    organizational_unit text,
    current_status text,
    profile_completeness integer DEFAULT 0 NOT NULL,
    profile_updated_at timestamp with time zone,
    alternate_email text,
    password_setup_method text,
    scheduled_creation_date timestamp without time zone,
    sync_to_google boolean DEFAULT false NOT NULL,
    sync_to_microsoft365 boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: organization_modules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organization_modules (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    module_id uuid NOT NULL,
    is_enabled boolean DEFAULT false,
    is_configured boolean DEFAULT false,
    config jsonb DEFAULT '{}'::jsonb,
    last_sync_at timestamp with time zone,
    sync_status character varying(50),
    sync_error text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: platform_accounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.platform_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid,
    source text NOT NULL,
    external_id text NOT NULL,
    email text,
    account_purpose text DEFAULT 'person'::text NOT NULL,
    is_guest_account boolean DEFAULT false NOT NULL,
    platform_state text DEFAULT 'active'::text NOT NULL,
    state_changed_at timestamp with time zone,
    sync_status text,
    last_synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT platform_accounts_purpose_check CHECK ((account_purpose = ANY (ARRAY['person'::text, 'shared_mailbox'::text, 'service'::text, 'resource'::text]))),
    CONSTRAINT platform_accounts_source_check CHECK ((source = ANY (ARRAY['google_workspace'::text, 'microsoft_365'::text]))),
    CONSTRAINT platform_accounts_state_check CHECK ((platform_state = ANY (ARRAY['active'::text, 'suspended'::text, 'deleted'::text])))
);

--
-- Name: COLUMN platform_accounts.is_guest_account; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.platform_accounts.is_guest_account IS 'The vendor reports this account as a guest (Microsoft 365: a Guest account, an invitation or an external-user state; Google Workspace: a Workspace guest). Written by the directory sync only. A person with any live guest account has has_guest_account in person_directory.';

--
-- Name: person_directory; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.person_directory AS
 SELECT p.id,
    p.organization_id,
    p.person_type,
    p.company_id,
    p.first_name,
    p.last_name,
    p.preferred_name,
    p.pronouns,
    p.email,
    p.work_phone,
    p.mobile_phone,
    p.photo_url,
    p.job_title_id,
    jt.name AS job_title_name,
    p.department_id,
    dep.name AS department,
    p.location_id,
    loc.name AS location,
    p.employment_type_id,
    et.name AS employment_type_name,
    p.cost_center_id,
    cc.name AS cost_center_name,
    p.reports_to_id,
    p.employee_id,
    p.start_date,
    p.end_date,
    p.notes,
    p.custom_fields,
    p.tags,
    p.created_at,
    p.updated_at,
    p.deleted_at,
    p.deleted_by,
    p.deleted_reason,
    p.erased_at,
    a.id AS account_id,
    a.status AS account_status,
    COALESCE(a.email_verified, false) AS email_verified,
    COALESCE(a.two_factor_enabled, false) AS two_factor_enabled,
    COALESCE(a.must_change_password, false) AS must_change_password,
    a.last_sign_in_at,
    a.suspended_at,
    a.suspended_by,
    a.suspended_reason,
        CASE
            WHEN (a.id IS NULL) THEN NULL::text
            WHEN public.core_account_holds_admin(a.id) THEN 'admin'::text
            ELSE 'user'::text
        END AS role,
    (EXISTS ( SELECT 1
           FROM (public.account_roles ar
             JOIN public.roles r ON ((r.id = ar.role_id)))
          WHERE ((ar.account_id = a.id) AND r.is_built_in AND (r.name = 'owner'::text)))) AS is_owner,
    ((p.person_type = 'contact'::text) AND COALESCE(public.core_account_holds_admin(a.id), false)) AS is_external_admin,
    (COALESCE(g.is_guest_account, false) OR COALESCE(m.is_guest_account, false)) AS has_guest_account,
    g.id AS google_platform_account_id,
    g.external_id AS google_workspace_id,
    g.platform_state AS google_workspace_state,
    g.is_guest_account AS google_workspace_is_guest_account,
    g.sync_status AS google_workspace_sync_status,
    g.last_synced_at AS google_workspace_last_sync,
    m.id AS microsoft_platform_account_id,
    m.external_id AS microsoft_365_id,
    m.email AS microsoft_365_upn,
    m.platform_state AS microsoft_365_state,
    m.is_guest_account AS microsoft_365_is_guest_account,
    m.sync_status AS microsoft_365_sync_status,
    m.last_synced_at AS microsoft_365_last_sync,
    COALESCE(g.account_purpose, m.account_purpose, 'person'::text) AS account_purpose,
        CASE
            WHEN (p.deleted_at IS NOT NULL) THEN 'deleted'::text
            WHEN (a.status = ANY (ARRAY['suspended'::text, 'locked'::text])) THEN 'suspended'::text
            WHEN ((g.platform_state = 'suspended'::text) OR (m.platform_state = 'suspended'::text)) THEN 'suspended'::text
            WHEN ((d.scheduled_creation_date IS NOT NULL) AND (g.id IS NULL) AND (m.id IS NULL)) THEN 'staged'::text
            WHEN (a.status = 'invited'::text) THEN 'invited'::text
            ELSE 'active'::text
        END AS status,
    ((p.deleted_at IS NULL) AND COALESCE((a.status <> ALL (ARRAY['suspended'::text, 'locked'::text, 'deleted'::text])), true) AND (COALESCE(g.platform_state, 'active'::text) <> 'suspended'::text) AND (COALESCE(m.platform_state, 'active'::text) <> 'suspended'::text)) AS is_active,
    d.bio,
    d.timezone,
    d.preferred_language,
    d.work_phone_extension,
    d.professional_designation,
    d.professional_designations,
    d.linkedin_url,
    d.twitter_url,
    d.github_username,
    d.slack_user_id,
    d.jumpcloud_user_id,
    d.associate_id,
    d.organizational_unit,
    d.current_status,
    COALESCE(d.profile_completeness, 0) AS profile_completeness,
    d.profile_updated_at,
    d.alternate_email,
    d.password_setup_method,
    d.scheduled_creation_date,
    COALESCE(d.sync_to_google, false) AS sync_to_google,
    COALESCE(d.sync_to_microsoft365, false) AS sync_to_microsoft365,
    ap.default_view,
    COALESCE(ap.preferences, '{}'::jsonb) AS preferences,
    COALESCE(ap.user_preferences, '{}'::jsonb) AS user_preferences,
    public.helios_account_role_names(a.id) AS role_names
   FROM ((((((((((public.people p
     LEFT JOIN public.accounts a ON ((a.person_id = p.id)))
     LEFT JOIN public.helios_person_details d ON ((d.person_id = p.id)))
     LEFT JOIN public.helios_account_preferences ap ON ((ap.account_id = a.id)))
     LEFT JOIN public.job_titles jt ON ((jt.id = p.job_title_id)))
     LEFT JOIN public.departments dep ON ((dep.id = p.department_id)))
     LEFT JOIN public.locations loc ON ((loc.id = p.location_id)))
     LEFT JOIN public.employment_types et ON ((et.id = p.employment_type_id)))
     LEFT JOIN public.cost_centers cc ON ((cc.id = p.cost_center_id)))
     LEFT JOIN public.platform_accounts g ON (((g.person_id = p.id) AND (g.source = 'google_workspace'::text) AND (g.platform_state <> 'deleted'::text))))
     LEFT JOIN public.platform_accounts m ON (((m.person_id = p.id) AND (m.source = 'microsoft_365'::text) AND (m.platform_state <> 'deleted'::text))))
  WHERE (p.erased_at IS NULL);

--
-- Name: dashboard_stats; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.dashboard_stats AS
 SELECT id AS organization_id,
    name AS organization_name,
    ( SELECT count(*) AS count
           FROM public.person_directory u
          WHERE ((u.organization_id = o.id) AND u.is_active)) AS total_users,
    ( SELECT count(*) AS count
           FROM public.person_directory u
          WHERE ((u.organization_id = o.id) AND (u.role = 'admin'::text))) AS admin_users,
    ( SELECT count(*) AS count
           FROM public.organization_modules om
          WHERE ((om.organization_id = o.id) AND om.is_enabled)) AS enabled_modules,
    ( SELECT count(*) AS count
           FROM public.gw_synced_users gsu
          WHERE (gsu.organization_id = o.id)) AS synced_google_users,
    ( SELECT max(om.last_sync_at) AS max
           FROM public.organization_modules om
          WHERE (om.organization_id = o.id)) AS last_sync,
    (setup_completed_at IS NOT NULL) AS is_setup_complete,
    created_at
   FROM public.organizations o;

--
-- Name: default_custom_fields; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.default_custom_fields (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    field_key character varying(100) NOT NULL,
    field_label character varying(255) NOT NULL,
    field_type character varying(50) NOT NULL,
    field_category character varying(50) DEFAULT 'general'::character varying,
    field_options jsonb DEFAULT '[]'::jsonb,
    placeholder character varying(255),
    help_text text,
    display_order integer DEFAULT 0,
    icon_name character varying(50),
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: TABLE default_custom_fields; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.default_custom_fields IS 'Ready-made custom fields an admin can add to the organisation.';

--
-- Name: email_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    provider character varying(20) NOT NULL,
    purpose character varying(50),
    to_address character varying(320) NOT NULL,
    subject text,
    status character varying(20) NOT NULL,
    error_code character varying(50),
    error_message text,
    provider_message_id text,
    queue_job_id text,
    attempted_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT email_attempts_status_chk CHECK (((status)::text = ANY (ARRAY[('success'::character varying)::text, ('failed'::character varying)::text])))
);

--
-- Name: TABLE email_attempts; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.email_attempts IS 'One row per outgoing email attempt (recipient, subject, outcome). No message bodies or credentials. Kept 90 days.';

--
-- Name: email_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_templates (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    template_key character varying(100) NOT NULL,
    name character varying(255) NOT NULL,
    subject character varying(500) NOT NULL,
    body_html text NOT NULL,
    body_text text,
    variables jsonb DEFAULT '[]'::jsonb,
    is_active boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: google_api_status; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.google_api_status (
    organization_id uuid NOT NULL,
    api character varying(255) NOT NULL,
    enabled boolean,
    error text,
    checked_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE google_api_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.google_api_status IS 'Whether each Google API Helios calls is turned on in the service account''s Cloud project, as last checked.';

--
-- Name: google_scope_grants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.google_scope_grants (
    organization_id uuid NOT NULL,
    scope character varying(255) NOT NULL,
    granted boolean,
    error text,
    checked_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE google_scope_grants; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.google_scope_grants IS 'Which Google scopes the service account was granted, as last checked by a per-scope token exchange.';

--
-- Name: google_sign_in_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.google_sign_in_settings (
    organization_id uuid NOT NULL,
    client_id text NOT NULL,
    secret_envelope text NOT NULL,
    project_id text,
    updated_by uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE google_sign_in_settings; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.google_sign_in_settings IS 'Sign in with Google OAuth client for the organization (D-084). The secret is encrypted in secret_envelope and never returned by the API.';

--
-- Name: group_scenario_builtin_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.group_scenario_builtin_state (
    organization_id uuid NOT NULL,
    builtin_key character varying(100) NOT NULL,
    is_disabled boolean DEFAULT false NOT NULL,
    updated_by uuid,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE group_scenario_builtin_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.group_scenario_builtin_state IS 'Per-organization state of code-defined group scenarios. A row only records a choice; a missing row means enabled.';

--
-- Name: group_scenarios; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.group_scenarios (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    scenario_key character varying(100) NOT NULL,
    name character varying(200) NOT NULL,
    summary text DEFAULT ''::text NOT NULL,
    base_builtin_key character varying(100),
    user_story text DEFAULT ''::text NOT NULL,
    what_happens jsonb DEFAULT '[]'::jsonb NOT NULL,
    outside_senders_see text DEFAULT ''::text NOT NULL,
    members_see text DEFAULT ''::text NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    member_delivery jsonb DEFAULT '{}'::jsonb NOT NULL,
    suggested_aliases jsonb DEFAULT '[]'::jsonb NOT NULL,
    manual_steps jsonb DEFAULT '[]'::jsonb NOT NULL,
    email_checklist jsonb DEFAULT '[]'::jsonb NOT NULL,
    accepts_external_mail boolean DEFAULT false NOT NULL,
    is_disabled boolean DEFAULT false NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE group_scenarios; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.group_scenarios IS 'Admin-defined group scenarios. Keys must not collide with a built-in key (enforced in the service).';

--
-- Name: gw_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gw_credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    service_account_key text NOT NULL,
    admin_email character varying(255) NOT NULL,
    domain character varying(255) NOT NULL,
    scopes text[],
    is_valid boolean DEFAULT false,
    last_validated_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    last_sync_at timestamp with time zone,
    sync_status character varying(50) DEFAULT 'pending'::character varying,
    sync_error text,
    licenses_sync_status text,
    licenses_sync_error text,
    licenses_last_synced_at timestamp with time zone,
    CONSTRAINT gw_credentials_licenses_sync_status_check CHECK ((licenses_sync_status = ANY (ARRAY['completed'::text, 'partial'::text, 'failed'::text])))
);

--
-- Name: COLUMN gw_credentials.sync_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gw_credentials.sync_status IS 'Outcome of the last Google sync attempt: pending, syncing, completed or failed. Mirrors ms_credentials so both platforms report the same way.';

--
-- Name: COLUMN gw_credentials.sync_error; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gw_credentials.sync_error IS 'Why the last Google sync failed, shown to the admin. Cleared on the next success.';

--
-- Name: COLUMN gw_credentials.licenses_sync_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gw_credentials.licenses_sync_status IS 'Outcome of the last licence step of the Google sync: completed, partial (stored, with something not read: licenses_sync_error) or failed (platform_licenses left as it was). NULL until the first one.';

--
-- Name: COLUMN gw_credentials.licenses_sync_error; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gw_credentials.licenses_sync_error IS 'What the last licence step could not read or store, in Helios''s own words (never Google''s text). NULL when it completed.';

--
-- Name: COLUMN gw_credentials.licenses_last_synced_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gw_credentials.licenses_last_synced_at IS 'When the Google sync last stored licences in platform_licenses. A failed step does not move it.';

--
-- Name: gw_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gw_groups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    google_id character varying(255) NOT NULL,
    email character varying(255) NOT NULL,
    name character varying(255),
    description text,
    member_count integer DEFAULT 0,
    raw_data jsonb,
    last_sync_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: gw_org_units; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gw_org_units (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    google_id character varying(255) NOT NULL,
    name character varying(255) NOT NULL,
    path character varying(255) NOT NULL,
    parent_id character varying(255),
    description text,
    raw_data jsonb,
    last_sync_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: helios_account_suspensions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_account_suspensions (
    account_id uuid NOT NULL,
    cause text NOT NULL,
    reason text NOT NULL,
    suspended_by uuid,
    status_before text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT helios_account_suspensions_cause_check CHECK ((cause = ANY (ARRAY['blocked'::text, 'deactivated'::text, 'person_deleted'::text, 'google_workspace'::text, 'microsoft_365'::text]))),
    CONSTRAINT helios_account_suspensions_status_before_check CHECK ((status_before = ANY (ARRAY['active'::text, 'invited'::text])))
);

--
-- Name: helios_api_key_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_api_key_details (
    api_key_id uuid NOT NULL,
    service_config jsonb,
    vendor_config jsonb,
    rate_limit_config jsonb,
    relay_patterns text[] DEFAULT '{}'::text[] NOT NULL
);

--
-- Name: helios_erased_people; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_erased_people (
    person_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    account_id uuid,
    erased_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE helios_erased_people; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_erased_people IS 'Erased people, by id, so helios_audit_entries hides them in rows that cannot change. Their addresses are in helios_erased_names.';

--
-- Name: helios_audit_entries; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.helios_audit_entries AS
 SELECT al.id,
    al.organization_id,
    al.actor_type,
    al.actor_id,
        CASE
            WHEN (x.actor_erased AND (al.actor_type = 'provider'::text)) THEN public.audit_log_provider_name(al.*)
            ELSE public.audit_log_actor_name(al.*)
        END AS actor_name,
        CASE
            WHEN x.actor_erased THEN NULL::text
            ELSE public.audit_log_actor_email(al.*)
        END AS actor_email,
        CASE
            WHEN x.actor_erased THEN NULL::text
            ELSE host(al.actor_ip)
        END AS actor_ip,
    public.audit_log_provider_name(al.*) AS provider_name,
    al.action,
    al.action_category,
    al.target_type,
        CASE
            WHEN (x.mentions AND (al.target_id ~~ '%@%'::text)) THEN '[redacted]'::text
            ELSE al.target_id
        END AS target_id,
        CASE
            WHEN x.target_erased THEN 'Deleted user'::text
            WHEN x.mentions THEN '[redacted]'::text
            ELSE al.target_name
        END AS target_name,
        CASE
            WHEN x.mentions THEN jsonb_build_object('_redacted', 'erased person')
            ELSE al.changes_before
        END AS changes_before,
        CASE
            WHEN x.mentions THEN (jsonb_build_object('_redacted', 'erased person') ||
            CASE
                WHEN (((al.changes_after -> '_audit'::text) -> 'request_id'::text) IS NULL) THEN '{}'::jsonb
                ELSE jsonb_build_object('_audit', jsonb_build_object('request_id', ((al.changes_after -> '_audit'::text) -> 'request_id'::text)))
            END)
            ELSE al.changes_after
        END AS changes_after,
    public.audit_log_changed_fields(al.*) AS changed_fields,
    al.outcome,
    al.created_at,
    al.chain_seq,
    al.previous_hash,
    al.record_hash
   FROM (public.audit_logs al
     CROSS JOIN LATERAL ( SELECT public.helios_audit_mentions_erased(al.*) AS mentions,
            public.helios_audit_actor_erased(al.*) AS actor_erased,
            (EXISTS ( SELECT 1
                   FROM public.helios_erased_people e
                  WHERE ((al.target_id = (e.person_id)::text) OR (al.target_id = (e.account_id)::text)))) AS target_erased) x);

--
-- Name: helios_audit_reviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_audit_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    seq bigint NOT NULL,
    audit_log_id uuid NOT NULL,
    organization_id uuid,
    flagged boolean DEFAULT false NOT NULL,
    reviewed_at timestamp with time zone,
    reviewed_by uuid,
    note text,
    recorded_by uuid,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT helios_audit_reviews_note_length CHECK (((note IS NULL) OR (length(note) <= 2000))),
    CONSTRAINT helios_audit_reviews_reviewed_pair CHECK (((reviewed_at IS NULL) = (reviewed_by IS NULL)))
);

--
-- Name: TABLE helios_audit_reviews; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_audit_reviews IS 'Flag and review history of a core audit_logs entry, append-only: the newest row per entry is its state. Written instead of the entry, which is append-only too.';

--
-- Name: helios_audit_review_state; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.helios_audit_review_state AS
 SELECT DISTINCT ON (audit_log_id) audit_log_id,
    organization_id,
    flagged,
    reviewed_at,
    reviewed_by,
    note,
    recorded_by,
    recorded_at
   FROM public.helios_audit_reviews r
  ORDER BY audit_log_id, seq DESC;

--
-- Name: helios_audit_reviews_seq_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.helios_audit_reviews ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.helios_audit_reviews_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

--
-- Name: helios_department_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_department_details (
    department_id uuid NOT NULL,
    org_unit_id text,
    org_unit_path text,
    auto_sync_to_ou boolean DEFAULT false NOT NULL
);

--
-- Name: helios_erase_salts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_erase_salts (
    organization_id uuid NOT NULL,
    salt text DEFAULT ((gen_random_uuid())::text || (gen_random_uuid())::text) NOT NULL
);

--
-- Name: TABLE helios_erase_salts; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_erase_salts IS 'The salt of the hashes in helios_erased_names.';

--
-- Name: helios_erased_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_erased_files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    person_id uuid NOT NULL,
    storage_path text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE helios_erased_files; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_erased_files IS 'Stored files of erased people that are still to be removed; a row goes when its file is gone.';

--
-- Name: helios_erased_names; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_erased_names (
    organization_id uuid NOT NULL,
    name_hash text NOT NULL,
    person_id uuid NOT NULL,
    held_from timestamp with time zone NOT NULL,
    held_until timestamp with time zone NOT NULL
);

--
-- Name: TABLE helios_erased_names; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_erased_names IS 'Every address and every Google or Microsoft account id an erased person had, as a salted hash, with the time it was theirs: helios_audit_entries hides the entries of that time that hold one.';

--
-- Name: helios_group_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_group_details (
    group_id uuid NOT NULL,
    group_type text DEFAULT 'helios'::text NOT NULL,
    external_url text,
    is_public boolean DEFAULT false NOT NULL,
    allow_external_members boolean DEFAULT false NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    synced_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: TABLE helios_group_details; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_group_details IS 'Helios-only fields of a core group: the kind of group in Google Workspace or Microsoft 365, its link and settings, when a sync last wrote it.';

--
-- Name: helios_group_member_roles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_group_member_roles (
    group_id uuid NOT NULL,
    person_id uuid NOT NULL,
    role text NOT NULL,
    CONSTRAINT helios_group_member_roles_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'manager'::text, 'member'::text])))
);

--
-- Name: TABLE helios_group_member_roles; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_group_member_roles IS 'A member''s role in a Google Workspace group (owner, manager, member). Removed with the membership.';

--
-- Name: helios_group_rule_options; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_group_rule_options (
    rule_id uuid NOT NULL,
    case_sensitive boolean DEFAULT false NOT NULL,
    include_nested boolean DEFAULT false NOT NULL
);

--
-- Name: TABLE helios_group_rule_options; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_group_rule_options IS 'How a group rule compares: case-sensitive text, and for reports_to whether indirect reports count.';

--
-- Name: helios_location_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_location_details (
    location_id uuid NOT NULL,
    location_kind text DEFAULT 'office'::text NOT NULL,
    description text,
    city text,
    state_province text,
    country text,
    latitude numeric(10,8),
    longitude numeric(11,8),
    CONSTRAINT helios_location_details_kind_check CHECK ((location_kind = ANY (ARRAY['headquarters'::text, 'office'::text, 'remote'::text, 'region'::text, 'warehouse'::text, 'datacenter'::text])))
);

--
-- Name: helios_organization_details; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_organization_details (
    organization_id uuid NOT NULL,
    primary_color text,
    secondary_color text,
    address text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: helios_person_holds; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.helios_person_holds (
    person_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    reason text NOT NULL,
    held_by uuid,
    held_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT helios_person_holds_reason CHECK (((length(btrim(reason)) >= 1) AND (length(btrim(reason)) <= 500)))
);

--
-- Name: TABLE helios_person_holds; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.helios_person_holds IS 'People whose details are kept: helios_erase_person() refuses them.';

--
-- Name: lifecycle_action_summary; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lifecycle_action_summary AS
SELECT
    NULL::uuid AS action_id,
    NULL::uuid AS organization_id,
    NULL::uuid AS user_id,
    NULL::character varying(255) AS target_email,
    NULL::character varying(50) AS action_type,
    NULL::character varying(20) AS action_status,
    NULL::timestamp with time zone AS scheduled_for,
    NULL::timestamp with time zone AS started_at,
    NULL::timestamp with time zone AS completed_at,
    NULL::bigint AS total_steps,
    NULL::bigint AS successful_steps,
    NULL::bigint AS failed_steps,
    NULL::bigint AS skipped_steps,
    NULL::bigint AS total_duration_ms,
    NULL::text AS last_error;

--
-- Name: VIEW lifecycle_action_summary; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.lifecycle_action_summary IS 'Aggregated step counts and status for scheduled actions';

--
-- Name: user_lifecycle_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_lifecycle_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid,
    action_id uuid,
    step_name character varying(100),
    step_type character varying(50),
    status character varying(20) NOT NULL,
    details jsonb DEFAULT '{}'::jsonb,
    error_message text,
    duration_ms integer,
    created_at timestamp with time zone DEFAULT now(),
    user_email character varying(255),
    action_type character varying(50),
    action_step character varying(100),
    step_description text,
    step_order integer DEFAULT 0,
    api_request jsonb,
    api_response jsonb,
    target_resource_type character varying(50),
    target_resource_id character varying(255),
    target_resource_name character varying(255),
    error_code character varying(100),
    error_details jsonb,
    is_retry boolean DEFAULT false,
    retry_attempt integer DEFAULT 0,
    triggered_by character varying(50) DEFAULT 'system'::character varying,
    triggered_by_user_id uuid,
    executed_at timestamp with time zone DEFAULT now(),
    ip_address inet,
    user_agent text
);

--
-- Name: lifecycle_activity_feed; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.lifecycle_activity_feed AS
 SELECT l.id,
    l.organization_id,
    l.action_id,
    l.user_id,
    l.user_email,
    COALESCE(public.person_display_name(u.*), (l.user_email)::text) AS user_display_name,
    l.action_type,
    l.action_step,
    l.step_description,
    l.status,
    l.executed_at,
    l.triggered_by,
    COALESCE(public.person_display_name(t.*), (l.triggered_by)::text) AS triggered_by_name
   FROM ((public.user_lifecycle_logs l
     LEFT JOIN public.people u ON ((u.id = l.user_id)))
     LEFT JOIN public.people t ON ((t.id = l.triggered_by_user_id)))
  ORDER BY l.executed_at DESC;

--
-- Name: lifecycle_tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.lifecycle_tasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    request_id uuid,
    user_id uuid,
    title character varying(255) NOT NULL,
    description text,
    category character varying(50),
    assignee_type character varying(20) NOT NULL,
    assignee_id uuid,
    assignee_role character varying(50),
    trigger_type character varying(30),
    trigger_offset_days integer DEFAULT 0,
    due_date date,
    status character varying(20) DEFAULT 'pending'::character varying,
    completed_at timestamp with time zone,
    completed_by uuid,
    completion_notes text,
    action_type character varying(50),
    action_config jsonb,
    scheduled_action_id uuid,
    sequence_order integer DEFAULT 0,
    depends_on_task_id uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    reminder_sent_at timestamp with time zone,
    overdue_sent_at timestamp with time zone,
    CONSTRAINT lifecycle_tasks_assignee_type_check CHECK (((assignee_type)::text = ANY (ARRAY[('user'::character varying)::text, ('manager'::character varying)::text, ('hr'::character varying)::text, ('it'::character varying)::text, ('system'::character varying)::text]))),
    CONSTRAINT lifecycle_tasks_status_check CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('in_progress'::character varying)::text, ('completed'::character varying)::text, ('skipped'::character varying)::text, ('blocked'::character varying)::text])))
);

--
-- Name: TABLE lifecycle_tasks; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.lifecycle_tasks IS 'Tasks assigned to parties (user, manager, hr, it, system) during lifecycle processes';

--
-- Name: COLUMN lifecycle_tasks.assignee_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.lifecycle_tasks.assignee_type IS 'Type of assignee: user, manager, hr, it, or system';

--
-- Name: COLUMN lifecycle_tasks.trigger_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.lifecycle_tasks.trigger_type IS 'When task is triggered: on_approval, days_before_start, on_start, days_after_start';

--
-- Name: COLUMN lifecycle_tasks.trigger_offset_days; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.lifecycle_tasks.trigger_offset_days IS 'Days offset from trigger (negative for before, positive for after)';

--
-- Name: COLUMN lifecycle_tasks.action_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.lifecycle_tasks.action_type IS 'For system tasks: create_account, add_to_group, send_email, etc.';

--
-- Name: COLUMN lifecycle_tasks.reminder_sent_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.lifecycle_tasks.reminder_sent_at IS 'When the due-soon reminder was sent.';

--
-- Name: COLUMN lifecycle_tasks.overdue_sent_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.lifecycle_tasks.overdue_sent_at IS 'When the overdue notice was sent.';

--
-- Name: login_activity; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.login_activity (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_email character varying(255) NOT NULL,
    user_id character varying(255),
    login_timestamp timestamp with time zone NOT NULL,
    login_type character varying(50),
    ip_address inet NOT NULL,
    user_agent text,
    is_suspicious boolean DEFAULT false,
    is_successful boolean DEFAULT true,
    failure_reason character varying(255),
    country_code character varying(2),
    country_name character varying(100),
    city character varying(100),
    region character varying(100),
    latitude numeric(10,7),
    longitude numeric(10,7),
    timezone character varying(50),
    isp character varying(255),
    source character varying(20) DEFAULT 'google'::character varying NOT NULL,
    raw_event jsonb,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT login_activity_valid_source CHECK (((source)::text = ANY (ARRAY[('google'::character varying)::text, ('microsoft'::character varying)::text, ('internal'::character varying)::text])))
);

--
-- Name: TABLE login_activity; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.login_activity IS 'Login events from identity providers with GeoIP data for security monitoring';

--
-- Name: login_activity_by_country; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.login_activity_by_country AS
 SELECT organization_id,
    country_code,
    country_name,
    count(*) AS login_count,
    count(DISTINCT user_email) AS unique_users,
    count(*) FILTER (WHERE is_suspicious) AS suspicious_count,
    max(login_timestamp) AS last_sign_in_at,
    (array_agg(latitude ORDER BY login_timestamp DESC))[1] AS latitude,
    (array_agg(longitude ORDER BY login_timestamp DESC))[1] AS longitude
   FROM public.login_activity
  WHERE (country_code IS NOT NULL)
  GROUP BY organization_id, country_code, country_name;

--
-- Name: login_activity_pull_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.login_activity_pull_state (
    organization_id uuid NOT NULL,
    unread_from timestamp with time zone,
    unread_to timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT login_activity_pull_state_unread_span CHECK (((unread_from IS NULL) = (unread_to IS NULL)))
);

--
-- Name: TABLE login_activity_pull_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.login_activity_pull_state IS 'The part of Google''s login history a pull stopped short of reading; the next pull reads it.';

--
-- Name: mail_search_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.mail_search_jobs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    created_by uuid,
    created_by_email character varying(320),
    search_by character varying(20) NOT NULL,
    search_value text NOT NULL,
    date_from date,
    date_to date,
    gmail_query text NOT NULL,
    status character varying(20) DEFAULT 'running'::character varying NOT NULL,
    mailboxes_searched integer DEFAULT 0 NOT NULL,
    mailboxes_failed integer DEFAULT 0 NOT NULL,
    match_count integer DEFAULT 0 NOT NULL,
    truncated boolean DEFAULT false NOT NULL,
    error_message text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT mail_search_jobs_search_by_chk CHECK (((search_by)::text = ANY (ARRAY[('sender'::character varying)::text, ('subject'::character varying)::text, ('messageId'::character varying)::text]))),
    CONSTRAINT mail_search_jobs_status_chk CHECK (((status)::text = ANY (ARRAY[('running'::character varying)::text, ('completed'::character varying)::text, ('partial'::character varying)::text, ('failed'::character varying)::text])))
);

--
-- Name: TABLE mail_search_jobs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.mail_search_jobs IS 'Mail Search jobs (D-083): who searched for which message, and the outcome. Message bodies are never stored.';

--
-- Name: mail_search_matches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.mail_search_matches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    job_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    mailbox character varying(320) NOT NULL,
    gmail_message_id character varying(64) NOT NULL,
    rfc822_message_id text,
    sender text,
    subject text,
    message_date text,
    state character varying(20) DEFAULT 'found'::character varying NOT NULL,
    last_error text,
    trashed_at timestamp with time zone,
    trashed_by uuid,
    restored_at timestamp with time zone,
    restored_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mail_search_matches_state_chk CHECK (((state)::text = ANY (ARRAY[('found'::character varying)::text, ('trashed'::character varying)::text, ('restored'::character varying)::text])))
);

--
-- Name: TABLE mail_search_matches; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.mail_search_matches IS 'Copies of a message a Mail Search job found, one per mailbox, and what was done to each. Headers only, never the body.';

--
-- Name: media_asset_folders; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.media_asset_folders (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    path character varying(500) NOT NULL,
    parent_id uuid,
    drive_folder_id character varying(100),
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: media_asset_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.media_asset_settings (
    organization_id uuid NOT NULL,
    storage_backend character varying(20) DEFAULT 'google_drive'::character varying NOT NULL,
    drive_shared_drive_id character varying(100),
    drive_root_folder_id character varying(100),
    cache_ttl_seconds integer DEFAULT 3600,
    max_file_size_mb integer DEFAULT 10,
    allowed_mime_types text[] DEFAULT ARRAY['image/png'::text, 'image/jpeg'::text, 'image/gif'::text, 'image/webp'::text, 'image/svg+xml'::text, 'image/x-icon'::text],
    is_configured boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: media_assets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.media_assets (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    storage_type character varying(20) DEFAULT 'google_drive'::character varying NOT NULL,
    storage_path character varying(500) NOT NULL,
    name character varying(255) NOT NULL,
    filename character varying(255) NOT NULL,
    mime_type character varying(100) NOT NULL,
    size_bytes bigint,
    folder_id uuid,
    category character varying(50),
    access_token character varying(100) NOT NULL,
    is_public boolean DEFAULT true,
    access_count integer DEFAULT 0,
    last_accessed_at timestamp with time zone,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: modules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.modules (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    name character varying(255) NOT NULL,
    slug character varying(255) NOT NULL,
    description text,
    icon character varying(255),
    version character varying(50) NOT NULL,
    is_available boolean DEFAULT true,
    config_schema jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: ms_credentials; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ms_credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    microsoft_tenant_id character varying(64) NOT NULL,
    client_id character varying(64) NOT NULL,
    client_secret_encrypted text NOT NULL,
    is_active boolean DEFAULT true,
    last_sync_at timestamp with time zone,
    sync_status character varying(50) DEFAULT 'pending'::character varying,
    sync_error text,
    access_token_encrypted text,
    token_expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    created_by uuid
);

--
-- Name: ms_group_memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ms_group_memberships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    group_id uuid NOT NULL,
    user_id uuid NOT NULL,
    membership_type character varying(50) DEFAULT 'member'::character varying,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: ms_synced_groups; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ms_synced_groups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    ms_id character varying(64) NOT NULL,
    display_name character varying(255) NOT NULL,
    description text,
    mail character varying(255),
    mail_enabled boolean DEFAULT false,
    security_enabled boolean DEFAULT true,
    group_types jsonb,
    member_count integer DEFAULT 0,
    raw_data jsonb,
    last_sync_at timestamp with time zone,
    sync_hash character varying(64),
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: ms_synced_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ms_synced_users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    ms_id character varying(64) NOT NULL,
    upn character varying(255),
    display_name character varying(255),
    given_name character varying(255),
    surname character varying(255),
    email character varying(255),
    job_title_name character varying(255),
    department character varying(255),
    office_location character varying(255),
    company_name character varying(255),
    mobile_phone character varying(50),
    business_phones jsonb,
    is_account_enabled boolean DEFAULT true,
    is_admin boolean DEFAULT false,
    assigned_licenses jsonb,
    raw_data jsonb,
    last_sync_at timestamp with time zone,
    sync_hash character varying(64),
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: named_conditions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.named_conditions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(100) NOT NULL,
    display_name character varying(255) NOT NULL,
    description text,
    conditions jsonb NOT NULL,
    nesting_depth integer DEFAULT 0,
    references_conditions uuid[] DEFAULT '{}'::uuid[],
    usage_count integer DEFAULT 0,
    created_by uuid,
    updated_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: TABLE named_conditions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.named_conditions IS 'Reusable condition blocks that can be referenced by automation rules';

--
-- Name: COLUMN named_conditions.nesting_depth; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.named_conditions.nesting_depth IS 'How deep the condition nesting goes (max 3 allowed)';

--
-- Name: offboarding_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offboarding_templates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    drive_action character varying(50) DEFAULT 'transfer_manager'::character varying,
    drive_transfer_to_user_id uuid,
    drive_archive_shared_drive_id character varying(100),
    drive_delete_after_days integer DEFAULT 90,
    email_action character varying(50) DEFAULT 'forward_manager'::character varying,
    email_forward_to_user_id uuid,
    email_forward_duration_days integer,
    email_auto_reply_message text,
    email_auto_reply_subject character varying(500),
    calendar_decline_future_meetings boolean DEFAULT true,
    calendar_transfer_meeting_ownership boolean DEFAULT true,
    calendar_transfer_to_manager boolean DEFAULT true,
    calendar_transfer_to_user_id uuid,
    remove_from_all_groups boolean DEFAULT true,
    remove_from_shared_drives boolean DEFAULT false,
    revoke_oauth_tokens boolean DEFAULT true,
    revoke_app_passwords boolean DEFAULT false,
    sign_out_all_devices boolean DEFAULT true,
    reset_password boolean DEFAULT true,
    remove_signature boolean DEFAULT true,
    set_offboarding_signature boolean DEFAULT false,
    offboarding_signature_text text,
    wipe_mobile_devices boolean DEFAULT false,
    wipe_requires_confirmation boolean DEFAULT false,
    account_action character varying(50) DEFAULT 'suspend_immediately'::character varying,
    delete_account boolean DEFAULT false,
    delete_after_days integer DEFAULT 90,
    license_action character varying(50) DEFAULT 'remove_on_suspension'::character varying,
    notify_manager boolean DEFAULT false,
    notify_it_admin boolean DEFAULT false,
    notify_hr boolean DEFAULT false,
    notification_email_addresses text[] DEFAULT '{}'::text[],
    notification_message text,
    is_active boolean DEFAULT true,
    is_default boolean DEFAULT false,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    timeline jsonb DEFAULT '[]'::jsonb,
    email_auto_reply_enabled boolean DEFAULT false NOT NULL,
    email_delegate_enabled boolean DEFAULT true NOT NULL,
    email_release_address boolean DEFAULT false NOT NULL,
    email_release_prefix character varying(40) DEFAULT 'deprovisioned'::character varying NOT NULL,
    email_release_group_enabled boolean DEFAULT true NOT NULL,
    email_release_group_name character varying(100) DEFAULT '{{full_name}} (offboarded)'::character varying NOT NULL
);

--
-- Name: COLUMN offboarding_templates.timeline; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.offboarding_templates.timeline IS 'Timeline of actions with triggers and offsets for lifecycle automation';

--
-- Name: COLUMN offboarding_templates.email_release_address; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.offboarding_templates.email_release_address IS 'Rename the account to <prefix>.<user>@domain and free the old address';

--
-- Name: COLUMN offboarding_templates.email_release_group_enabled; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.offboarding_templates.email_release_group_enabled IS 'Create a group on the freed address delivering to the forwarding target';

--
-- Name: COLUMN offboarding_templates.email_release_group_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.offboarding_templates.email_release_group_name IS 'Display name of the group on the freed address: a pattern with {{full_name}}, {{first_name}}, {{last_name}}';

--
-- Name: onboarding_requests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.onboarding_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    type character varying(50) NOT NULL,
    status character varying(50) DEFAULT 'pending'::character varying NOT NULL,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    requester_id uuid,
    approver_id uuid,
    comments text,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT onboarding_requests_status_check CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('approved'::character varying)::text, ('rejected'::character varying)::text, ('completed'::character varying)::text]))),
    CONSTRAINT onboarding_requests_type_check CHECK (((type)::text = ANY (ARRAY[('onboarding'::character varying)::text, ('offboarding'::character varying)::text])))
);

--
-- Name: TABLE onboarding_requests; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.onboarding_requests IS 'Stores onboarding/offboarding requests submitted by HR for admin approval';

--
-- Name: onboarding_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.onboarding_templates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    department_id uuid,
    google_license_sku character varying(100),
    google_org_unit_path character varying(500),
    google_services jsonb DEFAULT '{"chat": true, "docs": true, "meet": true, "drive": true, "gmail": true, "sheets": true, "slides": true, "calendar": true}'::jsonb,
    group_ids uuid[] DEFAULT '{}'::uuid[],
    shared_drive_access jsonb DEFAULT '[]'::jsonb,
    calendar_subscriptions text[] DEFAULT '{}'::text[],
    signature_template_id uuid,
    default_job_title character varying(255),
    default_manager_id uuid,
    send_welcome_email boolean DEFAULT true,
    welcome_email_subject character varying(500) DEFAULT 'Welcome to {{company_name}}'::character varying,
    welcome_email_body text,
    is_active boolean DEFAULT true,
    is_default boolean DEFAULT false,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    timeline jsonb DEFAULT '[]'::jsonb,
    create_in_microsoft boolean DEFAULT false,
    microsoft_license_sku character varying(255)
);

--
-- Name: COLUMN onboarding_templates.timeline; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.onboarding_templates.timeline IS 'Timeline of actions with triggers and offsets for lifecycle automation';

--
-- Name: COLUMN onboarding_templates.create_in_microsoft; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.onboarding_templates.create_in_microsoft IS 'Create the onboarded user in Microsoft 365 / Entra ID';

--
-- Name: COLUMN onboarding_templates.microsoft_license_sku; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.onboarding_templates.microsoft_license_sku IS 'M365 license to assign on onboarding (a platform_licenses row of source microsoft_365: its id, external_id (the skuId) or sku_code (the skuPartNumber))';

--
-- Name: org_chart_members; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.org_chart_members AS
 SELECT id,
    organization_id,
    person_type,
    company_id,
    first_name,
    last_name,
    preferred_name,
    pronouns,
    email,
    work_phone,
    mobile_phone,
    photo_url,
    job_title_id,
    job_title_name,
    department_id,
    department,
    location_id,
    location,
    employment_type_id,
    employment_type_name,
    cost_center_id,
    cost_center_name,
    reports_to_id,
    employee_id,
    start_date,
    end_date,
    notes,
    custom_fields,
    tags,
    created_at,
    updated_at,
    deleted_at,
    deleted_by,
    deleted_reason,
    erased_at,
    account_id,
    account_status,
    email_verified,
    two_factor_enabled,
    must_change_password,
    last_sign_in_at,
    suspended_at,
    suspended_by,
    suspended_reason,
    role,
    is_owner,
    is_external_admin,
    has_guest_account,
    google_platform_account_id,
    google_workspace_id,
    google_workspace_state,
    google_workspace_is_guest_account,
    google_workspace_sync_status,
    google_workspace_last_sync,
    microsoft_platform_account_id,
    microsoft_365_id,
    microsoft_365_upn,
    microsoft_365_state,
    microsoft_365_is_guest_account,
    microsoft_365_sync_status,
    microsoft_365_last_sync,
    account_purpose,
    status,
    is_active,
    bio,
    timezone,
    preferred_language,
    work_phone_extension,
    professional_designation,
    professional_designations,
    linkedin_url,
    twitter_url,
    github_username,
    slack_user_id,
    jumpcloud_user_id,
    associate_id,
    organizational_unit,
    current_status,
    profile_completeness,
    profile_updated_at,
    alternate_email,
    password_setup_method,
    scheduled_creation_date,
    sync_to_google,
    sync_to_microsoft365,
    default_view,
    preferences,
    user_preferences
   FROM public.person_directory
  WHERE (is_active AND (deleted_at IS NULL) AND (person_type = 'staff'::text) AND (account_purpose = 'person'::text));

--
-- Name: organization_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.organization_settings (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    key character varying(255) NOT NULL,
    value text,
    is_sensitive boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    training_contract_enabled boolean DEFAULT false NOT NULL
);

--
-- Name: COLUMN organization_settings.training_contract_enabled; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.organization_settings.training_contract_enabled IS 'Training contract v1 endpoints and webhooks. Default false; the contract is frozen but inert until an admin enables it.';

--
-- Name: password_setup_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.password_setup_tokens (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    account_id uuid NOT NULL,
    token character varying(255),
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    created_by uuid,
    used boolean DEFAULT false,
    token_hash character varying(64)
);

--
-- Name: COLUMN password_setup_tokens.token; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.password_setup_tokens.token IS 'No longer written. NULL on every row since migration 126; see token_hash.';

--
-- Name: COLUMN password_setup_tokens.token_hash; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.password_setup_tokens.token_hash IS 'SHA-256 (lower-case hex) of the setup token. The token itself is not stored.';

--
-- Name: platform_licenses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.platform_licenses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    source text NOT NULL,
    external_id text NOT NULL,
    name text NOT NULL,
    sku_code text,
    seat_unit text DEFAULT 'seat'::text NOT NULL,
    seat_count integer,
    seats_assigned integer,
    seats_available integer,
    seat_count_reported_on date,
    service_plans jsonb DEFAULT '[]'::jsonb NOT NULL,
    raw_data jsonb,
    last_synced_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT platform_licenses_external_id_check CHECK ((btrim(external_id) <> ''::text)),
    CONSTRAINT platform_licenses_name_check CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT platform_licenses_seat_count_check CHECK (((seat_count IS NULL) OR (seat_count >= 0))),
    CONSTRAINT platform_licenses_seat_count_reported_on_check CHECK (((seat_count_reported_on IS NULL) OR (seat_count IS NOT NULL))),
    CONSTRAINT platform_licenses_seats_assigned_check CHECK (((seats_assigned IS NULL) OR (seats_assigned >= 0))),
    CONSTRAINT platform_licenses_seats_available_check CHECK (((seats_available IS NULL) OR (seats_available >= 0))),
    CONSTRAINT platform_licenses_source_check CHECK ((source = ANY (ARRAY['google_workspace'::text, 'microsoft_365'::text])))
);

--
-- Name: TABLE platform_licenses; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.platform_licenses IS 'A license Google Workspace or Microsoft 365 reports for the tenant. Filled by sync only (platform_licenses_sync_rule()): each sync writes its own source in one transaction and removes the rows the vendor no longer reports.';

--
-- Name: COLUMN platform_licenses.external_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.platform_licenses.external_id IS 'The vendor''s product ID: the Microsoft Graph skuId, or productId/skuId for Google Workspace.';

--
-- Name: COLUMN platform_licenses.sku_code; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.platform_licenses.sku_code IS 'The vendor''s short code for the product (Microsoft skuPartNumber, e.g. ENTERPRISEPACK).';

--
-- Name: COLUMN platform_licenses.seat_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.platform_licenses.seat_count IS 'Seats the tenant has; NULL when the vendor does not report it.';

--
-- Name: COLUMN platform_licenses.seat_count_reported_on; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.platform_licenses.seat_count_reported_on IS 'The day seat_count is for, when the vendor reports the total for a past day (the date of Google''s usage report). NULL for Microsoft 365, whose total is as current as last_synced_at.';

--
-- Name: public_assets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.public_assets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    asset_key character varying(255) NOT NULL,
    asset_type character varying(50) NOT NULL,
    module_source character varying(50),
    file_name character varying(255) NOT NULL,
    original_file_name character varying(255),
    file_path text NOT NULL,
    cdn_url text,
    public_url text,
    mime_type character varying(100),
    file_size_bytes bigint,
    width integer,
    height integer,
    has_sizes boolean DEFAULT false,
    aspect_ratio numeric(10,4),
    usage_count integer DEFAULT 0,
    download_count integer DEFAULT 0,
    last_accessed_at timestamp with time zone,
    is_active boolean DEFAULT true,
    tags text[],
    uploaded_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: relay_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.relay_config (
    organization_id uuid NOT NULL,
    relay_enabled boolean DEFAULT false NOT NULL,
    writes_enabled boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: relay_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.relay_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    effect character varying(10) NOT NULL,
    match_pattern character varying(255) NOT NULL,
    group_id uuid,
    subject_allow_privileged boolean DEFAULT false NOT NULL,
    subject_org_units jsonb,
    expires_at timestamp with time zone,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT relay_rules_effect_check CHECK (((effect)::text = ANY (ARRAY[('allow'::character varying)::text, ('deny'::character varying)::text])))
);

--
-- Name: rule_evaluation_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.rule_evaluation_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    rule_id uuid,
    rule_type character varying(50) NOT NULL,
    facts jsonb NOT NULL,
    matched boolean NOT NULL,
    result jsonb,
    triggered_by character varying(100),
    user_id uuid,
    evaluation_time_ms integer,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: TABLE rule_evaluation_log; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.rule_evaluation_log IS 'Audit log of rule evaluations for debugging';

--
-- Name: scheduled_user_actions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scheduled_user_actions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid,
    target_email character varying(255),
    target_first_name character varying(255),
    target_last_name character varying(255),
    target_personal_email character varying(255),
    action_type character varying(50) NOT NULL,
    onboarding_template_id uuid,
    offboarding_template_id uuid,
    action_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    config_overrides jsonb DEFAULT '{}'::jsonb,
    scheduled_for timestamp with time zone NOT NULL,
    is_recurring boolean DEFAULT false,
    recurrence_interval character varying(50),
    recurrence_until timestamp with time zone,
    last_recurrence_at timestamp with time zone,
    status character varying(20) DEFAULT 'pending'::character varying,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    total_steps integer DEFAULT 0,
    completed_steps integer DEFAULT 0,
    current_step character varying(100),
    error_message text,
    error_details jsonb,
    retry_count integer DEFAULT 0,
    max_retries integer DEFAULT 3,
    next_retry_at timestamp with time zone,
    requires_approval boolean DEFAULT false,
    approved_by uuid,
    approved_at timestamp with time zone,
    approval_notes text,
    rejected_by uuid,
    rejected_at timestamp with time zone,
    rejection_reason text,
    depends_on_action_id uuid,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    cancelled_by uuid,
    cancelled_at timestamp with time zone,
    cancellation_reason text,
    CONSTRAINT check_action_type CHECK (((action_type)::text = ANY (ARRAY[('onboard'::character varying)::text, ('offboard'::character varying)::text, ('suspend'::character varying)::text, ('unsuspend'::character varying)::text, ('delete'::character varying)::text, ('restore'::character varying)::text]))),
    CONSTRAINT check_status CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('in_progress'::character varying)::text, ('completed'::character varying)::text, ('failed'::character varying)::text, ('cancelled'::character varying)::text, ('skipped'::character varying)::text])))
);

--
-- Name: security_2fa_summary; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.security_2fa_summary AS
 SELECT organization_id,
    count(*) AS total_users,
    count(*) FILTER (WHERE (is_enrolled_2sv = true)) AS enrolled_users,
    count(*) FILTER (WHERE (is_enrolled_2sv = false)) AS not_enrolled_users,
    round((((count(*) FILTER (WHERE (is_enrolled_2sv = true)))::numeric / (NULLIF(count(*), 0))::numeric) * (100)::numeric), 1) AS enrollment_percentage
   FROM public.gw_synced_users
  WHERE (is_suspended = false)
  GROUP BY organization_id;

--
-- Name: VIEW security_2fa_summary; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.security_2fa_summary IS 'Aggregated 2FA enrollment statistics per organization';

--
-- Name: security_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.security_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid,
    event_type character varying(50) NOT NULL,
    severity character varying(20) DEFAULT 'info'::character varying NOT NULL,
    source character varying(50),
    description text,
    metadata jsonb DEFAULT '{}'::jsonb,
    ip_address inet,
    user_agent text,
    is_resolved boolean DEFAULT false,
    resolved_at timestamp with time zone,
    resolved_by uuid,
    resolution_notes text,
    created_at timestamp with time zone DEFAULT now(),
    user_email character varying(255),
    title character varying(255),
    details jsonb DEFAULT '{}'::jsonb,
    acknowledged boolean DEFAULT false,
    acknowledged_by uuid,
    acknowledged_at timestamp without time zone,
    acknowledged_note text,
    actor_id uuid,
    actor_email character varying(255),
    actor_name character varying(255)
);

--
-- Name: signature_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signature_assignments (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    template_id uuid NOT NULL,
    assignment_type character varying(30) NOT NULL,
    target_id uuid,
    target_value character varying(500),
    priority integer DEFAULT 100,
    is_active boolean DEFAULT true,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT signature_assignments_assignment_type_check CHECK (((assignment_type)::text = ANY (ARRAY[('user'::character varying)::text, ('group'::character varying)::text, ('dynamic_group'::character varying)::text, ('department'::character varying)::text, ('ou'::character varying)::text, ('organization'::character varying)::text])))
);

--
-- Name: signature_campaigns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signature_campaigns (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    template_id uuid NOT NULL,
    banner_url character varying(500),
    banner_link character varying(500),
    banner_alt_text character varying(255),
    start_date timestamp with time zone NOT NULL,
    end_date timestamp with time zone NOT NULL,
    timezone character varying(100) DEFAULT 'UTC'::character varying,
    tracking_enabled boolean DEFAULT true,
    tracking_options jsonb DEFAULT '{"geo": true, "opens": true, "unique": true}'::jsonb,
    status character varying(20) DEFAULT 'draft'::character varying,
    auto_revert boolean DEFAULT true,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    launched_at timestamp with time zone,
    completed_at timestamp with time zone,
    CONSTRAINT campaign_dates_valid CHECK ((end_date > start_date)),
    CONSTRAINT signature_campaigns_status_check CHECK (((status)::text = ANY (ARRAY[('draft'::character varying)::text, ('scheduled'::character varying)::text, ('active'::character varying)::text, ('paused'::character varying)::text, ('completed'::character varying)::text, ('cancelled'::character varying)::text])))
);

--
-- Name: signature_sync_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signature_sync_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    sync_type character varying(20) NOT NULL,
    started_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    completed_at timestamp without time zone,
    users_processed integer DEFAULT 0,
    users_succeeded integer DEFAULT 0,
    users_failed integer DEFAULT 0,
    users_skipped integer DEFAULT 0,
    error_summary text,
    detailed_errors jsonb,
    triggered_by uuid,
    campaign_id uuid
);

--
-- Name: signature_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signature_templates (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    html_content text NOT NULL,
    plain_text_content text,
    merge_fields jsonb DEFAULT '[]'::jsonb,
    is_default boolean DEFAULT false,
    is_campaign_template boolean DEFAULT false,
    status character varying(20) DEFAULT 'draft'::character varying,
    version integer DEFAULT 1,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    thumbnail_asset_id uuid,
    template_type character varying(20) DEFAULT 'signature'::character varying,
    subject character varying(500),
    css_content text,
    category character varying(100),
    variables_used jsonb DEFAULT '[]'::jsonb,
    is_active boolean DEFAULT true,
    mobile_html_content text,
    CONSTRAINT signature_templates_status_check CHECK (((status)::text = ANY (ARRAY[('draft'::character varying)::text, ('active'::character varying)::text, ('archived'::character varying)::text])))
);

--
-- Name: COLUMN signature_templates.mobile_html_content; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.signature_templates.mobile_html_content IS 'Optional mobile-optimised variant of html_content';

--
-- Name: signature_tracking_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signature_tracking_events (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    pixel_id uuid NOT NULL,
    campaign_id uuid,
    user_id uuid NOT NULL,
    "timestamp" timestamp with time zone DEFAULT now(),
    ip_address_hash character varying(64),
    user_agent text,
    country_code character varying(2),
    region character varying(100),
    city character varying(100),
    is_unique boolean DEFAULT false,
    device_type character varying(20),
    campaign_name character varying(255),
    tracking_type character varying(20) DEFAULT 'campaign'::character varying,
    user_tracking_id uuid,
    CONSTRAINT signature_tracking_events_tracking_type_check CHECK (((tracking_type)::text = ANY (ARRAY[('user'::character varying)::text, ('campaign'::character varying)::text])))
);

--
-- Name: signature_tracking_pixels; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signature_tracking_pixels (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    campaign_id uuid NOT NULL,
    user_id uuid NOT NULL,
    pixel_token character varying(255) NOT NULL,
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: signature_user_tracking; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signature_user_tracking (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    campaign_id uuid,
    template_id uuid,
    tracking_token character varying(100) NOT NULL,
    total_opens integer DEFAULT 0,
    unique_opens integer DEFAULT 0,
    last_open_at timestamp with time zone,
    first_open_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    pixel_token character varying(64),
    is_active boolean DEFAULT true
);

--
-- Name: system_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.system_settings (
    key character varying(255) NOT NULL,
    value text,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: template_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.template_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    template_id uuid NOT NULL,
    template_type character varying(100),
    target_type character varying(50) NOT NULL,
    target_user_id uuid,
    target_department_id uuid,
    target_group_email character varying(255),
    target_org_unit_path text,
    priority integer DEFAULT 5 NOT NULL,
    is_active boolean DEFAULT true,
    activation_date timestamp with time zone,
    expiration_date timestamp with time zone,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT check_single_target CHECK (((((target_type)::text = 'organization'::text) AND (target_user_id IS NULL) AND (target_department_id IS NULL) AND (target_group_email IS NULL) AND (target_org_unit_path IS NULL)) OR (((target_type)::text = 'user'::text) AND (target_user_id IS NOT NULL) AND (target_department_id IS NULL) AND (target_group_email IS NULL) AND (target_org_unit_path IS NULL)) OR (((target_type)::text = 'department'::text) AND (target_user_id IS NULL) AND (target_department_id IS NOT NULL) AND (target_group_email IS NULL) AND (target_org_unit_path IS NULL)) OR (((target_type)::text = 'google_group'::text) AND (target_user_id IS NULL) AND (target_department_id IS NULL) AND (target_group_email IS NOT NULL) AND (target_org_unit_path IS NULL)) OR (((target_type)::text = 'org_unit'::text) AND (target_user_id IS NULL) AND (target_department_id IS NULL) AND (target_group_email IS NULL) AND (target_org_unit_path IS NOT NULL)) OR (((target_type)::text = 'microsoft_group'::text) AND (target_user_id IS NULL) AND (target_department_id IS NULL) AND (target_group_email IS NOT NULL) AND (target_org_unit_path IS NULL)))),
    CONSTRAINT template_assignments_priority_check CHECK (((priority >= 1) AND (priority <= 5))),
    CONSTRAINT template_assignments_target_type_check CHECK (((target_type)::text = ANY (ARRAY[('organization'::character varying)::text, ('user'::character varying)::text, ('department'::character varying)::text, ('google_group'::character varying)::text, ('org_unit'::character varying)::text, ('microsoft_group'::character varying)::text])))
);

--
-- Name: training_completions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_completions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    requirement_id uuid,
    user_id uuid,
    actor_identifier text NOT NULL,
    actor_type character varying(16) NOT NULL,
    provider character varying(64) NOT NULL,
    verb character varying(16) NOT NULL,
    object_id text NOT NULL,
    object_name text,
    result_completion boolean,
    result_success boolean,
    result_score_scaled numeric(4,3),
    result_duration_seconds integer,
    occurred_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    idempotency_key text NOT NULL,
    api_key_id uuid,
    spec_version integer DEFAULT 1 NOT NULL,
    raw jsonb NOT NULL,
    CONSTRAINT training_completions_actor_type_check CHECK (((actor_type)::text = ANY (ARRAY[('mbox'::character varying)::text, ('account'::character varying)::text]))),
    CONSTRAINT training_completions_duration_sane CHECK (((result_duration_seconds IS NULL) OR (result_duration_seconds >= 0))),
    CONSTRAINT training_completions_score_range CHECK (((result_score_scaled IS NULL) OR ((result_score_scaled >= (0)::numeric) AND (result_score_scaled <= (1)::numeric)))),
    CONSTRAINT training_completions_verb_check CHECK (((verb)::text = ANY (ARRAY[('completed'::character varying)::text, ('passed'::character varying)::text, ('failed'::character varying)::text])))
);

--
-- Name: TABLE training_completions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.training_completions IS 'Training contract v1: append-only completion evidence. Never updated, never deleted.';

--
-- Name: training_content; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_content (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    title character varying(255) NOT NULL,
    description text,
    content_type character varying(50) NOT NULL,
    url text,
    file_path text,
    embedded_content text,
    estimated_duration_minutes integer DEFAULT 0,
    passing_score integer,
    requires_acknowledgment boolean DEFAULT false,
    requires_signature boolean DEFAULT false,
    allow_skip boolean DEFAULT false,
    category character varying(100),
    tags jsonb DEFAULT '[]'::jsonb,
    applies_to_roles jsonb DEFAULT '[]'::jsonb,
    applies_to_departments jsonb DEFAULT '[]'::jsonb,
    version integer DEFAULT 1,
    is_active boolean DEFAULT true,
    is_mandatory boolean DEFAULT false,
    created_by uuid,
    created_at timestamp without time zone DEFAULT now(),
    updated_at timestamp without time zone DEFAULT now()
);

--
-- Name: TABLE training_content; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.training_content IS 'Training materials that can be assigned to users during onboarding or ongoing';

--
-- Name: COLUMN training_content.content_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.training_content.content_type IS 'Type of content: video, document, terms, quiz, link, checklist';

--
-- Name: training_quiz_questions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_quiz_questions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    content_id uuid NOT NULL,
    question_text text NOT NULL,
    question_type character varying(20) DEFAULT 'single_choice'::character varying NOT NULL,
    options jsonb,
    correct_answer text,
    points integer DEFAULT 1,
    explanation text,
    sequence_order integer DEFAULT 0,
    created_at timestamp without time zone DEFAULT now(),
    updated_at timestamp without time zone DEFAULT now()
);

--
-- Name: TABLE training_quiz_questions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.training_quiz_questions IS 'Quiz questions for training content with type=quiz';

--
-- Name: training_requirements; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_requirements (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    subject_email character varying(320) NOT NULL,
    provider character varying(64) DEFAULT 'helios'::character varying NOT NULL,
    external_course_id text,
    title character varying(255) NOT NULL,
    reason character varying(32) NOT NULL,
    reason_ref text,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL,
    due_at timestamp with time zone,
    status character varying(16) DEFAULT 'pending'::character varying NOT NULL,
    satisfied_at timestamp with time zone,
    satisfied_by_completion_id uuid,
    waived_at timestamp with time zone,
    waived_by uuid,
    waived_reason text,
    cancelled_at timestamp with time zone,
    spec_version integer DEFAULT 1 NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT training_requirements_reason_check CHECK (((reason)::text = ANY (ARRAY[('onboarding'::character varying)::text, ('policy'::character varying)::text, ('periodic'::character varying)::text, ('phish_failure'::character varying)::text, ('incident'::character varying)::text, ('manual'::character varying)::text]))),
    CONSTRAINT training_requirements_satisfied_has_date CHECK ((((status)::text <> 'satisfied'::text) OR (satisfied_at IS NOT NULL))),
    CONSTRAINT training_requirements_status_check CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('satisfied'::character varying)::text, ('waived'::character varying)::text, ('cancelled'::character varying)::text]))),
    CONSTRAINT training_requirements_waived_has_date CHECK ((((status)::text <> 'waived'::text) OR (waived_at IS NOT NULL)))
);

--
-- Name: TABLE training_requirements; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.training_requirements IS 'Training contract v1: a requirement Helios owns. Content and scoring may live in any provider.';

--
-- Name: training_requirement_records; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.training_requirement_records AS
 SELECT r.id,
    r.organization_id,
    r.user_id,
    r.subject_email AS primary_email,
    r.title,
    r.provider,
    r.reason,
    r.reason_ref,
    r.due_at,
    r.assigned_at,
    r.satisfied_at,
    public.training_effective_status(r.status, r.due_at) AS status,
    r.status AS stored_status,
    c.result_score_scaled AS score_scaled,
    c.verb AS satisfying_verb,
    c.provider AS satisfying_provider,
    r.spec_version
   FROM (public.training_requirements r
     LEFT JOIN public.training_completions c ON ((c.id = r.satisfied_by_completion_id)));

--
-- Name: VIEW training_requirement_records; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.training_requirement_records IS 'Training contract v1 read projection: requirement + the completion that satisfied it, with derived status.';

--
-- Name: training_webhook_deliveries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_webhook_deliveries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    endpoint_id uuid NOT NULL,
    event_id uuid DEFAULT gen_random_uuid() NOT NULL,
    event character varying(64) NOT NULL,
    requirement_id uuid,
    payload jsonb NOT NULL,
    status character varying(16) DEFAULT 'pending'::character varying NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error text,
    response_status integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    delivered_at timestamp with time zone,
    CONSTRAINT training_webhook_deliveries_status_check CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('delivered'::character varying)::text, ('failed'::character varying)::text, ('abandoned'::character varying)::text])))
);

--
-- Name: TABLE training_webhook_deliveries; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.training_webhook_deliveries IS 'Training contract v1: webhook outbox. One row per (event, endpoint); retried on next_attempt_at.';

--
-- Name: training_webhook_endpoints; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.training_webhook_endpoints (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    url text NOT NULL,
    secret_encrypted text NOT NULL,
    events text[] DEFAULT '{}'::text[] NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_success_at timestamp with time zone,
    last_failure_at timestamp with time zone,
    CONSTRAINT training_webhook_endpoints_https CHECK ((url ~~ 'https://%'::text))
);

--
-- Name: TABLE training_webhook_endpoints; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.training_webhook_endpoints IS 'Training contract v1: signed outbound webhook receivers. HTTPS enforced in the schema.';

--
-- Name: user_dashboard_widgets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_dashboard_widgets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    widget_type character varying(50),
    "position" integer DEFAULT 0,
    config jsonb DEFAULT '{}'::jsonb,
    is_visible boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    widget_id character varying(100)
);

--
-- Name: user_effective_signatures; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.user_effective_signatures AS
 WITH user_campaigns AS (
         SELECT DISTINCT ou.id AS user_id,
            ou.organization_id,
            sc.id AS campaign_id,
            sc.template_id,
            sc.banner_url,
            sc.banner_link,
            sc.banner_alt_text,
            sc.start_date,
            'campaign'::text AS source_type,
            0 AS type_priority
           FROM ((public.person_directory ou
             CROSS JOIN public.signature_campaigns sc)
             LEFT JOIN public.campaign_assignments ca ON ((ca.campaign_id = sc.id)))
          WHERE ((sc.organization_id = ou.organization_id) AND ((sc.status)::text = 'active'::text) AND (sc.start_date <= now()) AND (sc.end_date > now()) AND ou.is_active AND ((ca.id IS NULL) OR ((ca.assignment_type)::text = 'organization'::text) OR (((ca.assignment_type)::text = 'user'::text) AND (ca.target_id = ou.id)) OR (((ca.assignment_type)::text = ANY (ARRAY['group'::text, 'dynamic_group'::text])) AND (EXISTS ( SELECT 1
                   FROM public.group_members gm
                  WHERE ((gm.group_id = ca.target_id) AND (gm.person_id = ou.id))))) OR (((ca.assignment_type)::text = 'department'::text) AND (ca.target_id = ou.department_id)) OR (((ca.assignment_type)::text = 'ou'::text) AND (EXISTS ( SELECT 1
                   FROM public.gw_synced_users gsu
                  WHERE (((gsu.email)::text = ou.email) AND (gsu.organization_id = ou.organization_id) AND ((gsu.org_unit_path)::text = (ca.target_value)::text)))))))
        ), ranked_assignments AS (
         SELECT ou.id AS user_id,
            ou.organization_id,
            sa.id AS assignment_id,
            sa.template_id,
            NULL::text AS banner_url,
            NULL::text AS banner_link,
            NULL::text AS banner_alt_text,
            sa.created_at AS effective_date,
            sa.assignment_type AS source_type,
                CASE sa.assignment_type
                    WHEN 'user'::text THEN 1
                    WHEN 'dynamic_group'::text THEN 2
                    WHEN 'group'::text THEN 3
                    WHEN 'department'::text THEN 4
                    WHEN 'ou'::text THEN 5
                    WHEN 'organization'::text THEN 6
                    ELSE 99
                END AS type_priority,
            sa.priority,
            row_number() OVER (PARTITION BY ou.id ORDER BY
                CASE sa.assignment_type
                    WHEN 'user'::text THEN 1
                    WHEN 'dynamic_group'::text THEN 2
                    WHEN 'group'::text THEN 3
                    WHEN 'department'::text THEN 4
                    WHEN 'ou'::text THEN 5
                    WHEN 'organization'::text THEN 6
                    ELSE 99
                END, sa.priority, sa.created_at DESC) AS rank
           FROM ((public.person_directory ou
             JOIN public.signature_assignments sa ON ((sa.organization_id = ou.organization_id)))
             JOIN public.signature_templates st ON (((st.id = sa.template_id) AND ((st.status)::text = 'active'::text))))
          WHERE (sa.is_active AND ((((sa.assignment_type)::text = 'user'::text) AND (sa.target_id = ou.id)) OR (((sa.assignment_type)::text = ANY (ARRAY['group'::text, 'dynamic_group'::text])) AND (EXISTS ( SELECT 1
                   FROM public.group_members gm
                  WHERE ((gm.group_id = sa.target_id) AND (gm.person_id = ou.id))))) OR (((sa.assignment_type)::text = 'department'::text) AND (sa.target_id = ou.department_id)) OR (((sa.assignment_type)::text = 'ou'::text) AND (EXISTS ( SELECT 1
                   FROM public.gw_synced_users gsu
                  WHERE (((gsu.email)::text = ou.email) AND (gsu.organization_id = ou.organization_id) AND ((gsu.org_unit_path)::text = (sa.target_value)::text))))) OR ((sa.assignment_type)::text = 'organization'::text)))
        ), all_assignments AS (
         SELECT uc.user_id,
            uc.organization_id,
            uc.campaign_id AS assignment_id,
            uc.template_id,
            uc.banner_url,
            uc.banner_link,
            uc.banner_alt_text,
            uc.source_type AS source,
            uc.type_priority,
            1 AS rank
           FROM user_campaigns uc
        UNION ALL
         SELECT ra.user_id,
            ra.organization_id,
            ra.assignment_id,
            ra.template_id,
            ra.banner_url,
            ra.banner_link,
            ra.banner_alt_text,
            ra.source_type AS source,
            ra.type_priority,
            ra.rank
           FROM ranked_assignments ra
          WHERE ((ra.rank = 1) AND (NOT (EXISTS ( SELECT 1
                   FROM user_campaigns uc
                  WHERE (uc.user_id = ra.user_id)))))
        )
 SELECT user_id,
    organization_id,
    assignment_id,
    template_id,
    source,
    banner_url,
    banner_link,
    banner_alt_text
   FROM all_assignments
  WHERE (rank = 1);

--
-- Name: user_expertise_topics; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_expertise_topics (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    topic character varying(100) NOT NULL,
    proficiency_level character varying(20) DEFAULT 'intermediate'::character varying,
    is_willing_to_help boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    skill_level character varying(50)
);

--
-- Name: user_field_drift; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_field_drift (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    platform character varying(16) NOT NULL,
    field character varying(32) NOT NULL,
    helios_value text,
    platform_value text,
    owner character varying(16) NOT NULL,
    detected_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    resolution character varying(24),
    resolved_by uuid,
    CONSTRAINT user_field_drift_owner_check CHECK (((owner)::text = ANY (ARRAY[('google'::character varying)::text, ('helios'::character varying)::text]))),
    CONSTRAINT user_field_drift_platform_check CHECK (((platform)::text = ANY (ARRAY[('google'::character varying)::text, ('microsoft'::character varying)::text]))),
    CONSTRAINT user_field_drift_resolution_check CHECK (((resolution IS NULL) OR ((resolution)::text = ANY (ARRAY[('kept_helios'::character varying)::text, ('kept_platform'::character varying)::text, ('converged'::character varying)::text])))),
    CONSTRAINT user_field_drift_resolved_consistent CHECK (((resolved_at IS NULL) = (resolution IS NULL)))
);

--
-- Name: TABLE user_field_drift; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_field_drift IS 'Profile-field differences between Helios and a platform that the sync did not resolve automatically. Resolved rows are kept as history.';

--
-- Name: user_field_visibility; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_field_visibility (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    field_name character varying(100) NOT NULL,
    visibility character varying(20) DEFAULT 'organization'::character varying NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: user_fun_facts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_fun_facts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    fact text,
    sort_order integer DEFAULT 0,
    is_visible boolean DEFAULT true,
    created_at timestamp with time zone DEFAULT now(),
    emoji character varying(10),
    content text,
    display_order integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);

--
-- Name: user_google_snapshots; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_google_snapshots (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid,
    google_workspace_id character varying(255),
    primary_email character varying(255) NOT NULL,
    reason character varying(32) NOT NULL,
    snapshot jsonb NOT NULL,
    taken_at timestamp with time zone DEFAULT now() NOT NULL,
    taken_by uuid,
    restored_at timestamp with time zone,
    restored_google_workspace_id character varying(255),
    CONSTRAINT user_google_snapshots_reason_check CHECK (((reason)::text = ANY (ARRAY[('offboard'::character varying)::text, ('suspend'::character varying)::text, ('delete'::character varying)::text, ('manual'::character varying)::text])))
);

--
-- Name: TABLE user_google_snapshots; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_google_snapshots IS 'Pre-change copy of a Google user (profile, groups, licences, mail settings) used to re-create the account after Google''s 20-day undelete window';

--
-- Name: user_initial_passwords; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_initial_passwords (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    organization_id uuid NOT NULL,
    user_email character varying(255) NOT NULL,
    encrypted_password text NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now(),
    revealed_at timestamp with time zone,
    revealed_by uuid,
    cleared_at timestamp with time zone,
    cleared_by uuid
);

--
-- Name: TABLE user_initial_passwords; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_initial_passwords IS 'Stores initial passwords for newly created users that admins can reveal. Cleared when user changes password.';

--
-- Name: user_interests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_interests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    interest character varying(100) NOT NULL,
    category character varying(50),
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: user_media; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_media (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    media_type character varying(50) NOT NULL,
    storage_type character varying(20) DEFAULT 'minio'::character varying NOT NULL,
    storage_path character varying(500) NOT NULL,
    original_filename character varying(255),
    mime_type character varying(100),
    size_bytes bigint,
    is_primary boolean DEFAULT false,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    organization_id uuid,
    storage_bucket character varying(100) DEFAULT 'user-media'::character varying NOT NULL,
    file_name character varying(255),
    file_size integer,
    duration_seconds integer,
    transcription text,
    transcription_status character varying(50) DEFAULT 'pending'::character varying,
    thumbnail_path character varying(500)
);

--
-- Name: user_oauth_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_oauth_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_email character varying(255) NOT NULL,
    client_id character varying(255) NOT NULL,
    display_name character varying(255),
    scopes text[],
    native_app boolean DEFAULT false,
    user_key character varying(255),
    last_time_used timestamp with time zone,
    synced_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now()
);

--
-- Name: TABLE user_oauth_tokens; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_oauth_tokens IS 'Per-user OAuth token grants from third-party applications';

--
-- Name: user_requests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    request_type character varying(20) NOT NULL,
    status character varying(20) DEFAULT 'pending'::character varying,
    email character varying(255) NOT NULL,
    first_name character varying(255) NOT NULL,
    last_name character varying(255) NOT NULL,
    personal_email character varying(255),
    user_id uuid,
    start_date date,
    end_date date,
    template_id uuid,
    job_title_name character varying(255),
    department_id uuid,
    reports_to_id uuid,
    location character varying(255),
    metadata jsonb DEFAULT '{}'::jsonb,
    requested_by uuid,
    approved_by uuid,
    approved_at timestamp with time zone,
    rejection_reason text,
    tasks_total integer DEFAULT 0,
    tasks_completed integer DEFAULT 0,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT user_requests_request_type_check CHECK (((request_type)::text = ANY (ARRAY[('onboard'::character varying)::text, ('offboard'::character varying)::text, ('transfer'::character varying)::text]))),
    CONSTRAINT user_requests_status_check CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('approved'::character varying)::text, ('rejected'::character varying)::text, ('in_progress'::character varying)::text, ('completed'::character varying)::text, ('cancelled'::character varying)::text])))
);

--
-- Name: TABLE user_requests; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_requests IS 'Unified queue for onboard/offboard/transfer lifecycle requests';

--
-- Name: COLUMN user_requests.request_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.user_requests.request_type IS 'Type of request: onboard, offboard, or transfer';

--
-- Name: COLUMN user_requests.status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.user_requests.status IS 'Request status: pending, approved, rejected, in_progress, completed, cancelled';

--
-- Name: COLUMN user_requests.personal_email; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.user_requests.personal_email IS 'Personal email for pre-start communications (before work email exists)';

--
-- Name: COLUMN user_requests.metadata; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.user_requests.metadata IS 'Additional custom data as JSON';

--
-- Name: user_signature_assignments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_signature_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    campaign_id uuid NOT NULL,
    assigned_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    last_applied_at timestamp without time zone,
    apply_status character varying(20) DEFAULT 'pending'::character varying,
    apply_error text,
    user_opted_out boolean DEFAULT false,
    opt_out_reason text,
    gmail_signature_id character varying(255)
);

--
-- Name: user_signature_status; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_signature_status (
    id uuid DEFAULT public.uuid_generate_v4() NOT NULL,
    user_id uuid NOT NULL,
    organization_id uuid NOT NULL,
    current_template_id uuid,
    active_campaign_id uuid,
    assignment_source character varying(50),
    assignment_id uuid,
    rendered_html text,
    last_synced_at timestamp with time zone,
    sync_status character varying(20) DEFAULT 'pending'::character varying,
    sync_error text,
    google_signature_hash character varying(64),
    sync_attempts integer DEFAULT 0,
    last_sync_attempt_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT user_signature_status_sync_status_check CHECK (((sync_status)::text = ANY (ARRAY[('pending'::character varying)::text, ('syncing'::character varying)::text, ('synced'::character varying)::text, ('failed'::character varying)::text, ('error'::character varying)::text, ('skipped'::character varying)::text])))
);

--
-- Name: user_training_progress; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_training_progress (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id uuid NOT NULL,
    content_id uuid NOT NULL,
    status character varying(20) DEFAULT 'not_started'::character varying NOT NULL,
    progress_percent integer DEFAULT 0,
    started_at timestamp without time zone,
    completed_at timestamp without time zone,
    time_spent_seconds integer DEFAULT 0,
    quiz_attempts integer DEFAULT 0,
    quiz_score integer,
    quiz_passed boolean,
    quiz_answers jsonb,
    acknowledged_at timestamp without time zone,
    signature_data text,
    signature_ip character varying(45),
    signature_user_agent text,
    assigned_at timestamp without time zone DEFAULT now(),
    assigned_by uuid,
    due_date date,
    request_id uuid,
    created_at timestamp without time zone DEFAULT now(),
    updated_at timestamp without time zone DEFAULT now()
);

--
-- Name: workspace_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspace_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workspace_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role character varying(50) DEFAULT 'member'::character varying NOT NULL,
    is_active boolean DEFAULT true,
    joined_at timestamp with time zone DEFAULT now(),
    removed_at timestamp with time zone,
    synced_from_platform boolean DEFAULT true
);

--
-- Name: workspaces; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.workspaces (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    email character varying(255),
    platform character varying(50) NOT NULL,
    external_id character varying(255),
    external_url character varying(500),
    workspace_type character varying(50),
    is_active boolean DEFAULT true,
    is_archived boolean DEFAULT false,
    archived_at timestamp with time zone,
    metadata jsonb,
    created_at timestamp with time zone DEFAULT now(),
    created_by uuid,
    updated_at timestamp with time zone DEFAULT now(),
    synced_at timestamp with time zone
);

--
-- Name: ai_chat_history ai_chat_history_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_chat_history
    ADD CONSTRAINT ai_chat_history_pkey PRIMARY KEY (id);

--
-- Name: ai_config ai_config_organization_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_config
    ADD CONSTRAINT ai_config_organization_id_key UNIQUE (organization_id);

--
-- Name: ai_config ai_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_config
    ADD CONSTRAINT ai_config_pkey PRIMARY KEY (id);

--
-- Name: ai_usage_log ai_usage_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_usage_log
    ADD CONSTRAINT ai_usage_log_pkey PRIMARY KEY (id);

--
-- Name: api_key_usage_logs api_key_usage_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_key_usage_logs
    ADD CONSTRAINT api_key_usage_logs_pkey PRIMARY KEY (id);

--
-- Name: app_access_events app_access_events_org_key_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_access_events
    ADD CONSTRAINT app_access_events_org_key_unique UNIQUE (organization_id, google_event_key);

--
-- Name: app_access_events app_access_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_access_events
    ADD CONSTRAINT app_access_events_pkey PRIMARY KEY (id);

--
-- Name: app_access_policy_state app_access_policy_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_access_policy_state
    ADD CONSTRAINT app_access_policy_state_pkey PRIMARY KEY (organization_id);

--
-- Name: app_access_pull_state app_access_pull_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_access_pull_state
    ADD CONSTRAINT app_access_pull_state_pkey PRIMARY KEY (organization_id);

--
-- Name: automation_rules automation_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.automation_rules
    ADD CONSTRAINT automation_rules_pkey PRIMARY KEY (id);

--
-- Name: bulk_operation_templates bulk_operation_templates_org_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bulk_operation_templates
    ADD CONSTRAINT bulk_operation_templates_org_name_key UNIQUE (organization_id, name);

--
-- Name: bulk_operation_templates bulk_operation_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bulk_operation_templates
    ADD CONSTRAINT bulk_operation_templates_pkey PRIMARY KEY (id);

--
-- Name: bulk_operations bulk_operations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bulk_operations
    ADD CONSTRAINT bulk_operations_pkey PRIMARY KEY (id);

--
-- Name: campaign_assignments campaign_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_assignments
    ADD CONSTRAINT campaign_assignments_pkey PRIMARY KEY (id);

--
-- Name: connected_apps connected_apps_org_client_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.connected_apps
    ADD CONSTRAINT connected_apps_org_client_unique UNIQUE (organization_id, client_id);

--
-- Name: connected_apps connected_apps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.connected_apps
    ADD CONSTRAINT connected_apps_pkey PRIMARY KEY (id);

--
-- Name: custom_field_definitions custom_field_definitions_organization_id_field_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_field_definitions
    ADD CONSTRAINT custom_field_definitions_organization_id_field_key_key UNIQUE (organization_id, field_key);

--
-- Name: custom_field_definitions custom_field_definitions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_field_definitions
    ADD CONSTRAINT custom_field_definitions_pkey PRIMARY KEY (id);

--
-- Name: custom_labels custom_labels_organization_id_canonical_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_labels
    ADD CONSTRAINT custom_labels_organization_id_canonical_name_key UNIQUE (organization_id, canonical_name);

--
-- Name: custom_labels custom_labels_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_labels
    ADD CONSTRAINT custom_labels_pkey PRIMARY KEY (id);

--
-- Name: default_custom_fields default_custom_fields_field_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.default_custom_fields
    ADD CONSTRAINT default_custom_fields_field_key_key UNIQUE (field_key);

--
-- Name: default_custom_fields default_custom_fields_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.default_custom_fields
    ADD CONSTRAINT default_custom_fields_pkey PRIMARY KEY (id);

--
-- Name: email_attempts email_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_attempts
    ADD CONSTRAINT email_attempts_pkey PRIMARY KEY (id);

--
-- Name: email_templates email_templates_organization_id_template_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_templates
    ADD CONSTRAINT email_templates_organization_id_template_key_key UNIQUE (organization_id, template_key);

--
-- Name: email_templates email_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_templates
    ADD CONSTRAINT email_templates_pkey PRIMARY KEY (id);

--
-- Name: google_api_status google_api_status_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.google_api_status
    ADD CONSTRAINT google_api_status_pkey PRIMARY KEY (organization_id, api);

--
-- Name: google_scope_grants google_scope_grants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.google_scope_grants
    ADD CONSTRAINT google_scope_grants_pkey PRIMARY KEY (organization_id, scope);

--
-- Name: google_sign_in_settings google_sign_in_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.google_sign_in_settings
    ADD CONSTRAINT google_sign_in_settings_pkey PRIMARY KEY (organization_id);

--
-- Name: group_scenario_builtin_state group_scenario_builtin_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_scenario_builtin_state
    ADD CONSTRAINT group_scenario_builtin_state_pkey PRIMARY KEY (organization_id, builtin_key);

--
-- Name: group_scenarios group_scenarios_org_key_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_scenarios
    ADD CONSTRAINT group_scenarios_org_key_unique UNIQUE (organization_id, scenario_key);

--
-- Name: group_scenarios group_scenarios_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_scenarios
    ADD CONSTRAINT group_scenarios_pkey PRIMARY KEY (id);

--
-- Name: gw_credentials gw_credentials_organization_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_credentials
    ADD CONSTRAINT gw_credentials_organization_id_key UNIQUE (organization_id);

--
-- Name: gw_credentials gw_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_credentials
    ADD CONSTRAINT gw_credentials_pkey PRIMARY KEY (id);

--
-- Name: gw_groups gw_groups_organization_id_google_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_groups
    ADD CONSTRAINT gw_groups_organization_id_google_id_key UNIQUE (organization_id, google_id);

--
-- Name: gw_groups gw_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_groups
    ADD CONSTRAINT gw_groups_pkey PRIMARY KEY (id);

--
-- Name: gw_org_units gw_org_units_organization_id_google_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_org_units
    ADD CONSTRAINT gw_org_units_organization_id_google_id_key UNIQUE (organization_id, google_id);

--
-- Name: gw_org_units gw_org_units_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_org_units
    ADD CONSTRAINT gw_org_units_pkey PRIMARY KEY (id);

--
-- Name: gw_synced_users gw_synced_users_organization_id_google_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_synced_users
    ADD CONSTRAINT gw_synced_users_organization_id_google_id_key UNIQUE (organization_id, google_id);

--
-- Name: gw_synced_users gw_synced_users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_synced_users
    ADD CONSTRAINT gw_synced_users_pkey PRIMARY KEY (id);

--
-- Name: helios_account_preferences helios_account_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_account_preferences
    ADD CONSTRAINT helios_account_preferences_pkey PRIMARY KEY (account_id);

--
-- Name: helios_account_suspensions helios_account_suspensions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_account_suspensions
    ADD CONSTRAINT helios_account_suspensions_pkey PRIMARY KEY (account_id, cause);

--
-- Name: helios_api_key_details helios_api_key_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_api_key_details
    ADD CONSTRAINT helios_api_key_details_pkey PRIMARY KEY (api_key_id);

--
-- Name: helios_audit_reviews helios_audit_reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_audit_reviews
    ADD CONSTRAINT helios_audit_reviews_pkey PRIMARY KEY (id);

--
-- Name: helios_department_details helios_department_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_department_details
    ADD CONSTRAINT helios_department_details_pkey PRIMARY KEY (department_id);

--
-- Name: helios_erase_salts helios_erase_salts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erase_salts
    ADD CONSTRAINT helios_erase_salts_pkey PRIMARY KEY (organization_id);

--
-- Name: helios_erased_files helios_erased_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_files
    ADD CONSTRAINT helios_erased_files_pkey PRIMARY KEY (id);

--
-- Name: helios_erased_names helios_erased_names_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_names
    ADD CONSTRAINT helios_erased_names_pkey PRIMARY KEY (organization_id, name_hash, person_id);

--
-- Name: helios_erased_people helios_erased_people_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_people
    ADD CONSTRAINT helios_erased_people_pkey PRIMARY KEY (person_id);

--
-- Name: helios_group_details helios_group_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_group_details
    ADD CONSTRAINT helios_group_details_pkey PRIMARY KEY (group_id);

--
-- Name: helios_group_member_roles helios_group_member_roles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_group_member_roles
    ADD CONSTRAINT helios_group_member_roles_pkey PRIMARY KEY (group_id, person_id);

--
-- Name: helios_group_rule_options helios_group_rule_options_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_group_rule_options
    ADD CONSTRAINT helios_group_rule_options_pkey PRIMARY KEY (rule_id);

--
-- Name: helios_location_details helios_location_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_location_details
    ADD CONSTRAINT helios_location_details_pkey PRIMARY KEY (location_id);

--
-- Name: helios_organization_details helios_organization_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_organization_details
    ADD CONSTRAINT helios_organization_details_pkey PRIMARY KEY (organization_id);

--
-- Name: helios_person_details helios_person_details_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_person_details
    ADD CONSTRAINT helios_person_details_pkey PRIMARY KEY (person_id);

--
-- Name: helios_person_holds helios_person_holds_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_person_holds
    ADD CONSTRAINT helios_person_holds_pkey PRIMARY KEY (person_id);

--
-- Name: lifecycle_tasks lifecycle_tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_pkey PRIMARY KEY (id);

--
-- Name: login_activity login_activity_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_activity
    ADD CONSTRAINT login_activity_pkey PRIMARY KEY (id);

--
-- Name: login_activity_pull_state login_activity_pull_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_activity_pull_state
    ADD CONSTRAINT login_activity_pull_state_pkey PRIMARY KEY (organization_id);

--
-- Name: mail_search_jobs mail_search_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mail_search_jobs
    ADD CONSTRAINT mail_search_jobs_pkey PRIMARY KEY (id);

--
-- Name: mail_search_matches mail_search_matches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mail_search_matches
    ADD CONSTRAINT mail_search_matches_pkey PRIMARY KEY (id);

--
-- Name: mail_search_matches mail_search_matches_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mail_search_matches
    ADD CONSTRAINT mail_search_matches_unique UNIQUE (job_id, mailbox, gmail_message_id);

--
-- Name: media_asset_folders media_asset_folders_organization_id_path_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_asset_folders
    ADD CONSTRAINT media_asset_folders_organization_id_path_key UNIQUE (organization_id, path);

--
-- Name: media_asset_folders media_asset_folders_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_asset_folders
    ADD CONSTRAINT media_asset_folders_pkey PRIMARY KEY (id);

--
-- Name: media_asset_settings media_asset_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_asset_settings
    ADD CONSTRAINT media_asset_settings_pkey PRIMARY KEY (organization_id);

--
-- Name: media_assets media_assets_access_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_assets
    ADD CONSTRAINT media_assets_access_token_key UNIQUE (access_token);

--
-- Name: media_assets media_assets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_assets
    ADD CONSTRAINT media_assets_pkey PRIMARY KEY (id);

--
-- Name: modules modules_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.modules
    ADD CONSTRAINT modules_name_key UNIQUE (name);

--
-- Name: modules modules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.modules
    ADD CONSTRAINT modules_pkey PRIMARY KEY (id);

--
-- Name: modules modules_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.modules
    ADD CONSTRAINT modules_slug_key UNIQUE (slug);

--
-- Name: ms_credentials ms_credentials_organization_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_credentials
    ADD CONSTRAINT ms_credentials_organization_id_key UNIQUE (organization_id);

--
-- Name: ms_credentials ms_credentials_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_credentials
    ADD CONSTRAINT ms_credentials_pkey PRIMARY KEY (id);

--
-- Name: ms_group_memberships ms_group_memberships_group_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_group_memberships
    ADD CONSTRAINT ms_group_memberships_group_id_user_id_key UNIQUE (group_id, user_id);

--
-- Name: ms_group_memberships ms_group_memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_group_memberships
    ADD CONSTRAINT ms_group_memberships_pkey PRIMARY KEY (id);

--
-- Name: ms_synced_groups ms_synced_groups_organization_id_ms_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_synced_groups
    ADD CONSTRAINT ms_synced_groups_organization_id_ms_id_key UNIQUE (organization_id, ms_id);

--
-- Name: ms_synced_groups ms_synced_groups_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_synced_groups
    ADD CONSTRAINT ms_synced_groups_pkey PRIMARY KEY (id);

--
-- Name: ms_synced_users ms_synced_users_organization_id_ms_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_synced_users
    ADD CONSTRAINT ms_synced_users_organization_id_ms_id_key UNIQUE (organization_id, ms_id);

--
-- Name: ms_synced_users ms_synced_users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_synced_users
    ADD CONSTRAINT ms_synced_users_pkey PRIMARY KEY (id);

--
-- Name: named_conditions named_conditions_organization_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.named_conditions
    ADD CONSTRAINT named_conditions_organization_id_name_key UNIQUE (organization_id, name);

--
-- Name: named_conditions named_conditions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.named_conditions
    ADD CONSTRAINT named_conditions_pkey PRIMARY KEY (id);

--
-- Name: offboarding_templates offboarding_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_templates
    ADD CONSTRAINT offboarding_templates_pkey PRIMARY KEY (id);

--
-- Name: onboarding_requests onboarding_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_requests
    ADD CONSTRAINT onboarding_requests_pkey PRIMARY KEY (id);

--
-- Name: onboarding_templates onboarding_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_templates
    ADD CONSTRAINT onboarding_templates_pkey PRIMARY KEY (id);

--
-- Name: organization_modules organization_modules_organization_id_module_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_modules
    ADD CONSTRAINT organization_modules_organization_id_module_id_key UNIQUE (organization_id, module_id);

--
-- Name: organization_modules organization_modules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_modules
    ADD CONSTRAINT organization_modules_pkey PRIMARY KEY (id);

--
-- Name: organization_settings organization_settings_organization_id_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_settings
    ADD CONSTRAINT organization_settings_organization_id_key_key UNIQUE (organization_id, key);

--
-- Name: organization_settings organization_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_settings
    ADD CONSTRAINT organization_settings_pkey PRIMARY KEY (id);

--
-- Name: password_setup_tokens password_setup_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.password_setup_tokens
    ADD CONSTRAINT password_setup_tokens_pkey PRIMARY KEY (id);

--
-- Name: password_setup_tokens password_setup_tokens_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.password_setup_tokens
    ADD CONSTRAINT password_setup_tokens_token_key UNIQUE (token);

--
-- Name: platform_accounts platform_accounts_external_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_accounts
    ADD CONSTRAINT platform_accounts_external_key UNIQUE (organization_id, source, external_id);

--
-- Name: platform_accounts platform_accounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_accounts
    ADD CONSTRAINT platform_accounts_pkey PRIMARY KEY (id);

--
-- Name: platform_licenses platform_licenses_external_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_licenses
    ADD CONSTRAINT platform_licenses_external_key UNIQUE (organization_id, source, external_id);

--
-- Name: platform_licenses platform_licenses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_licenses
    ADD CONSTRAINT platform_licenses_pkey PRIMARY KEY (id);

--
-- Name: public_assets public_assets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.public_assets
    ADD CONSTRAINT public_assets_pkey PRIMARY KEY (id);

--
-- Name: relay_config relay_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.relay_config
    ADD CONSTRAINT relay_config_pkey PRIMARY KEY (organization_id);

--
-- Name: relay_rules relay_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.relay_rules
    ADD CONSTRAINT relay_rules_pkey PRIMARY KEY (id);

--
-- Name: rule_evaluation_log rule_evaluation_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_evaluation_log
    ADD CONSTRAINT rule_evaluation_log_pkey PRIMARY KEY (id);

--
-- Name: scheduled_user_actions scheduled_user_actions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_user_actions
    ADD CONSTRAINT scheduled_user_actions_pkey PRIMARY KEY (id);

--
-- Name: security_events security_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_events
    ADD CONSTRAINT security_events_pkey PRIMARY KEY (id);

--
-- Name: signature_assignments signature_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_assignments
    ADD CONSTRAINT signature_assignments_pkey PRIMARY KEY (id);

--
-- Name: signature_campaigns signature_campaigns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_campaigns
    ADD CONSTRAINT signature_campaigns_pkey PRIMARY KEY (id);

--
-- Name: signature_sync_logs signature_sync_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_sync_logs
    ADD CONSTRAINT signature_sync_logs_pkey PRIMARY KEY (id);

--
-- Name: signature_templates signature_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_templates
    ADD CONSTRAINT signature_templates_pkey PRIMARY KEY (id);

--
-- Name: signature_tracking_events signature_tracking_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_tracking_events
    ADD CONSTRAINT signature_tracking_events_pkey PRIMARY KEY (id);

--
-- Name: signature_tracking_pixels signature_tracking_pixels_pixel_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_tracking_pixels
    ADD CONSTRAINT signature_tracking_pixels_pixel_token_key UNIQUE (pixel_token);

--
-- Name: signature_tracking_pixels signature_tracking_pixels_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_tracking_pixels
    ADD CONSTRAINT signature_tracking_pixels_pkey PRIMARY KEY (id);

--
-- Name: signature_user_tracking signature_user_tracking_pixel_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_user_tracking
    ADD CONSTRAINT signature_user_tracking_pixel_token_key UNIQUE (pixel_token);

--
-- Name: signature_user_tracking signature_user_tracking_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_user_tracking
    ADD CONSTRAINT signature_user_tracking_pkey PRIMARY KEY (id);

--
-- Name: signature_user_tracking signature_user_tracking_tracking_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_user_tracking
    ADD CONSTRAINT signature_user_tracking_tracking_token_key UNIQUE (tracking_token);

--
-- Name: system_settings system_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_settings
    ADD CONSTRAINT system_settings_pkey PRIMARY KEY (key);

--
-- Name: template_assignments template_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.template_assignments
    ADD CONSTRAINT template_assignments_pkey PRIMARY KEY (id);

--
-- Name: signature_tracking_pixels tracking_pixels_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_tracking_pixels
    ADD CONSTRAINT tracking_pixels_unique UNIQUE (campaign_id, user_id);

--
-- Name: training_completions training_completions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_completions
    ADD CONSTRAINT training_completions_pkey PRIMARY KEY (id);

--
-- Name: training_content training_content_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_content
    ADD CONSTRAINT training_content_pkey PRIMARY KEY (id);

--
-- Name: training_quiz_questions training_quiz_questions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_quiz_questions
    ADD CONSTRAINT training_quiz_questions_pkey PRIMARY KEY (id);

--
-- Name: training_requirements training_requirements_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_requirements
    ADD CONSTRAINT training_requirements_pkey PRIMARY KEY (id);

--
-- Name: training_webhook_deliveries training_webhook_deliveries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_webhook_deliveries
    ADD CONSTRAINT training_webhook_deliveries_pkey PRIMARY KEY (id);

--
-- Name: training_webhook_endpoints training_webhook_endpoints_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_webhook_endpoints
    ADD CONSTRAINT training_webhook_endpoints_pkey PRIMARY KEY (id);

--
-- Name: user_initial_passwords unique_active_initial_password; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_initial_passwords
    ADD CONSTRAINT unique_active_initial_password UNIQUE (organization_id, user_email);

--
-- Name: user_dashboard_widgets user_dashboard_widgets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_dashboard_widgets
    ADD CONSTRAINT user_dashboard_widgets_pkey PRIMARY KEY (id);

--
-- Name: user_dashboard_widgets user_dashboard_widgets_user_id_widget_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_dashboard_widgets
    ADD CONSTRAINT user_dashboard_widgets_user_id_widget_id_key UNIQUE (user_id, widget_id);

--
-- Name: user_expertise_topics user_expertise_topics_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_expertise_topics
    ADD CONSTRAINT user_expertise_topics_pkey PRIMARY KEY (id);

--
-- Name: user_field_drift user_field_drift_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_field_drift
    ADD CONSTRAINT user_field_drift_pkey PRIMARY KEY (id);

--
-- Name: user_field_visibility user_field_visibility_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_field_visibility
    ADD CONSTRAINT user_field_visibility_pkey PRIMARY KEY (id);

--
-- Name: user_field_visibility user_field_visibility_user_id_field_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_field_visibility
    ADD CONSTRAINT user_field_visibility_user_id_field_name_key UNIQUE (user_id, field_name);

--
-- Name: user_fun_facts user_fun_facts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_fun_facts
    ADD CONSTRAINT user_fun_facts_pkey PRIMARY KEY (id);

--
-- Name: user_google_snapshots user_google_snapshots_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_google_snapshots
    ADD CONSTRAINT user_google_snapshots_pkey PRIMARY KEY (id);

--
-- Name: user_initial_passwords user_initial_passwords_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_initial_passwords
    ADD CONSTRAINT user_initial_passwords_pkey PRIMARY KEY (id);

--
-- Name: user_interests user_interests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_interests
    ADD CONSTRAINT user_interests_pkey PRIMARY KEY (id);

--
-- Name: user_lifecycle_logs user_lifecycle_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_lifecycle_logs
    ADD CONSTRAINT user_lifecycle_logs_pkey PRIMARY KEY (id);

--
-- Name: user_media user_media_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_media
    ADD CONSTRAINT user_media_pkey PRIMARY KEY (id);

--
-- Name: user_oauth_tokens user_oauth_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_oauth_tokens
    ADD CONSTRAINT user_oauth_tokens_pkey PRIMARY KEY (id);

--
-- Name: user_oauth_tokens user_oauth_tokens_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_oauth_tokens
    ADD CONSTRAINT user_oauth_tokens_unique UNIQUE (organization_id, user_email, client_id);

--
-- Name: user_requests user_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_requests
    ADD CONSTRAINT user_requests_pkey PRIMARY KEY (id);

--
-- Name: user_signature_assignments user_signature_assignments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_assignments
    ADD CONSTRAINT user_signature_assignments_pkey PRIMARY KEY (id);

--
-- Name: user_signature_assignments user_signature_assignments_user_id_campaign_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_assignments
    ADD CONSTRAINT user_signature_assignments_user_id_campaign_id_key UNIQUE (user_id, campaign_id);

--
-- Name: user_signature_status user_signature_status_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_status
    ADD CONSTRAINT user_signature_status_pkey PRIMARY KEY (id);

--
-- Name: user_signature_status user_signature_status_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_status
    ADD CONSTRAINT user_signature_status_user_id_key UNIQUE (user_id);

--
-- Name: user_training_progress user_training_progress_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_training_progress
    ADD CONSTRAINT user_training_progress_pkey PRIMARY KEY (id);

--
-- Name: user_training_progress user_training_progress_user_id_content_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_training_progress
    ADD CONSTRAINT user_training_progress_user_id_content_id_key UNIQUE (user_id, content_id);

--
-- Name: workspace_members workspace_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_pkey PRIMARY KEY (id);

--
-- Name: workspace_members workspace_members_workspace_id_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_workspace_id_user_id_key UNIQUE (workspace_id, user_id);

--
-- Name: workspaces workspaces_organization_id_platform_external_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_platform_external_id_key UNIQUE (organization_id, platform, external_id);

--
-- Name: workspaces workspaces_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (id);

--
-- Name: helios_audit_reviews_entry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX helios_audit_reviews_entry_idx ON public.helios_audit_reviews USING btree (audit_log_id, seq DESC);

--
-- Name: helios_erased_people_account_id_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX helios_erased_people_account_id_key ON public.helios_erased_people USING btree (account_id);

--
-- Name: idx_ai_chat_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_chat_org ON public.ai_chat_history USING btree (organization_id, created_at);

--
-- Name: idx_ai_chat_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_chat_session ON public.ai_chat_history USING btree (session_id, created_at);

--
-- Name: idx_ai_chat_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_chat_user ON public.ai_chat_history USING btree (user_id, created_at);

--
-- Name: idx_ai_usage_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_usage_model ON public.ai_usage_log USING btree (model_used, created_at);

--
-- Name: idx_ai_usage_org_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_usage_org_date ON public.ai_usage_log USING btree (organization_id, created_at);

--
-- Name: idx_ai_usage_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ai_usage_user ON public.ai_usage_log USING btree (user_id, created_at);

--
-- Name: idx_api_key_usage_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_key_usage_created ON public.api_key_usage_logs USING btree (created_at);

--
-- Name: idx_api_key_usage_key; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_key_usage_key ON public.api_key_usage_logs USING btree (api_key_id);

--
-- Name: idx_app_access_events_org_client_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_app_access_events_org_client_time ON public.app_access_events USING btree (organization_id, client_id, occurred_at DESC);

--
-- Name: idx_app_access_events_org_name_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_app_access_events_org_name_time ON public.app_access_events USING btree (organization_id, event_name, occurred_at DESC);

--
-- Name: idx_automation_rules_enabled; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_automation_rules_enabled ON public.automation_rules USING btree (organization_id, is_enabled, rule_type);

--
-- Name: idx_automation_rules_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_automation_rules_org ON public.automation_rules USING btree (organization_id);

--
-- Name: idx_automation_rules_priority; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_automation_rules_priority ON public.automation_rules USING btree (organization_id, rule_type, priority DESC);

--
-- Name: idx_automation_rules_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_automation_rules_type ON public.automation_rules USING btree (organization_id, rule_type);

--
-- Name: idx_bulk_operation_templates_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bulk_operation_templates_org ON public.bulk_operation_templates USING btree (organization_id);

--
-- Name: idx_bulk_operations_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bulk_operations_created_at ON public.bulk_operations USING btree (created_at DESC);

--
-- Name: idx_bulk_operations_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bulk_operations_org ON public.bulk_operations USING btree (organization_id);

--
-- Name: idx_bulk_operations_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bulk_operations_status ON public.bulk_operations USING btree (status);

--
-- Name: idx_campaign_assignments_campaign; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_assignments_campaign ON public.campaign_assignments USING btree (campaign_id);

--
-- Name: idx_campaign_assignments_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_campaign_assignments_unique ON public.campaign_assignments USING btree (campaign_id, assignment_type, target_id) WHERE (target_id IS NOT NULL);

--
-- Name: idx_campaign_assignments_unique_org; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_campaign_assignments_unique_org ON public.campaign_assignments USING btree (campaign_id, assignment_type) WHERE ((assignment_type)::text = 'organization'::text);

--
-- Name: idx_campaign_assignments_unique_value; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_campaign_assignments_unique_value ON public.campaign_assignments USING btree (campaign_id, assignment_type, target_value) WHERE ((target_value IS NOT NULL) AND (target_id IS NULL));

--
-- Name: idx_connected_apps_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_connected_apps_org ON public.connected_apps USING btree (organization_id);

--
-- Name: idx_connected_apps_person_count; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_connected_apps_person_count ON public.connected_apps USING btree (organization_id, person_count DESC);

--
-- Name: idx_connected_apps_risk; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_connected_apps_risk ON public.connected_apps USING btree (organization_id, risk_level);

--
-- Name: idx_custom_field_defs_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_field_defs_org ON public.custom_field_definitions USING btree (organization_id);

--
-- Name: idx_custom_field_defs_org_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_field_defs_org_active ON public.custom_field_definitions USING btree (organization_id, is_active);

--
-- Name: idx_custom_labels_canonical; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_labels_canonical ON public.custom_labels USING btree (canonical_name);

--
-- Name: idx_custom_labels_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_labels_org ON public.custom_labels USING btree (organization_id);

--
-- Name: idx_email_attempts_attempted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_email_attempts_attempted_at ON public.email_attempts USING btree (attempted_at);

--
-- Name: idx_email_attempts_org_attempted_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_email_attempts_org_attempted_at ON public.email_attempts USING btree (organization_id, attempted_at DESC);

--
-- Name: idx_group_scenarios_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_group_scenarios_org ON public.group_scenarios USING btree (organization_id);

--
-- Name: idx_gw_credentials_org_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_credentials_org_id ON public.gw_credentials USING btree (organization_id);

--
-- Name: idx_gw_groups_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_groups_email ON public.gw_groups USING btree (organization_id, email);

--
-- Name: idx_gw_groups_org_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_groups_org_id ON public.gw_groups USING btree (organization_id);

--
-- Name: idx_gw_org_units_org_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_org_units_org_id ON public.gw_org_units USING btree (organization_id);

--
-- Name: idx_gw_org_units_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_org_units_parent ON public.gw_org_units USING btree (organization_id, parent_id);

--
-- Name: idx_gw_org_units_path; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_org_units_path ON public.gw_org_units USING btree (organization_id, path);

--
-- Name: idx_gw_synced_users_2sv; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_synced_users_2sv ON public.gw_synced_users USING btree (organization_id, is_enrolled_2sv);

--
-- Name: idx_gw_synced_users_department; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_synced_users_department ON public.gw_synced_users USING btree (organization_id, department);

--
-- Name: idx_gw_synced_users_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_synced_users_email ON public.gw_synced_users USING btree (organization_id, email);

--
-- Name: idx_gw_synced_users_org_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_synced_users_org_id ON public.gw_synced_users USING btree (organization_id);

--
-- Name: idx_gw_synced_users_org_unit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_synced_users_org_unit ON public.gw_synced_users USING btree (organization_id, org_unit_path);

--
-- Name: idx_gw_synced_users_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gw_synced_users_status ON public.gw_synced_users USING btree (organization_id, is_suspended);

--
-- Name: idx_initial_passwords_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_initial_passwords_org ON public.user_initial_passwords USING btree (organization_id);

--
-- Name: idx_initial_passwords_org_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_initial_passwords_org_email ON public.user_initial_passwords USING btree (organization_id, user_email);

--
-- Name: idx_lifecycle_logs_action; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_logs_action ON public.user_lifecycle_logs USING btree (action_id);

--
-- Name: idx_lifecycle_logs_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_logs_org ON public.user_lifecycle_logs USING btree (organization_id);

--
-- Name: idx_lifecycle_logs_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_logs_user ON public.user_lifecycle_logs USING btree (user_id);

--
-- Name: idx_lifecycle_tasks_assignee; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_tasks_assignee ON public.lifecycle_tasks USING btree (assignee_id) WHERE (assignee_id IS NOT NULL);

--
-- Name: idx_lifecycle_tasks_assignee_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_tasks_assignee_type ON public.lifecycle_tasks USING btree (organization_id, assignee_type, status);

--
-- Name: idx_lifecycle_tasks_due_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_tasks_due_date ON public.lifecycle_tasks USING btree (due_date) WHERE ((status)::text = 'pending'::text);

--
-- Name: idx_lifecycle_tasks_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_tasks_org ON public.lifecycle_tasks USING btree (organization_id);

--
-- Name: idx_lifecycle_tasks_request; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_tasks_request ON public.lifecycle_tasks USING btree (request_id);

--
-- Name: idx_lifecycle_tasks_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_tasks_status ON public.lifecycle_tasks USING btree (organization_id, status);

--
-- Name: idx_lifecycle_tasks_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_lifecycle_tasks_user ON public.lifecycle_tasks USING btree (user_id) WHERE (user_id IS NOT NULL);

--
-- Name: idx_login_activity_country; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_login_activity_country ON public.login_activity USING btree (organization_id, country_code);

--
-- Name: idx_login_activity_ip; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_login_activity_ip ON public.login_activity USING btree (organization_id, ip_address);

--
-- Name: idx_login_activity_org_timestamp; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_login_activity_org_timestamp ON public.login_activity USING btree (organization_id, login_timestamp DESC);

--
-- Name: idx_login_activity_suspicious; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_login_activity_suspicious ON public.login_activity USING btree (organization_id, is_suspicious) WHERE (is_suspicious = true);

--
-- Name: idx_login_activity_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_login_activity_user ON public.login_activity USING btree (organization_id, user_email, login_timestamp DESC);

--
-- Name: idx_mail_search_jobs_org_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mail_search_jobs_org_created ON public.mail_search_jobs USING btree (organization_id, created_at DESC);

--
-- Name: idx_mail_search_matches_job; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_mail_search_matches_job ON public.mail_search_matches USING btree (job_id);

--
-- Name: idx_media_asset_folders_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_media_asset_folders_org ON public.media_asset_folders USING btree (organization_id);

--
-- Name: idx_media_asset_folders_parent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_media_asset_folders_parent ON public.media_asset_folders USING btree (parent_id);

--
-- Name: idx_media_assets_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_media_assets_category ON public.media_assets USING btree (organization_id, category);

--
-- Name: idx_media_assets_folder; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_media_assets_folder ON public.media_assets USING btree (folder_id);

--
-- Name: idx_media_assets_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_media_assets_org ON public.media_assets USING btree (organization_id);

--
-- Name: idx_media_assets_token; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_media_assets_token ON public.media_assets USING btree (access_token);

--
-- Name: idx_ms_credentials_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ms_credentials_org ON public.ms_credentials USING btree (organization_id);

--
-- Name: idx_ms_group_memberships_group; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ms_group_memberships_group ON public.ms_group_memberships USING btree (group_id);

--
-- Name: idx_ms_group_memberships_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ms_group_memberships_user ON public.ms_group_memberships USING btree (user_id);

--
-- Name: idx_ms_synced_groups_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ms_synced_groups_org ON public.ms_synced_groups USING btree (organization_id);

--
-- Name: idx_ms_synced_users_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ms_synced_users_email ON public.ms_synced_users USING btree (email);

--
-- Name: idx_ms_synced_users_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ms_synced_users_org ON public.ms_synced_users USING btree (organization_id);

--
-- Name: idx_ms_synced_users_upn; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ms_synced_users_upn ON public.ms_synced_users USING btree (upn);

--
-- Name: idx_named_conditions_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_named_conditions_name ON public.named_conditions USING btree (organization_id, name);

--
-- Name: idx_named_conditions_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_named_conditions_org ON public.named_conditions USING btree (organization_id);

--
-- Name: idx_offboarding_templates_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offboarding_templates_active ON public.offboarding_templates USING btree (organization_id, is_active) WHERE (is_active = true);

--
-- Name: idx_offboarding_templates_one_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_offboarding_templates_one_default ON public.offboarding_templates USING btree (organization_id) WHERE (is_default = true);

--
-- Name: idx_offboarding_templates_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_offboarding_templates_org ON public.offboarding_templates USING btree (organization_id);

--
-- Name: idx_onboarding_requests_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_requests_org ON public.onboarding_requests USING btree (organization_id);

--
-- Name: idx_onboarding_requests_requester; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_requests_requester ON public.onboarding_requests USING btree (requester_id);

--
-- Name: idx_onboarding_requests_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_requests_status ON public.onboarding_requests USING btree (status);

--
-- Name: idx_onboarding_requests_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_requests_type ON public.onboarding_requests USING btree (type);

--
-- Name: idx_onboarding_templates_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_templates_active ON public.onboarding_templates USING btree (organization_id, is_active) WHERE (is_active = true);

--
-- Name: idx_onboarding_templates_department; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_templates_department ON public.onboarding_templates USING btree (department_id) WHERE (department_id IS NOT NULL);

--
-- Name: idx_onboarding_templates_one_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_onboarding_templates_one_default ON public.onboarding_templates USING btree (organization_id) WHERE (is_default = true);

--
-- Name: idx_onboarding_templates_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_onboarding_templates_org ON public.onboarding_templates USING btree (organization_id);

--
-- Name: idx_org_modules_org_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_org_modules_org_id ON public.organization_modules USING btree (organization_id);

--
-- Name: idx_public_assets_org_module; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_public_assets_org_module ON public.public_assets USING btree (organization_id, module_source);

--
-- Name: idx_public_assets_org_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_public_assets_org_type ON public.public_assets USING btree (organization_id, asset_type);

--
-- Name: idx_public_assets_public_url; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_public_assets_public_url ON public.public_assets USING btree (public_url);

--
-- Name: idx_quiz_questions_content; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_quiz_questions_content ON public.training_quiz_questions USING btree (content_id);

--
-- Name: idx_relay_rules_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_relay_rules_org ON public.relay_rules USING btree (organization_id);

--
-- Name: idx_relay_rules_org_effect; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_relay_rules_org_effect ON public.relay_rules USING btree (organization_id, effect);

--
-- Name: idx_rule_eval_log_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_rule_eval_log_org ON public.rule_evaluation_log USING btree (organization_id, created_at DESC);

--
-- Name: idx_rule_eval_log_rule; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_rule_eval_log_rule ON public.rule_evaluation_log USING btree (rule_id, created_at DESC);

--
-- Name: idx_scheduled_actions_approval; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_actions_approval ON public.scheduled_user_actions USING btree (organization_id, requires_approval, status) WHERE ((requires_approval = true) AND ((status)::text = 'pending'::text) AND (approved_at IS NULL));

--
-- Name: idx_scheduled_actions_in_progress; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_actions_in_progress ON public.scheduled_user_actions USING btree (organization_id, started_at) WHERE ((status)::text = 'in_progress'::text);

--
-- Name: idx_scheduled_actions_pending; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_actions_pending ON public.scheduled_user_actions USING btree (organization_id, scheduled_for, status) WHERE ((status)::text = 'pending'::text);

--
-- Name: idx_scheduled_actions_retry; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_actions_retry ON public.scheduled_user_actions USING btree (next_retry_at, retry_count) WHERE (((status)::text = 'failed'::text) AND (retry_count < max_retries));

--
-- Name: idx_scheduled_actions_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_actions_status ON public.scheduled_user_actions USING btree (organization_id, status, scheduled_for);

--
-- Name: idx_scheduled_actions_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_scheduled_actions_user ON public.scheduled_user_actions USING btree (user_id, scheduled_for DESC) WHERE (user_id IS NOT NULL);

--
-- Name: idx_security_events_actor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_events_actor ON public.security_events USING btree (actor_id) WHERE (actor_id IS NOT NULL);

--
-- Name: idx_security_events_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_events_created ON public.security_events USING btree (created_at DESC);

--
-- Name: idx_security_events_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_events_org ON public.security_events USING btree (organization_id);

--
-- Name: idx_security_events_severity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_events_severity ON public.security_events USING btree (severity);

--
-- Name: idx_security_events_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_events_type ON public.security_events USING btree (event_type);

--
-- Name: idx_security_events_unresolved; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_events_unresolved ON public.security_events USING btree (organization_id, is_resolved) WHERE (is_resolved = false);

--
-- Name: idx_security_events_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_security_events_user ON public.security_events USING btree (user_id);

--
-- Name: idx_sig_user_tracking_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sig_user_tracking_org ON public.signature_user_tracking USING btree (organization_id);

--
-- Name: idx_sig_user_tracking_token; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sig_user_tracking_token ON public.signature_user_tracking USING btree (tracking_token);

--
-- Name: idx_sig_user_tracking_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sig_user_tracking_user ON public.signature_user_tracking USING btree (user_id);

--
-- Name: idx_signature_assignments_priority; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_assignments_priority ON public.signature_assignments USING btree (organization_id, is_active, priority);

--
-- Name: idx_signature_assignments_template; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_assignments_template ON public.signature_assignments USING btree (template_id);

--
-- Name: idx_signature_assignments_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_signature_assignments_unique ON public.signature_assignments USING btree (organization_id, template_id, assignment_type, target_id) WHERE (target_id IS NOT NULL);

--
-- Name: idx_signature_assignments_unique_org; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_signature_assignments_unique_org ON public.signature_assignments USING btree (organization_id, template_id, assignment_type) WHERE ((assignment_type)::text = 'organization'::text);

--
-- Name: idx_signature_assignments_unique_value; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_signature_assignments_unique_value ON public.signature_assignments USING btree (organization_id, template_id, assignment_type, target_value) WHERE ((target_value IS NOT NULL) AND (target_id IS NULL));

--
-- Name: idx_signature_campaigns_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_campaigns_active ON public.signature_campaigns USING btree (organization_id, start_date, end_date) WHERE ((status)::text = 'active'::text);

--
-- Name: idx_signature_campaigns_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_campaigns_org ON public.signature_campaigns USING btree (organization_id);

--
-- Name: idx_signature_campaigns_schedule; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_campaigns_schedule ON public.signature_campaigns USING btree (status, start_date, end_date) WHERE ((status)::text = ANY (ARRAY[('scheduled'::character varying)::text, ('active'::character varying)::text]));

--
-- Name: idx_signature_campaigns_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_campaigns_status ON public.signature_campaigns USING btree (organization_id, status);

--
-- Name: idx_signature_sync_logs_campaign; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_sync_logs_campaign ON public.signature_sync_logs USING btree (campaign_id);

--
-- Name: idx_signature_sync_logs_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_sync_logs_org ON public.signature_sync_logs USING btree (organization_id);

--
-- Name: idx_signature_templates_default; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_signature_templates_default ON public.signature_templates USING btree (organization_id) WHERE (is_default = true);

--
-- Name: idx_signature_templates_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_templates_org ON public.signature_templates USING btree (organization_id);

--
-- Name: idx_signature_templates_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_signature_templates_status ON public.signature_templates USING btree (organization_id, status);

--
-- Name: idx_template_assignments_department; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_template_assignments_department ON public.template_assignments USING btree (target_department_id) WHERE (target_department_id IS NOT NULL);

--
-- Name: idx_template_assignments_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_template_assignments_org ON public.template_assignments USING btree (organization_id);

--
-- Name: idx_template_assignments_template; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_template_assignments_template ON public.template_assignments USING btree (template_id);

--
-- Name: idx_template_assignments_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_template_assignments_user ON public.template_assignments USING btree (target_user_id) WHERE (target_user_id IS NOT NULL);

--
-- Name: idx_tracking_events_campaign; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tracking_events_campaign ON public.signature_tracking_events USING btree (campaign_id, "timestamp");

--
-- Name: idx_tracking_events_time; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tracking_events_time ON public.signature_tracking_events USING btree ("timestamp");

--
-- Name: idx_tracking_events_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tracking_events_unique ON public.signature_tracking_events USING btree (campaign_id, is_unique) WHERE (is_unique = true);

--
-- Name: idx_tracking_events_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tracking_events_user ON public.signature_tracking_events USING btree (user_id, "timestamp");

--
-- Name: idx_tracking_pixels_token; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tracking_pixels_token ON public.signature_tracking_pixels USING btree (pixel_token);

--
-- Name: idx_training_completions_org_actor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_completions_org_actor ON public.training_completions USING btree (organization_id, actor_identifier);

--
-- Name: idx_training_completions_requirement; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_completions_requirement ON public.training_completions USING btree (requirement_id);

--
-- Name: idx_training_content_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_content_active ON public.training_content USING btree (organization_id, is_active);

--
-- Name: idx_training_content_category; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_content_category ON public.training_content USING btree (organization_id, category);

--
-- Name: idx_training_content_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_content_org ON public.training_content USING btree (organization_id);

--
-- Name: idx_training_content_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_content_type ON public.training_content USING btree (organization_id, content_type);

--
-- Name: idx_training_progress_content; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_progress_content ON public.user_training_progress USING btree (content_id);

--
-- Name: idx_training_progress_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_progress_status ON public.user_training_progress USING btree (organization_id, status);

--
-- Name: idx_training_progress_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_progress_user ON public.user_training_progress USING btree (organization_id, user_id);

--
-- Name: idx_training_requirements_org_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_requirements_org_user ON public.training_requirements USING btree (organization_id, user_id);

--
-- Name: idx_training_requirements_pending_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_requirements_pending_due ON public.training_requirements USING btree (organization_id, due_at) WHERE ((status)::text = 'pending'::text);

--
-- Name: idx_training_requirements_subject; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_requirements_subject ON public.training_requirements USING btree (organization_id, lower((subject_email)::text));

--
-- Name: idx_training_webhook_deliveries_due; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_training_webhook_deliveries_due ON public.training_webhook_deliveries USING btree (next_attempt_at) WHERE ((status)::text = 'pending'::text);

--
-- Name: idx_user_assignments_campaign; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_assignments_campaign ON public.user_signature_assignments USING btree (campaign_id);

--
-- Name: idx_user_assignments_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_assignments_status ON public.user_signature_assignments USING btree (apply_status);

--
-- Name: idx_user_assignments_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_assignments_user ON public.user_signature_assignments USING btree (user_id);

--
-- Name: idx_user_dashboard_widgets_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_dashboard_widgets_user ON public.user_dashboard_widgets USING btree (user_id);

--
-- Name: idx_user_expertise_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_expertise_user ON public.user_expertise_topics USING btree (user_id);

--
-- Name: idx_user_field_drift_org_open; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_field_drift_org_open ON public.user_field_drift USING btree (organization_id) WHERE (resolved_at IS NULL);

--
-- Name: idx_user_field_visibility_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_field_visibility_user ON public.user_field_visibility USING btree (user_id);

--
-- Name: idx_user_fun_facts_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_fun_facts_user ON public.user_fun_facts USING btree (user_id);

--
-- Name: idx_user_google_snapshots_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_google_snapshots_email ON public.user_google_snapshots USING btree (organization_id, primary_email, taken_at DESC);

--
-- Name: idx_user_google_snapshots_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_google_snapshots_user ON public.user_google_snapshots USING btree (organization_id, user_id, taken_at DESC);

--
-- Name: idx_user_interests_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_interests_user ON public.user_interests USING btree (user_id);

--
-- Name: idx_user_lifecycle_logs_action_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_lifecycle_logs_action_type ON public.user_lifecycle_logs USING btree (organization_id, action_type, executed_at DESC);

--
-- Name: idx_user_lifecycle_logs_user_email; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_lifecycle_logs_user_email ON public.user_lifecycle_logs USING btree (organization_id, user_email);

--
-- Name: idx_user_media_organization_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_media_organization_id ON public.user_media USING btree (organization_id);

--
-- Name: idx_user_media_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_media_user ON public.user_media USING btree (user_id);

--
-- Name: idx_user_oauth_tokens_org_client; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_oauth_tokens_org_client ON public.user_oauth_tokens USING btree (organization_id, client_id);

--
-- Name: idx_user_oauth_tokens_org_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_oauth_tokens_org_user ON public.user_oauth_tokens USING btree (organization_id, user_email);

--
-- Name: idx_user_requests_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_requests_org ON public.user_requests USING btree (organization_id);

--
-- Name: idx_user_requests_requested_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_requests_requested_by ON public.user_requests USING btree (requested_by);

--
-- Name: idx_user_requests_start_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_requests_start_date ON public.user_requests USING btree (start_date) WHERE (start_date IS NOT NULL);

--
-- Name: idx_user_requests_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_requests_status ON public.user_requests USING btree (organization_id, status);

--
-- Name: idx_user_requests_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_requests_type ON public.user_requests USING btree (organization_id, request_type);

--
-- Name: idx_user_requests_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_requests_user_id ON public.user_requests USING btree (user_id) WHERE (user_id IS NOT NULL);

--
-- Name: idx_user_signature_status_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_signature_status_org ON public.user_signature_status USING btree (organization_id);

--
-- Name: idx_user_signature_status_pending; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_signature_status_pending ON public.user_signature_status USING btree (organization_id, last_sync_attempt_at) WHERE ((sync_status)::text = 'pending'::text);

--
-- Name: idx_user_signature_status_sync; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_signature_status_sync ON public.user_signature_status USING btree (organization_id, sync_status);

--
-- Name: idx_workspace_members_user; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workspace_members_user ON public.workspace_members USING btree (user_id);

--
-- Name: idx_workspace_members_workspace; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workspace_members_workspace ON public.workspace_members USING btree (workspace_id);

--
-- Name: idx_workspaces_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workspaces_active ON public.workspaces USING btree (organization_id, is_active) WHERE (is_active = true);

--
-- Name: idx_workspaces_org; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workspaces_org ON public.workspaces USING btree (organization_id);

--
-- Name: idx_workspaces_platform; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_workspaces_platform ON public.workspaces USING btree (platform, external_id);

--
-- Name: password_setup_tokens_token_hash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX password_setup_tokens_token_hash_key ON public.password_setup_tokens USING btree (token_hash);

--
-- Name: platform_accounts_one_live_per_person; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX platform_accounts_one_live_per_person ON public.platform_accounts USING btree (person_id, source) WHERE ((person_id IS NOT NULL) AND (platform_state <> 'deleted'::text));

--
-- Name: platform_accounts_person_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX platform_accounts_person_id_idx ON public.platform_accounts USING btree (person_id);

--
-- Name: uq_training_completions_idempotency; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_training_completions_idempotency ON public.training_completions USING btree (organization_id, api_key_id, idempotency_key) NULLS NOT DISTINCT;

--
-- Name: uq_training_webhook_deliveries_event; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_training_webhook_deliveries_event ON public.training_webhook_deliveries USING btree (endpoint_id, event, requirement_id) WHERE (requirement_id IS NOT NULL);

--
-- Name: uq_user_expertise_topics_user_topic; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_user_expertise_topics_user_topic ON public.user_expertise_topics USING btree (user_id, topic);

--
-- Name: uq_user_field_drift_open; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_user_field_drift_open ON public.user_field_drift USING btree (user_id, platform, field) WHERE (resolved_at IS NULL);

--
-- Name: uq_user_interests_user_interest; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_user_interests_user_interest ON public.user_interests USING btree (user_id, interest);

--
-- Name: campaign_analytics_summary _RETURN; Type: RULE; Schema: public; Owner: -
--

CREATE OR REPLACE VIEW public.campaign_analytics_summary AS
 SELECT sc.id AS campaign_id,
    sc.organization_id,
    sc.name,
    sc.status,
    sc.start_date,
    sc.end_date,
    sc.tracking_enabled,
    count(DISTINCT stp.user_id) AS enrolled_users,
    count(ste.id) AS total_opens,
    count(ste.id) FILTER (WHERE (ste.is_unique = true)) AS unique_opens,
    count(DISTINCT ste.ip_address_hash) AS unique_recipients,
        CASE
            WHEN (count(DISTINCT stp.user_id) > 0) THEN round(((count(ste.id))::numeric / (count(DISTINCT stp.user_id))::numeric), 2)
            ELSE (0)::numeric
        END AS opens_per_user
   FROM ((public.signature_campaigns sc
     LEFT JOIN public.signature_tracking_pixels stp ON ((stp.campaign_id = sc.id)))
     LEFT JOIN public.signature_tracking_events ste ON ((ste.campaign_id = sc.id)))
  GROUP BY sc.id;

--
-- Name: lifecycle_action_summary _RETURN; Type: RULE; Schema: public; Owner: -
--

CREATE OR REPLACE VIEW public.lifecycle_action_summary AS
 SELECT a.id AS action_id,
    a.organization_id,
    a.user_id,
    a.target_email,
    a.action_type,
    a.status AS action_status,
    a.scheduled_for,
    a.started_at,
    a.completed_at,
    count(l.id) AS total_steps,
    count(
        CASE
            WHEN ((l.status)::text = 'success'::text) THEN 1
            ELSE NULL::integer
        END) AS successful_steps,
    count(
        CASE
            WHEN ((l.status)::text = 'failed'::text) THEN 1
            ELSE NULL::integer
        END) AS failed_steps,
    count(
        CASE
            WHEN ((l.status)::text = 'skipped'::text) THEN 1
            ELSE NULL::integer
        END) AS skipped_steps,
    sum(l.duration_ms) AS total_duration_ms,
    max(l.error_message) AS last_error
   FROM (public.scheduled_user_actions a
     LEFT JOIN public.user_lifecycle_logs l ON ((l.action_id = a.id)))
  GROUP BY a.id;

--
-- Name: offboarding_templates ensure_single_default_offboarding; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER ensure_single_default_offboarding BEFORE INSERT OR UPDATE ON public.offboarding_templates FOR EACH ROW WHEN ((new.is_default = true)) EXECUTE FUNCTION public.ensure_single_default_offboarding_template();

--
-- Name: onboarding_templates ensure_single_default_onboarding; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER ensure_single_default_onboarding BEFORE INSERT OR UPDATE ON public.onboarding_templates FOR EACH ROW WHEN ((new.is_default = true)) EXECUTE FUNCTION public.ensure_single_default_onboarding_template();

--
-- Name: helios_audit_reviews helios_audit_reviews_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER helios_audit_reviews_no_truncate BEFORE TRUNCATE ON public.helios_audit_reviews FOR EACH STATEMENT EXECUTE FUNCTION public.helios_audit_reviews_append_only();

--
-- Name: helios_audit_reviews helios_audit_reviews_no_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER helios_audit_reviews_no_update BEFORE DELETE OR UPDATE ON public.helios_audit_reviews FOR EACH ROW EXECUTE FUNCTION public.helios_audit_reviews_append_only();

--
-- Name: lifecycle_tasks lifecycle_tasks_update_counts; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lifecycle_tasks_update_counts AFTER INSERT OR DELETE OR UPDATE OF status ON public.lifecycle_tasks FOR EACH ROW EXECUTE FUNCTION public.update_request_task_counts();

--
-- Name: lifecycle_tasks lifecycle_tasks_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER lifecycle_tasks_updated_at BEFORE UPDATE ON public.lifecycle_tasks FOR EACH ROW EXECUTE FUNCTION public.update_lifecycle_tasks_updated_at();

--
-- Name: offboarding_templates offboarding_templates_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER offboarding_templates_updated_at BEFORE UPDATE ON public.offboarding_templates FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: onboarding_requests onboarding_requests_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER onboarding_requests_updated_at BEFORE UPDATE ON public.onboarding_requests FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: onboarding_templates onboarding_templates_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER onboarding_templates_updated_at BEFORE UPDATE ON public.onboarding_templates FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: platform_accounts platform_accounts_follow; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER platform_accounts_follow AFTER INSERT OR DELETE OR UPDATE ON public.platform_accounts FOR EACH ROW EXECUTE FUNCTION public.platform_accounts_follow();

--
-- Name: platform_accounts platform_accounts_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER platform_accounts_updated_at BEFORE UPDATE ON public.platform_accounts FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: platform_licenses platform_licenses_sync_rule; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER platform_licenses_sync_rule BEFORE INSERT OR DELETE OR UPDATE ON public.platform_licenses FOR EACH ROW EXECUTE FUNCTION public.platform_licenses_sync_rule();

--
-- Name: platform_licenses platform_licenses_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER platform_licenses_updated_at BEFORE UPDATE ON public.platform_licenses FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: scheduled_user_actions scheduled_user_actions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER scheduled_user_actions_updated_at BEFORE UPDATE ON public.scheduled_user_actions FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: media_asset_folders tr_media_asset_folders_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tr_media_asset_folders_updated_at BEFORE UPDATE ON public.media_asset_folders FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: media_asset_settings tr_media_asset_settings_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tr_media_asset_settings_updated_at BEFORE UPDATE ON public.media_asset_settings FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: media_assets tr_media_assets_set_token; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tr_media_assets_set_token BEFORE INSERT ON public.media_assets FOR EACH ROW EXECUTE FUNCTION public.set_media_asset_access_token();

--
-- Name: media_assets tr_media_assets_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tr_media_assets_updated_at BEFORE UPDATE ON public.media_assets FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: signature_templates trg_ensure_single_default_signature; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_ensure_single_default_signature BEFORE INSERT OR UPDATE OF is_default ON public.signature_templates FOR EACH ROW WHEN ((new.is_default = true)) EXECUTE FUNCTION public.ensure_single_default_signature_template();

--
-- Name: signature_assignments trg_signature_assignments_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_signature_assignments_updated_at BEFORE UPDATE ON public.signature_assignments FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: signature_campaigns trg_signature_campaigns_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_signature_campaigns_updated_at BEFORE UPDATE ON public.signature_campaigns FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: signature_templates trg_signature_templates_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_signature_templates_updated_at BEFORE UPDATE ON public.signature_templates FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: training_completions trg_training_completions_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_training_completions_immutable BEFORE DELETE OR UPDATE ON public.training_completions FOR EACH ROW EXECUTE FUNCTION public.training_completions_immutable();

--
-- Name: user_signature_status trg_user_signature_status_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_user_signature_status_updated_at BEFORE UPDATE ON public.user_signature_status FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: ai_config trigger_ai_config_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_ai_config_updated_at BEFORE UPDATE ON public.ai_config FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: automation_rules trigger_automation_rules_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_automation_rules_updated_at BEFORE UPDATE ON public.automation_rules FOR EACH ROW EXECUTE FUNCTION public.update_rules_updated_at();

--
-- Name: named_conditions trigger_named_conditions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_named_conditions_updated_at BEFORE UPDATE ON public.named_conditions FOR EACH ROW EXECUTE FUNCTION public.update_rules_updated_at();

--
-- Name: automation_rules trigger_update_condition_usage; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_update_condition_usage AFTER INSERT OR DELETE OR UPDATE ON public.automation_rules FOR EACH ROW EXECUTE FUNCTION public.update_named_condition_usage();

--
-- Name: user_oauth_tokens trigger_update_connected_app_person_count; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_update_connected_app_person_count AFTER INSERT OR DELETE OR UPDATE ON public.user_oauth_tokens FOR EACH ROW EXECUTE FUNCTION public.update_connected_app_person_count();

--
-- Name: connected_apps update_connected_apps_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_connected_apps_updated_at BEFORE UPDATE ON public.connected_apps FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: gw_credentials update_gw_credentials_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_gw_credentials_updated_at BEFORE UPDATE ON public.gw_credentials FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: gw_groups update_gw_groups_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_gw_groups_updated_at BEFORE UPDATE ON public.gw_groups FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: gw_org_units update_gw_org_units_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_gw_org_units_updated_at BEFORE UPDATE ON public.gw_org_units FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: gw_synced_users update_gw_synced_users_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_gw_synced_users_updated_at BEFORE UPDATE ON public.gw_synced_users FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: modules update_modules_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_modules_updated_at BEFORE UPDATE ON public.modules FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: ms_credentials update_ms_credentials_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_ms_credentials_updated_at BEFORE UPDATE ON public.ms_credentials FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: ms_synced_groups update_ms_synced_groups_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_ms_synced_groups_updated_at BEFORE UPDATE ON public.ms_synced_groups FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: ms_synced_users update_ms_synced_users_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_ms_synced_users_updated_at BEFORE UPDATE ON public.ms_synced_users FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

--
-- Name: organization_modules update_organization_modules_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_organization_modules_updated_at BEFORE UPDATE ON public.organization_modules FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: organization_settings update_organization_settings_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_organization_settings_updated_at BEFORE UPDATE ON public.organization_settings FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

--
-- Name: user_requests user_requests_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER user_requests_updated_at BEFORE UPDATE ON public.user_requests FOR EACH ROW EXECUTE FUNCTION public.update_user_requests_updated_at();

--
-- Name: ai_chat_history ai_chat_history_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_chat_history
    ADD CONSTRAINT ai_chat_history_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: ai_chat_history ai_chat_history_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_chat_history
    ADD CONSTRAINT ai_chat_history_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: ai_config ai_config_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_config
    ADD CONSTRAINT ai_config_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: ai_usage_log ai_usage_log_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_usage_log
    ADD CONSTRAINT ai_usage_log_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: ai_usage_log ai_usage_log_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_usage_log
    ADD CONSTRAINT ai_usage_log_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: api_key_usage_logs api_key_usage_logs_api_key_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_key_usage_logs
    ADD CONSTRAINT api_key_usage_logs_api_key_id_fkey FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE CASCADE;

--
-- Name: app_access_events app_access_events_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_access_events
    ADD CONSTRAINT app_access_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: app_access_policy_state app_access_policy_state_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_access_policy_state
    ADD CONSTRAINT app_access_policy_state_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: app_access_pull_state app_access_pull_state_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.app_access_pull_state
    ADD CONSTRAINT app_access_pull_state_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: automation_rules automation_rules_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.automation_rules
    ADD CONSTRAINT automation_rules_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: automation_rules automation_rules_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.automation_rules
    ADD CONSTRAINT automation_rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: automation_rules automation_rules_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.automation_rules
    ADD CONSTRAINT automation_rules_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: bulk_operation_templates bulk_operation_templates_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bulk_operation_templates
    ADD CONSTRAINT bulk_operation_templates_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: bulk_operation_templates bulk_operation_templates_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bulk_operation_templates
    ADD CONSTRAINT bulk_operation_templates_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: bulk_operations bulk_operations_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bulk_operations
    ADD CONSTRAINT bulk_operations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: campaign_assignments campaign_assignments_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_assignments
    ADD CONSTRAINT campaign_assignments_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.signature_campaigns(id) ON DELETE CASCADE;

--
-- Name: connected_apps connected_apps_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.connected_apps
    ADD CONSTRAINT connected_apps_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: custom_field_definitions custom_field_definitions_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_field_definitions
    ADD CONSTRAINT custom_field_definitions_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: custom_field_definitions custom_field_definitions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_field_definitions
    ADD CONSTRAINT custom_field_definitions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: custom_labels custom_labels_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_labels
    ADD CONSTRAINT custom_labels_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: email_attempts email_attempts_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_attempts
    ADD CONSTRAINT email_attempts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: email_templates email_templates_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_templates
    ADD CONSTRAINT email_templates_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_signature_status fk_user_signature_status_campaign; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_status
    ADD CONSTRAINT fk_user_signature_status_campaign FOREIGN KEY (active_campaign_id) REFERENCES public.signature_campaigns(id) ON DELETE SET NULL;

--
-- Name: google_api_status google_api_status_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.google_api_status
    ADD CONSTRAINT google_api_status_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: google_scope_grants google_scope_grants_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.google_scope_grants
    ADD CONSTRAINT google_scope_grants_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: google_sign_in_settings google_sign_in_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.google_sign_in_settings
    ADD CONSTRAINT google_sign_in_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: group_scenario_builtin_state group_scenario_builtin_state_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_scenario_builtin_state
    ADD CONSTRAINT group_scenario_builtin_state_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: group_scenarios group_scenarios_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.group_scenarios
    ADD CONSTRAINT group_scenarios_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: gw_credentials gw_credentials_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_credentials
    ADD CONSTRAINT gw_credentials_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: gw_groups gw_groups_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_groups
    ADD CONSTRAINT gw_groups_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: gw_org_units gw_org_units_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_org_units
    ADD CONSTRAINT gw_org_units_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: gw_synced_users gw_synced_users_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gw_synced_users
    ADD CONSTRAINT gw_synced_users_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: helios_account_preferences helios_account_preferences_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_account_preferences
    ADD CONSTRAINT helios_account_preferences_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: helios_account_suspensions helios_account_suspensions_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_account_suspensions
    ADD CONSTRAINT helios_account_suspensions_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: helios_account_suspensions helios_account_suspensions_suspended_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_account_suspensions
    ADD CONSTRAINT helios_account_suspensions_suspended_by_fkey FOREIGN KEY (suspended_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: helios_api_key_details helios_api_key_details_api_key_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_api_key_details
    ADD CONSTRAINT helios_api_key_details_api_key_id_fkey FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE CASCADE;

--
-- Name: helios_audit_reviews helios_audit_reviews_audit_log_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_audit_reviews
    ADD CONSTRAINT helios_audit_reviews_audit_log_id_fkey FOREIGN KEY (audit_log_id) REFERENCES public.audit_logs(id) ON DELETE RESTRICT;

--
-- Name: helios_audit_reviews helios_audit_reviews_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_audit_reviews
    ADD CONSTRAINT helios_audit_reviews_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: helios_audit_reviews helios_audit_reviews_recorded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_audit_reviews
    ADD CONSTRAINT helios_audit_reviews_recorded_by_fkey FOREIGN KEY (recorded_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: helios_audit_reviews helios_audit_reviews_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_audit_reviews
    ADD CONSTRAINT helios_audit_reviews_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: helios_department_details helios_department_details_department_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_department_details
    ADD CONSTRAINT helios_department_details_department_id_fkey FOREIGN KEY (department_id) REFERENCES public.departments(id) ON DELETE CASCADE;

--
-- Name: helios_erase_salts helios_erase_salts_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erase_salts
    ADD CONSTRAINT helios_erase_salts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: helios_erased_files helios_erased_files_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_files
    ADD CONSTRAINT helios_erased_files_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: helios_erased_files helios_erased_files_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_files
    ADD CONSTRAINT helios_erased_files_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: helios_erased_names helios_erased_names_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_names
    ADD CONSTRAINT helios_erased_names_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.helios_erase_salts(organization_id) ON DELETE RESTRICT;

--
-- Name: helios_erased_names helios_erased_names_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_names
    ADD CONSTRAINT helios_erased_names_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.helios_erased_people(person_id) ON DELETE RESTRICT;

--
-- Name: helios_erased_people helios_erased_people_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_erased_people
    ADD CONSTRAINT helios_erased_people_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: helios_group_details helios_group_details_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_group_details
    ADD CONSTRAINT helios_group_details_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.groups(id) ON DELETE CASCADE;

--
-- Name: helios_group_member_roles helios_group_member_roles_member_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_group_member_roles
    ADD CONSTRAINT helios_group_member_roles_member_fkey FOREIGN KEY (group_id, person_id) REFERENCES public.group_members(group_id, person_id) ON DELETE CASCADE;

--
-- Name: helios_group_rule_options helios_group_rule_options_rule_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_group_rule_options
    ADD CONSTRAINT helios_group_rule_options_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES public.group_rules(id) ON DELETE CASCADE;

--
-- Name: helios_location_details helios_location_details_location_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_location_details
    ADD CONSTRAINT helios_location_details_location_id_fkey FOREIGN KEY (location_id) REFERENCES public.locations(id) ON DELETE CASCADE;

--
-- Name: helios_organization_details helios_organization_details_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_organization_details
    ADD CONSTRAINT helios_organization_details_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: helios_person_details helios_person_details_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_person_details
    ADD CONSTRAINT helios_person_details_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: helios_person_holds helios_person_holds_held_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_person_holds
    ADD CONSTRAINT helios_person_holds_held_by_fkey FOREIGN KEY (held_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: helios_person_holds helios_person_holds_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_person_holds
    ADD CONSTRAINT helios_person_holds_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: helios_person_holds helios_person_holds_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.helios_person_holds
    ADD CONSTRAINT helios_person_holds_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: lifecycle_tasks lifecycle_tasks_assignee_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_assignee_id_fkey FOREIGN KEY (assignee_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: lifecycle_tasks lifecycle_tasks_completed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_completed_by_fkey FOREIGN KEY (completed_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: lifecycle_tasks lifecycle_tasks_depends_on_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_depends_on_task_id_fkey FOREIGN KEY (depends_on_task_id) REFERENCES public.lifecycle_tasks(id) ON DELETE SET NULL;

--
-- Name: lifecycle_tasks lifecycle_tasks_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: lifecycle_tasks lifecycle_tasks_request_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_request_id_fkey FOREIGN KEY (request_id) REFERENCES public.user_requests(id) ON DELETE CASCADE;

--
-- Name: lifecycle_tasks lifecycle_tasks_scheduled_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_scheduled_action_id_fkey FOREIGN KEY (scheduled_action_id) REFERENCES public.scheduled_user_actions(id) ON DELETE SET NULL;

--
-- Name: lifecycle_tasks lifecycle_tasks_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.lifecycle_tasks
    ADD CONSTRAINT lifecycle_tasks_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: login_activity login_activity_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_activity
    ADD CONSTRAINT login_activity_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: login_activity_pull_state login_activity_pull_state_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_activity_pull_state
    ADD CONSTRAINT login_activity_pull_state_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: mail_search_jobs mail_search_jobs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mail_search_jobs
    ADD CONSTRAINT mail_search_jobs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: mail_search_matches mail_search_matches_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mail_search_matches
    ADD CONSTRAINT mail_search_matches_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.mail_search_jobs(id) ON DELETE CASCADE;

--
-- Name: mail_search_matches mail_search_matches_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mail_search_matches
    ADD CONSTRAINT mail_search_matches_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: media_asset_folders media_asset_folders_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_asset_folders
    ADD CONSTRAINT media_asset_folders_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: media_asset_folders media_asset_folders_parent_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_asset_folders
    ADD CONSTRAINT media_asset_folders_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.media_asset_folders(id) ON DELETE CASCADE;

--
-- Name: media_asset_settings media_asset_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_asset_settings
    ADD CONSTRAINT media_asset_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: media_assets media_assets_folder_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_assets
    ADD CONSTRAINT media_assets_folder_id_fkey FOREIGN KEY (folder_id) REFERENCES public.media_asset_folders(id) ON DELETE SET NULL;

--
-- Name: media_assets media_assets_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.media_assets
    ADD CONSTRAINT media_assets_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: ms_credentials ms_credentials_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_credentials
    ADD CONSTRAINT ms_credentials_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: ms_group_memberships ms_group_memberships_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_group_memberships
    ADD CONSTRAINT ms_group_memberships_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.ms_synced_groups(id) ON DELETE CASCADE;

--
-- Name: ms_group_memberships ms_group_memberships_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_group_memberships
    ADD CONSTRAINT ms_group_memberships_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: ms_group_memberships ms_group_memberships_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_group_memberships
    ADD CONSTRAINT ms_group_memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.ms_synced_users(id) ON DELETE CASCADE;

--
-- Name: ms_synced_groups ms_synced_groups_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_synced_groups
    ADD CONSTRAINT ms_synced_groups_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: ms_synced_users ms_synced_users_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ms_synced_users
    ADD CONSTRAINT ms_synced_users_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: named_conditions named_conditions_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.named_conditions
    ADD CONSTRAINT named_conditions_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: named_conditions named_conditions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.named_conditions
    ADD CONSTRAINT named_conditions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: named_conditions named_conditions_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.named_conditions
    ADD CONSTRAINT named_conditions_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: offboarding_templates offboarding_templates_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_templates
    ADD CONSTRAINT offboarding_templates_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: onboarding_requests onboarding_requests_approver_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_requests
    ADD CONSTRAINT onboarding_requests_approver_id_fkey FOREIGN KEY (approver_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: onboarding_requests onboarding_requests_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_requests
    ADD CONSTRAINT onboarding_requests_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: onboarding_requests onboarding_requests_requester_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_requests
    ADD CONSTRAINT onboarding_requests_requester_id_fkey FOREIGN KEY (requester_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: onboarding_templates onboarding_templates_default_manager_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_templates
    ADD CONSTRAINT onboarding_templates_default_manager_id_fkey FOREIGN KEY (default_manager_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: onboarding_templates onboarding_templates_department_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_templates
    ADD CONSTRAINT onboarding_templates_department_id_fkey FOREIGN KEY (department_id) REFERENCES public.departments(id) ON DELETE SET NULL;

--
-- Name: onboarding_templates onboarding_templates_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.onboarding_templates
    ADD CONSTRAINT onboarding_templates_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: organization_modules organization_modules_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_modules
    ADD CONSTRAINT organization_modules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: organization_settings organization_settings_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.organization_settings
    ADD CONSTRAINT organization_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: password_setup_tokens password_setup_tokens_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.password_setup_tokens
    ADD CONSTRAINT password_setup_tokens_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: password_setup_tokens password_setup_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.password_setup_tokens
    ADD CONSTRAINT password_setup_tokens_user_id_fkey FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: platform_accounts platform_accounts_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_accounts
    ADD CONSTRAINT platform_accounts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: platform_accounts platform_accounts_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_accounts
    ADD CONSTRAINT platform_accounts_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: platform_licenses platform_licenses_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_licenses
    ADD CONSTRAINT platform_licenses_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: public_assets public_assets_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.public_assets
    ADD CONSTRAINT public_assets_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: public_assets public_assets_uploaded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.public_assets
    ADD CONSTRAINT public_assets_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: relay_config relay_config_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.relay_config
    ADD CONSTRAINT relay_config_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: relay_rules relay_rules_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.relay_rules
    ADD CONSTRAINT relay_rules_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.groups(id) ON DELETE CASCADE;

--
-- Name: relay_rules relay_rules_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.relay_rules
    ADD CONSTRAINT relay_rules_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: rule_evaluation_log rule_evaluation_log_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_evaluation_log
    ADD CONSTRAINT rule_evaluation_log_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: rule_evaluation_log rule_evaluation_log_rule_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_evaluation_log
    ADD CONSTRAINT rule_evaluation_log_rule_id_fkey FOREIGN KEY (rule_id) REFERENCES public.automation_rules(id) ON DELETE SET NULL;

--
-- Name: rule_evaluation_log rule_evaluation_log_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.rule_evaluation_log
    ADD CONSTRAINT rule_evaluation_log_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: scheduled_user_actions scheduled_user_actions_depends_on_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_user_actions
    ADD CONSTRAINT scheduled_user_actions_depends_on_action_id_fkey FOREIGN KEY (depends_on_action_id) REFERENCES public.scheduled_user_actions(id) ON DELETE SET NULL;

--
-- Name: scheduled_user_actions scheduled_user_actions_offboarding_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_user_actions
    ADD CONSTRAINT scheduled_user_actions_offboarding_template_id_fkey FOREIGN KEY (offboarding_template_id) REFERENCES public.offboarding_templates(id) ON DELETE SET NULL;

--
-- Name: scheduled_user_actions scheduled_user_actions_onboarding_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_user_actions
    ADD CONSTRAINT scheduled_user_actions_onboarding_template_id_fkey FOREIGN KEY (onboarding_template_id) REFERENCES public.onboarding_templates(id) ON DELETE SET NULL;

--
-- Name: scheduled_user_actions scheduled_user_actions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_user_actions
    ADD CONSTRAINT scheduled_user_actions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: scheduled_user_actions scheduled_user_actions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scheduled_user_actions
    ADD CONSTRAINT scheduled_user_actions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: security_events security_events_acknowledged_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_events
    ADD CONSTRAINT security_events_acknowledged_by_fkey FOREIGN KEY (acknowledged_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: security_events security_events_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_events
    ADD CONSTRAINT security_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: security_events security_events_resolved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_events
    ADD CONSTRAINT security_events_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: security_events security_events_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.security_events
    ADD CONSTRAINT security_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: signature_assignments signature_assignments_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_assignments
    ADD CONSTRAINT signature_assignments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: signature_assignments signature_assignments_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_assignments
    ADD CONSTRAINT signature_assignments_template_id_fkey FOREIGN KEY (template_id) REFERENCES public.signature_templates(id) ON DELETE CASCADE;

--
-- Name: signature_campaigns signature_campaigns_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_campaigns
    ADD CONSTRAINT signature_campaigns_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: signature_campaigns signature_campaigns_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_campaigns
    ADD CONSTRAINT signature_campaigns_template_id_fkey FOREIGN KEY (template_id) REFERENCES public.signature_templates(id) ON DELETE RESTRICT;

--
-- Name: signature_sync_logs signature_sync_logs_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_sync_logs
    ADD CONSTRAINT signature_sync_logs_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.signature_campaigns(id) ON DELETE SET NULL;

--
-- Name: signature_sync_logs signature_sync_logs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_sync_logs
    ADD CONSTRAINT signature_sync_logs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: signature_sync_logs signature_sync_logs_triggered_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_sync_logs
    ADD CONSTRAINT signature_sync_logs_triggered_by_fkey FOREIGN KEY (triggered_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: signature_templates signature_templates_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_templates
    ADD CONSTRAINT signature_templates_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: signature_tracking_events signature_tracking_events_pixel_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_tracking_events
    ADD CONSTRAINT signature_tracking_events_pixel_id_fkey FOREIGN KEY (pixel_id) REFERENCES public.signature_tracking_pixels(id) ON DELETE CASCADE;

--
-- Name: signature_tracking_pixels signature_tracking_pixels_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_tracking_pixels
    ADD CONSTRAINT signature_tracking_pixels_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.signature_campaigns(id) ON DELETE CASCADE;

--
-- Name: signature_tracking_pixels signature_tracking_pixels_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_tracking_pixels
    ADD CONSTRAINT signature_tracking_pixels_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: signature_user_tracking signature_user_tracking_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_user_tracking
    ADD CONSTRAINT signature_user_tracking_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.signature_campaigns(id) ON DELETE SET NULL;

--
-- Name: signature_user_tracking signature_user_tracking_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_user_tracking
    ADD CONSTRAINT signature_user_tracking_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: signature_user_tracking signature_user_tracking_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_user_tracking
    ADD CONSTRAINT signature_user_tracking_template_id_fkey FOREIGN KEY (template_id) REFERENCES public.signature_templates(id) ON DELETE SET NULL;

--
-- Name: signature_user_tracking signature_user_tracking_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signature_user_tracking
    ADD CONSTRAINT signature_user_tracking_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: template_assignments template_assignments_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.template_assignments
    ADD CONSTRAINT template_assignments_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: template_assignments template_assignments_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.template_assignments
    ADD CONSTRAINT template_assignments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: template_assignments template_assignments_target_department_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.template_assignments
    ADD CONSTRAINT template_assignments_target_department_id_fkey FOREIGN KEY (target_department_id) REFERENCES public.departments(id) ON DELETE CASCADE;

--
-- Name: template_assignments template_assignments_target_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.template_assignments
    ADD CONSTRAINT template_assignments_target_user_id_fkey FOREIGN KEY (target_user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: template_assignments template_assignments_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.template_assignments
    ADD CONSTRAINT template_assignments_template_id_fkey FOREIGN KEY (template_id) REFERENCES public.signature_templates(id) ON DELETE CASCADE;

--
-- Name: training_completions training_completions_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_completions
    ADD CONSTRAINT training_completions_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: training_completions training_completions_requirement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_completions
    ADD CONSTRAINT training_completions_requirement_id_fkey FOREIGN KEY (requirement_id) REFERENCES public.training_requirements(id) ON DELETE CASCADE;

--
-- Name: training_content training_content_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_content
    ADD CONSTRAINT training_content_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: training_content training_content_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_content
    ADD CONSTRAINT training_content_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: training_quiz_questions training_quiz_questions_content_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_quiz_questions
    ADD CONSTRAINT training_quiz_questions_content_id_fkey FOREIGN KEY (content_id) REFERENCES public.training_content(id) ON DELETE CASCADE;

--
-- Name: training_requirements training_requirements_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_requirements
    ADD CONSTRAINT training_requirements_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: training_requirements training_requirements_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_requirements
    ADD CONSTRAINT training_requirements_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: training_requirements training_requirements_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_requirements
    ADD CONSTRAINT training_requirements_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: training_requirements training_requirements_waived_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_requirements
    ADD CONSTRAINT training_requirements_waived_by_fkey FOREIGN KEY (waived_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: training_webhook_deliveries training_webhook_deliveries_endpoint_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_webhook_deliveries
    ADD CONSTRAINT training_webhook_deliveries_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES public.training_webhook_endpoints(id) ON DELETE CASCADE;

--
-- Name: training_webhook_deliveries training_webhook_deliveries_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_webhook_deliveries
    ADD CONSTRAINT training_webhook_deliveries_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: training_webhook_deliveries training_webhook_deliveries_requirement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_webhook_deliveries
    ADD CONSTRAINT training_webhook_deliveries_requirement_id_fkey FOREIGN KEY (requirement_id) REFERENCES public.training_requirements(id) ON DELETE CASCADE;

--
-- Name: training_webhook_endpoints training_webhook_endpoints_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_webhook_endpoints
    ADD CONSTRAINT training_webhook_endpoints_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: training_webhook_endpoints training_webhook_endpoints_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.training_webhook_endpoints
    ADD CONSTRAINT training_webhook_endpoints_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_dashboard_widgets user_dashboard_widgets_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_dashboard_widgets
    ADD CONSTRAINT user_dashboard_widgets_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_expertise_topics user_expertise_topics_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_expertise_topics
    ADD CONSTRAINT user_expertise_topics_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_field_drift user_field_drift_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_field_drift
    ADD CONSTRAINT user_field_drift_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_field_drift user_field_drift_resolved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_field_drift
    ADD CONSTRAINT user_field_drift_resolved_by_fkey FOREIGN KEY (resolved_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_field_drift user_field_drift_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_field_drift
    ADD CONSTRAINT user_field_drift_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_field_visibility user_field_visibility_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_field_visibility
    ADD CONSTRAINT user_field_visibility_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_fun_facts user_fun_facts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_fun_facts
    ADD CONSTRAINT user_fun_facts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_google_snapshots user_google_snapshots_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_google_snapshots
    ADD CONSTRAINT user_google_snapshots_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_google_snapshots user_google_snapshots_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_google_snapshots
    ADD CONSTRAINT user_google_snapshots_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_initial_passwords user_initial_passwords_cleared_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_initial_passwords
    ADD CONSTRAINT user_initial_passwords_cleared_by_fkey FOREIGN KEY (cleared_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_initial_passwords user_initial_passwords_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_initial_passwords
    ADD CONSTRAINT user_initial_passwords_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_initial_passwords user_initial_passwords_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_initial_passwords
    ADD CONSTRAINT user_initial_passwords_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_initial_passwords user_initial_passwords_revealed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_initial_passwords
    ADD CONSTRAINT user_initial_passwords_revealed_by_fkey FOREIGN KEY (revealed_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_interests user_interests_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_interests
    ADD CONSTRAINT user_interests_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_lifecycle_logs user_lifecycle_logs_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_lifecycle_logs
    ADD CONSTRAINT user_lifecycle_logs_action_id_fkey FOREIGN KEY (action_id) REFERENCES public.scheduled_user_actions(id) ON DELETE SET NULL;

--
-- Name: user_lifecycle_logs user_lifecycle_logs_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_lifecycle_logs
    ADD CONSTRAINT user_lifecycle_logs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_lifecycle_logs user_lifecycle_logs_triggered_by_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_lifecycle_logs
    ADD CONSTRAINT user_lifecycle_logs_triggered_by_user_id_fkey FOREIGN KEY (triggered_by_user_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_lifecycle_logs user_lifecycle_logs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_lifecycle_logs
    ADD CONSTRAINT user_lifecycle_logs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_media user_media_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_media
    ADD CONSTRAINT user_media_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_media user_media_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_media
    ADD CONSTRAINT user_media_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_oauth_tokens user_oauth_tokens_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_oauth_tokens
    ADD CONSTRAINT user_oauth_tokens_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_requests user_requests_approved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_requests
    ADD CONSTRAINT user_requests_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_requests user_requests_department_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_requests
    ADD CONSTRAINT user_requests_department_id_fkey FOREIGN KEY (department_id) REFERENCES public.departments(id) ON DELETE SET NULL;

--
-- Name: user_requests user_requests_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_requests
    ADD CONSTRAINT user_requests_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_requests user_requests_reports_to_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_requests
    ADD CONSTRAINT user_requests_reports_to_id_fkey FOREIGN KEY (reports_to_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_requests user_requests_requested_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_requests
    ADD CONSTRAINT user_requests_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_requests user_requests_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_requests
    ADD CONSTRAINT user_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_signature_assignments user_signature_assignments_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_assignments
    ADD CONSTRAINT user_signature_assignments_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.signature_campaigns(id) ON DELETE CASCADE;

--
-- Name: user_signature_assignments user_signature_assignments_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_assignments
    ADD CONSTRAINT user_signature_assignments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_signature_assignments user_signature_assignments_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_assignments
    ADD CONSTRAINT user_signature_assignments_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_signature_status user_signature_status_assignment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_status
    ADD CONSTRAINT user_signature_status_assignment_id_fkey FOREIGN KEY (assignment_id) REFERENCES public.signature_assignments(id) ON DELETE SET NULL;

--
-- Name: user_signature_status user_signature_status_current_template_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_status
    ADD CONSTRAINT user_signature_status_current_template_id_fkey FOREIGN KEY (current_template_id) REFERENCES public.signature_templates(id) ON DELETE SET NULL;

--
-- Name: user_signature_status user_signature_status_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_status
    ADD CONSTRAINT user_signature_status_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_signature_status user_signature_status_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_signature_status
    ADD CONSTRAINT user_signature_status_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: user_training_progress user_training_progress_assigned_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_training_progress
    ADD CONSTRAINT user_training_progress_assigned_by_fkey FOREIGN KEY (assigned_by) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: user_training_progress user_training_progress_content_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_training_progress
    ADD CONSTRAINT user_training_progress_content_id_fkey FOREIGN KEY (content_id) REFERENCES public.training_content(id) ON DELETE CASCADE;

--
-- Name: user_training_progress user_training_progress_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_training_progress
    ADD CONSTRAINT user_training_progress_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- Name: user_training_progress user_training_progress_request_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_training_progress
    ADD CONSTRAINT user_training_progress_request_id_fkey FOREIGN KEY (request_id) REFERENCES public.user_requests(id);

--
-- Name: user_training_progress user_training_progress_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_training_progress
    ADD CONSTRAINT user_training_progress_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.people(id) ON DELETE RESTRICT;

--
-- Name: workspace_members workspace_members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.accounts(id) ON DELETE RESTRICT;

--
-- Name: workspace_members workspace_members_workspace_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES public.workspaces(id) ON DELETE CASCADE;

--
-- Name: workspaces workspaces_organization_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE RESTRICT;

--
-- PostgreSQL database dump complete
--

-- ======== END DUMP ========

-- Seed rows ---------------------------------------------------------------------

INSERT INTO public.modules (name, slug, description, version, is_available, config_schema)
VALUES ('Google Workspace', 'google_workspace', 'Sync users and groups from Google Workspace', '1.0.0', true, '{}');

INSERT INTO public.default_custom_fields (field_key, field_label, field_type, field_category, field_options, placeholder, help_text, display_order, icon_name) VALUES
  ('professional_designation', 'Professional Designation', 'text', 'professional', '[]', 'e.g. PMP, CPA, PhD', 'Professional certifications or designations', 10, 'Award'),
  ('preferred_contact', 'Preferred Contact Method', 'select', 'general', '["Email", "Phone", "Chat", "In person"]', 'Select a method', 'How you prefer to be contacted', 20, 'MessageSquare'),
  ('office_hours', 'Office Hours', 'text', 'professional', '[]', 'e.g. Mon-Fri 9am-5pm', 'When you are available', 30, 'Calendar'),
  ('certification_badge', 'Certification Badge', 'image', 'branding', '[]', '', 'A certification badge image', 40, 'Shield'),
  ('company_badge', 'Company Badge', 'image', 'branding', '[]', '', 'A secondary company logo or badge', 50, 'Building2'),
  ('achievement_badge', 'Achievement Badge', 'image', 'branding', '[]', '', 'An award or achievement badge', 60, 'Trophy'),
  ('partner_logo', 'Partner Logo', 'image', 'branding', '[]', '', 'A partner or affiliate logo', 70, 'Handshake');

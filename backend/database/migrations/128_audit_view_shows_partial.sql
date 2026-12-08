-- 128_audit_view_shows_partial.sql
--
-- audit_logs_unified: a partly failed action reads as "partial", not "success".
--
-- security_audit_logs.outcome can be 'partial': some of what was asked for
-- happened and some did not (an offboarding where one step failed, a bulk
-- change where some rows were refused). The view from migration 070 mapped
-- 'partial' to 'success' because the Audit log page knew three results. The
-- page then showed a run with failed steps as Success, next to its own error
-- text. The page now knows "partial" and filters on it, so the view passes it
-- through.
--
-- Read side only. Same columns, same order, same types: the one change is the
-- CASE on outcome. No stored row changes, and the hash chain is not touched.
-- Idempotent (CREATE OR REPLACE).

CREATE OR REPLACE VIEW audit_logs_unified AS
  SELECT
    id,
    organization_id,
    user_id,
    actor_id,
    action,
    resource_type,
    resource_id,
    description,
    metadata,
    ip_address,
    user_agent,
    created_at,
    actor_type,
    api_key_id,
    api_key_name,
    vendor_name,
    vendor_technician_name,
    vendor_technician_email,
    ticket_reference,
    service_name,
    service_owner,
    result
  FROM activity_logs
  UNION ALL
  SELECT
    id,
    organization_id,
    actor_id                                   AS user_id,
    actor_id,
    action,
    target_type                                AS resource_type,
    target_id::text                            AS resource_id,
    COALESCE(error_message, target_identifier, action) AS description,
    changes_after                              AS metadata,
    actor_ip                                   AS ip_address,
    actor_user_agent                           AS user_agent,
    "timestamp"                                AS created_at,
    CASE actor_type
      WHEN 'user'      THEN 'internal'
      WHEN 'anonymous' THEN 'internal'
      WHEN 'mtp'       THEN 'vendor'
      ELSE 'service'
    END                                        AS actor_type,
    NULL::uuid                                 AS api_key_id,
    NULL::varchar                              AS api_key_name,
    NULL::varchar                              AS vendor_name,
    NULL::varchar                              AS vendor_technician_name,
    NULL::varchar                              AS vendor_technician_email,
    ticket_reference,
    NULL::varchar                              AS service_name,
    NULL::varchar                              AS service_owner,
    CASE outcome
      WHEN 'blocked' THEN 'denied'
      ELSE outcome
    END                                        AS result
  FROM security_audit_logs;

-- 124_redact_secrets_in_activity_logs.sql
--
-- Hides secrets that earlier builds stored in activity_logs: request and
-- response bodies kept by the Google and Microsoft proxies, and console
-- commands typed with a flag such as --password=... From this release the
-- writers redact before storing (backend/src/lib/audit-redaction.ts); this
-- applies the same rules to rows already written.
--
-- The rules match lib/audit-redaction.ts:
--   - an object key containing password, token, secret, api key, private key
--     or service account key has its value replaced with "[REDACTED]", unless
--     the value is a boolean, number or null (changePasswordAtNextLogin stays);
--   - in any text, a flag naming a secret (--password=x, --pwd "x y") keeps the
--     flag and loses the value, except --password=auto; a "key": "value" pair
--     naming a secret loses the value.
--
-- Only rows that change are updated, so running it again changes nothing.
-- security_audit_logs is not touched: it is hash-chained, and editing a row
-- would break the chain. See docs/UPGRADING.md.

CREATE OR REPLACE FUNCTION pg_temp.helios_redact_text(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $fn$
  SELECT CASE WHEN t IS NULL THEN NULL ELSE
    regexp_replace(
      regexp_replace(
        t,
        '(^|\s)(--?[[:alnum:]_-]*(pass(word|wd)?|pwd|secret|token|api[-_]?key|private[-_]?key)[[:alnum:]_-]*)(=|\s+)(?!auto(\s|$|"|'')|"auto"|''auto''|--)("[^"]*"|''[^'']*''|[^\s"'']+)',
        '\1\2\5[REDACTED]',
        'gi'
      ),
      '("[[:alnum:]_-]*(pass(word|wd)?|pwd|secret|token|api[-_]?key|private[-_]?key)[[:alnum:]_-]*"\s*:\s*)"([^"\\]|\\.)*"',
      '\1"[REDACTED]"',
      'gi'
    )
  END
$fn$;

CREATE OR REPLACE FUNCTION pg_temp.helios_redact_jsonb(j jsonb) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE AS $fn$
DECLARE
  result jsonb;
BEGIN
  IF j IS NULL THEN
    RETURN NULL;
  END IF;
  CASE jsonb_typeof(j)
    WHEN 'object' THEN
      SELECT coalesce(jsonb_object_agg(
               k,
               CASE
                 WHEN k ~* '(password|token|secret|apikey|api_key|privatekey|private_key|serviceaccountkey|service_account_key)'
                      AND jsonb_typeof(v) NOT IN ('boolean', 'number', 'null')
                   THEN '"[REDACTED]"'::jsonb
                 ELSE pg_temp.helios_redact_jsonb(v)
               END), '{}'::jsonb)
        INTO result
        FROM jsonb_each(j) AS e(k, v);
      RETURN result;
    WHEN 'array' THEN
      SELECT coalesce(jsonb_agg(pg_temp.helios_redact_jsonb(v) ORDER BY ord), '[]'::jsonb)
        INTO result
        FROM jsonb_array_elements(j) WITH ORDINALITY AS a(v, ord);
      RETURN result;
    WHEN 'string' THEN
      RETURN to_jsonb(pg_temp.helios_redact_text(j #>> '{}'));
    ELSE
      RETURN j;
  END CASE;
END
$fn$;

-- Narrow first with a cheap text match, then update only rows that change.
UPDATE activity_logs AS a
   SET metadata = pg_temp.helios_redact_jsonb(a.metadata),
       description = pg_temp.helios_redact_text(a.description)
 WHERE (a.metadata::text ~* '(pass|pwd|secret|token|key)' OR a.description ~* '(pass|pwd|secret|token|key)')
   AND (a.metadata IS DISTINCT FROM pg_temp.helios_redact_jsonb(a.metadata)
        OR a.description IS DISTINCT FROM pg_temp.helios_redact_text(a.description));

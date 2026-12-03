-- 120_signature_permission_levels.sql
--
-- Signature permission levels: admin, designer, campaign_manager, helpdesk,
-- viewer. A designer can create and edit templates without being an admin and
-- without being able to publish; a campaign manager publishes and runs
-- campaigns. The service, routes and screens use these levels
-- (services/signature-permissions.service.ts, middleware/signature-auth.ts).
--
-- The install schema has a signature_permissions table with a different shape
-- (permission_type, scope, target_id) that no code reads or writes, and none of
-- the level functions. This adds what the level code needs, on top of that
-- table:
--   - permission_level and notes columns;
--   - one row per person (the service upserts on organization_id, user_id);
--   - permission_type made optional, since the level code does not set it;
--   - the change history table and its trigger;
--   - the two level functions, and the view rebuilt on permission_level.
--
-- Organisation admins always have the admin level. Everyone else is viewer
-- unless granted a level. An expired or inactive grant counts as no grant.
--
-- Additive only, idempotent. The view keeps its column names and types.

ALTER TABLE signature_permissions
    ADD COLUMN IF NOT EXISTS permission_level VARCHAR(30),
    ADD COLUMN IF NOT EXISTS notes TEXT;

ALTER TABLE signature_permissions
    ALTER COLUMN permission_type DROP NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'signature_permissions_permission_level_check'
    ) THEN
        ALTER TABLE signature_permissions
            ADD CONSTRAINT signature_permissions_permission_level_check
            CHECK (permission_level IS NULL OR permission_level IN
                ('admin', 'designer', 'campaign_manager', 'helpdesk', 'viewer'));
    END IF;
END $$;

-- A row written in the old shape with a level name in permission_type keeps
-- that level.
UPDATE signature_permissions
   SET permission_level = permission_type
 WHERE permission_level IS NULL
   AND permission_type IN ('admin', 'designer', 'campaign_manager', 'helpdesk', 'viewer');

-- The service upserts ON CONFLICT (organization_id, user_id), which needs a
-- plain (not partial) unique index. No code has ever written the old shape,
-- so no person has more than one row.
CREATE UNIQUE INDEX IF NOT EXISTS signature_permissions_org_user_key
    ON signature_permissions (organization_id, user_id);

-- Change history: one row for every grant, change and removal.
CREATE TABLE IF NOT EXISTS signature_permission_audit (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    target_user_id UUID NOT NULL,
    action VARCHAR(20) NOT NULL CHECK (action IN ('grant', 'revoke', 'update')),
    old_permission_level VARCHAR(30),
    new_permission_level VARCHAR(30),
    performed_by UUID REFERENCES organization_users(id) ON DELETE SET NULL,
    ip_address VARCHAR(45),
    user_agent TEXT,
    reason TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_signature_permission_audit_org
    ON signature_permission_audit (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_signature_permission_audit_user
    ON signature_permission_audit (target_user_id, created_at DESC);

CREATE OR REPLACE FUNCTION audit_signature_permission_change()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.permission_level IS NOT NULL THEN
            INSERT INTO signature_permission_audit (
                organization_id, target_user_id, action,
                old_permission_level, new_permission_level, performed_by
            ) VALUES (
                NEW.organization_id, NEW.user_id, 'grant',
                NULL, NEW.permission_level, NEW.granted_by
            );
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'UPDATE' THEN
        IF NEW.permission_level IS DISTINCT FROM OLD.permission_level THEN
            INSERT INTO signature_permission_audit (
                organization_id, target_user_id, action,
                old_permission_level, new_permission_level, performed_by
            ) VALUES (
                NEW.organization_id, NEW.user_id, 'update',
                OLD.permission_level, NEW.permission_level, NEW.granted_by
            );
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'DELETE' THEN
        IF OLD.permission_level IS NOT NULL THEN
            INSERT INTO signature_permission_audit (
                organization_id, target_user_id, action,
                old_permission_level, new_permission_level, performed_by
            ) VALUES (
                OLD.organization_id, OLD.user_id, 'revoke',
                OLD.permission_level, NULL, NULL
            );
        END IF;
        RETURN OLD;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_signature_permissions ON signature_permissions;
CREATE TRIGGER trg_audit_signature_permissions
    AFTER INSERT OR UPDATE OR DELETE ON signature_permissions
    FOR EACH ROW EXECUTE FUNCTION audit_signature_permission_change();

-- The level a person holds: admin for organisation admins, otherwise their
-- active, unexpired grant, otherwise viewer.
CREATE OR REPLACE FUNCTION get_user_signature_permission_level(p_user_id UUID)
RETURNS VARCHAR(30) AS $$
DECLARE
    v_level VARCHAR(30);
BEGIN
    IF EXISTS (SELECT 1 FROM organization_users WHERE id = p_user_id AND role = 'admin') THEN
        RETURN 'admin';
    END IF;

    SELECT permission_level INTO v_level
      FROM signature_permissions
     WHERE user_id = p_user_id
       AND permission_level IS NOT NULL
       AND is_active IS NOT FALSE
       AND (expires_at IS NULL OR expires_at > NOW())
     LIMIT 1;

    RETURN COALESCE(v_level, 'viewer');
END;
$$ LANGUAGE plpgsql STABLE;

-- Whether a person holds at least the required level. The levels below admin
-- are separate duties, not a ladder: a designer cannot run campaigns and a
-- campaign manager cannot edit templates. Everyone can view.
CREATE OR REPLACE FUNCTION user_has_signature_permission(
    p_user_id UUID,
    p_required_level VARCHAR(30)
)
RETURNS BOOLEAN AS $$
DECLARE
    v_level VARCHAR(30) := get_user_signature_permission_level(p_user_id);
BEGIN
    RETURN CASE p_required_level
        WHEN 'viewer' THEN TRUE
        WHEN 'helpdesk' THEN v_level IN ('admin', 'helpdesk')
        WHEN 'campaign_manager' THEN v_level IN ('admin', 'campaign_manager')
        WHEN 'designer' THEN v_level IN ('admin', 'designer')
        WHEN 'admin' THEN v_level = 'admin'
        ELSE FALSE
    END;
END;
$$ LANGUAGE plpgsql STABLE;

CREATE OR REPLACE VIEW user_signature_permissions AS
 SELECT ou.id AS user_id,
    ou.organization_id,
    ou.email,
    ou.first_name,
    ou.last_name,
    COALESCE(
        CASE WHEN (ou.role)::text = 'admin' THEN 'admin'::text ELSE NULL::text END,
        (sp.permission_level)::text,
        'viewer'::text) AS effective_permission,
    (sp.permission_level)::character varying(50) AS explicit_permission,
    sp.granted_by,
    sp.granted_at,
    sp.expires_at,
    ((ou.role)::text = 'admin'::text) AS is_org_admin
   FROM organization_users ou
     LEFT JOIN signature_permissions sp
       ON sp.user_id = ou.id
      AND sp.permission_level IS NOT NULL
      AND sp.is_active IS NOT FALSE
      AND (sp.expires_at IS NULL OR sp.expires_at > now());

COMMENT ON COLUMN signature_permissions.permission_level IS
  'Signature permission level: admin, designer, campaign_manager, helpdesk or viewer.';
COMMENT ON TABLE signature_permission_audit IS
  'Every grant, change and removal of a signature permission level.';

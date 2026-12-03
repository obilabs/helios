-- 122_custom_field_settings.sql
--
-- Custom profile fields an admin defines (for example a professional
-- designation, office hours, a certification badge): their label, category,
-- where they show (profile, directory, signatures), options and help text, and
-- a list of ready-made fields to start from. The service and routes use these
-- (services/custom-fields.service.ts, routes/custom-fields.routes.ts).
--
-- The install schema has custom_field_definitions with an older set of
-- columns (display_name, options, section). This adds the columns the code
-- reads and writes, copies the old values across, and makes the old columns
-- optional so a new field can be saved.
--
-- The ready-made list leaves out fields Helios already has on every person
-- (pronouns, bio, interests, time zone, location): offering them again would
-- give the same fact two homes.
--
-- Additive only, idempotent.

ALTER TABLE custom_field_definitions
    ADD COLUMN IF NOT EXISTS field_label VARCHAR(255),
    ADD COLUMN IF NOT EXISTS field_category VARCHAR(50) DEFAULT 'general',
    ADD COLUMN IF NOT EXISTS is_visible_to_user BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS is_visible_in_directory BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS is_visible_in_profile BOOLEAN DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS is_used_in_signatures BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS field_options JSONB DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS placeholder VARCHAR(255),
    ADD COLUMN IF NOT EXISTS help_text TEXT,
    ADD COLUMN IF NOT EXISTS default_value TEXT,
    ADD COLUMN IF NOT EXISTS icon_name VARCHAR(50),
    ADD COLUMN IF NOT EXISTS max_file_size INTEGER,
    ADD COLUMN IF NOT EXISTS allowed_file_types JSONB DEFAULT '["image/png", "image/jpeg", "image/svg+xml"]'::jsonb,
    ADD COLUMN IF NOT EXISTS image_dimensions JSONB,
    ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES organization_users(id) ON DELETE SET NULL;

-- Carry the older columns' values into the ones the code uses.
UPDATE custom_field_definitions
   SET field_label = COALESCE(field_label, display_name),
       field_options = CASE WHEN field_options IS NULL OR field_options = '[]'::jsonb
                            THEN COALESCE(options, '[]'::jsonb) ELSE field_options END,
       field_category = COALESCE(NULLIF(field_category, 'general'), section, 'general'),
       help_text = COALESCE(help_text, description)
 WHERE field_label IS NULL;

ALTER TABLE custom_field_definitions ALTER COLUMN display_name DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_custom_field_defs_org_active
    ON custom_field_definitions (organization_id, is_active);

-- Ready-made fields an admin can add.
CREATE TABLE IF NOT EXISTS default_custom_fields (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    field_key VARCHAR(100) NOT NULL UNIQUE,
    field_label VARCHAR(255) NOT NULL,
    field_type VARCHAR(50) NOT NULL,
    field_category VARCHAR(50) DEFAULT 'general',
    field_options JSONB DEFAULT '[]'::jsonb,
    placeholder VARCHAR(255),
    help_text TEXT,
    display_order INTEGER DEFAULT 0,
    icon_name VARCHAR(50),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO default_custom_fields
    (field_key, field_label, field_type, field_category, field_options, placeholder, help_text, display_order, icon_name)
VALUES
    ('professional_designation', 'Professional Designation', 'text', 'professional', '[]', 'e.g. PMP, CPA, PhD', 'Professional certifications or designations', 10, 'Award'),
    ('preferred_contact', 'Preferred Contact Method', 'select', 'general', '["Email", "Phone", "Chat", "In person"]', 'Select a method', 'How you prefer to be contacted', 20, 'MessageSquare'),
    ('office_hours', 'Office Hours', 'text', 'professional', '[]', 'e.g. Mon-Fri 9am-5pm', 'When you are available', 30, 'Calendar'),
    ('certification_badge', 'Certification Badge', 'image', 'branding', '[]', '', 'A certification badge image', 40, 'Shield'),
    ('company_badge', 'Company Badge', 'image', 'branding', '[]', '', 'A secondary company logo or badge', 50, 'Building2'),
    ('achievement_badge', 'Achievement Badge', 'image', 'branding', '[]', '', 'An award or achievement badge', 60, 'Trophy'),
    ('partner_logo', 'Partner Logo', 'image', 'branding', '[]', '', 'A partner or affiliate logo', 70, 'Handshake')
ON CONFLICT (field_key) DO NOTHING;

-- Adds the starter fields to an organisation; fields it already has are kept.
CREATE OR REPLACE FUNCTION initialize_default_custom_fields(org_id UUID, created_by_id UUID)
RETURNS void AS $$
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
$$ LANGUAGE plpgsql;

COMMENT ON TABLE default_custom_fields IS
  'Ready-made custom fields an admin can add to the organisation.';
COMMENT ON COLUMN custom_field_definitions.is_used_in_signatures IS
  'Whether the field can be used in email signature templates.';

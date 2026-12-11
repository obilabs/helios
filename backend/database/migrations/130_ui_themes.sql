-- 130_ui_themes.sql
--
-- Themes, kept on the server instead of in each browser.
--
-- Helios offers the shared ObiLabs themes (@obilabs/ui-foundation). What a
-- person sees comes from two choices:
--   * the THEME, an accent colour an administrator picks for the whole
--     organisation: a built-in one (Helios, Aegis) or one of the
--     organisation's own, kept in ui_themes;
--   * the MODE, light, dark or "system" (match the device), which each person
--     picks for themselves and which is kept on their row in
--     organization_users. NULL means they have not picked, and the Helios
--     default (light) applies.
--
-- The API checks the same rules with the shared package, which also refuses
-- colours that are hard to read in light or dark mode. The CHECKs here stop
-- anything that bypasses the API from storing a value the page would refuse.
--
-- Additive and re-runnable.

CREATE TABLE IF NOT EXISTS public.ui_themes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
    theme_key text NOT NULL CHECK (theme_key ~ '^custom-[a-z0-9-]{1,40}$'),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
    accent text NOT NULL CHECK (accent ~ '^#[0-9a-f]{6}$'),
    created_by uuid REFERENCES public.organization_users(id) ON DELETE RESTRICT,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    deleted_at timestamp with time zone,
    UNIQUE (organization_id, theme_key)
);

-- Two live themes may not share a name; a removed theme frees its name.
CREATE UNIQUE INDEX IF NOT EXISTS ui_themes_live_name
    ON public.ui_themes (organization_id, lower(name))
    WHERE deleted_at IS NULL;

-- The organisation's theme. No row means the Helios default.
CREATE TABLE IF NOT EXISTS public.ui_theme_settings (
    organization_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
    theme_key text NOT NULL CHECK (theme_key IN ('helios', 'aegis') OR theme_key ~ '^custom-[a-z0-9-]{1,40}$'),
    updated_by uuid REFERENCES public.organization_users(id) ON DELETE RESTRICT,
    updated_at timestamp with time zone NOT NULL DEFAULT now()
);

-- Each person's light / dark / system choice.
ALTER TABLE public.organization_users
    ADD COLUMN IF NOT EXISTS theme_mode text;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'organization_users_theme_mode_check'
    ) THEN
        ALTER TABLE public.organization_users
            ADD CONSTRAINT organization_users_theme_mode_check
            CHECK (theme_mode IS NULL OR theme_mode IN ('light', 'dark', 'system'));
    END IF;
END $$;

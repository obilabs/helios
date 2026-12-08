/**
 * Themes, kept on the server (migration 130).
 *
 * Two choices decide what a person sees:
 *   - the organisation's THEME, an accent colour an administrator picks: a
 *     built-in one from @obilabs/ui-foundation ('helios', 'aegis') or one of
 *     the organisation's own, stored in ui_themes;
 *   - each person's MODE: light, dark or 'system' (match the device).
 *
 * GET    /                 anyone signed in: own themes, organisation theme, own mode
 * POST   /                 admin: add a theme from a name and colour, or from a theme code
 * PATCH  /:id              admin: change a theme's name or colour
 * DELETE /:id              admin: remove a theme (not the one in use)
 * PUT    /organization     admin: choose the organisation's theme
 * PUT    /mode             anyone signed in: their own light / dark / system choice
 *
 * Every colour is checked with the shared package, the same rules every
 * ObiLabs product applies, including that text stays readable in both modes.
 */
import express, { type Request, type Response } from 'express';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import {
  MODE_PREFERENCES,
  PRODUCT_DEFAULTS,
  decodeThemeCode,
  getTheme as getBuiltIn,
  isModePreference,
  isThemeId,
  validateCustomTheme,
  type CustomTheme,
  type ModePreference,
} from '@obilabs/ui-foundation';
import { requireAuth, requireAdmin, isAdminRole } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { securityAudit } from '../services/security-audit.service.js';
import { logger } from '../utils/logger.js';

const router = express.Router();

const HELIOS = PRODUCT_DEFAULTS.helios;

const CreateBody = z.union([
  z.object({ code: z.string().max(400) }).strict(),
  z.object({ name: z.string().max(200), accent: z.string().max(20) }).strict(),
]);
const PatchBody = z
  .object({ name: z.string().max(200).optional(), accent: z.string().max(20).optional() })
  .strict();
const OrganizationBody = z.object({ theme: z.string().max(60) }).strict();
const ModeBody = z.object({ mode: z.enum(MODE_PREFERENCES) }).strict();

function fail(res: Response, status: number, error: string, problems?: string[]) {
  return res.status(status).json({ success: false, error, ...(problems ? { problems } : {}) });
}

function newThemeKey(): string {
  return `custom-${randomBytes(5).toString('hex')}`;
}

/** Postgres unique-violation: a live theme already has that name. */
function isDuplicateName(error: unknown): boolean {
  return (error as { code?: string })?.code === '23505';
}

async function listThemes(orgId: string): Promise<CustomTheme[]> {
  const r = await db.query(
    `SELECT theme_key AS id, name, accent
       FROM ui_themes
      WHERE organization_id = $1 AND deleted_at IS NULL
      ORDER BY lower(name)`,
    [orgId]
  );
  return r.rows;
}

async function findTheme(orgId: string, key: string): Promise<CustomTheme | null> {
  const r = await db.query(
    `SELECT theme_key AS id, name, accent
       FROM ui_themes
      WHERE organization_id = $1 AND theme_key = $2 AND deleted_at IS NULL`,
    [orgId, key]
  );
  return r.rows[0] ?? null;
}

/**
 * The theme the organisation uses: a built-in id or a live theme's key. The
 * Helios theme when none is set, or the one set has since been removed.
 */
async function organizationTheme(orgId: string, live: CustomTheme[]): Promise<string> {
  const r = await db.query(`SELECT theme_key FROM ui_theme_settings WHERE organization_id = $1`, [orgId]);
  const key: string | undefined = r.rows[0]?.theme_key;
  if (key && (isThemeId(key) || live.some((t) => t.id === key))) return key;
  return HELIOS.theme;
}

function audit(req: Request, action: string, name: string, before?: object, after?: object) {
  void securityAudit
    .log({
      organizationId: req.user?.organizationId as string,
      actorId: req.user?.userId,
      actorEmail: req.user?.email || 'unknown',
      actorIp: req.ip || undefined,
      actorUserAgent: req.get('User-Agent') || undefined,
      action,
      actionCategory: 'admin',
      targetType: 'theme',
      targetIdentifier: name,
      outcome: 'success',
      ...(before ? { changesBefore: before } : {}),
      ...(after ? { changesAfter: after } : {}),
    })
    .catch(() => {});
}

router.get('/', requireAuth, async (req: Request, res: Response) => {
  const orgId = req.user!.organizationId as string;
  try {
    const themes = await listThemes(orgId);
    const modeRow = await db.query(
      `SELECT theme_mode FROM organization_users WHERE id = $1 AND organization_id = $2`,
      [req.user!.userId, orgId]
    );
    const mode: ModePreference | null = isModePreference(modeRow.rows[0]?.theme_mode)
      ? modeRow.rows[0].theme_mode
      : null;
    res.json({
      success: true,
      data: {
        themes,
        organizationTheme: await organizationTheme(orgId, themes),
        mode,
        canManage: isAdminRole(req.user!.role),
      },
    });
  } catch (error) {
    logger.error('Failed to load themes', { error });
    fail(res, 500, 'Could not load the themes');
  }
});

router.post('/', requireAdmin, async (req: Request, res: Response) => {
  const orgId = req.user!.organizationId as string;
  const parsed = CreateBody.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'Send a name and a color, or a theme code');

  const key = newThemeKey();
  let theme: CustomTheme;
  if ('code' in parsed.data) {
    const decoded = decodeThemeCode(parsed.data.code, key);
    if ('problems' in decoded) return fail(res, 400, decoded.problems.join(' '), decoded.problems);
    if (typeof decoded.choice === 'string') {
      return fail(res, 400, 'That code is for a built-in theme, which Helios already has. Choose it from the list instead.');
    }
    theme = decoded.choice;
  } else {
    const checked = validateCustomTheme({ id: key, ...parsed.data });
    if ('problems' in checked) return fail(res, 400, checked.problems.join(' '), checked.problems);
    theme = checked.theme;
  }

  try {
    await db.query(
      `INSERT INTO ui_themes (organization_id, theme_key, name, accent, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, theme.id, theme.name, theme.accent, req.user!.userId]
    );
  } catch (error) {
    if (isDuplicateName(error)) return fail(res, 409, 'A theme with that name already exists.');
    logger.error('Failed to add theme', { error });
    return fail(res, 500, 'Could not add the theme');
  }

  audit(req, 'theme.create', theme.name, undefined, { id: theme.id, name: theme.name, accent: theme.accent });
  res.status(201).json({ success: true, data: { theme } });
});

router.patch('/:id', requireAdmin, async (req: Request, res: Response) => {
  const orgId = req.user!.organizationId as string;
  const existing = await findTheme(orgId, req.params.id);
  if (!existing) return fail(res, 404, 'Theme not found');

  const parsed = PatchBody.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'Send a name or a color');

  const checked = validateCustomTheme({
    id: existing.id,
    name: parsed.data.name ?? existing.name,
    accent: parsed.data.accent ?? existing.accent,
  });
  if ('problems' in checked) return fail(res, 400, checked.problems.join(' '), checked.problems);
  const theme = checked.theme;

  try {
    await db.query(
      `UPDATE ui_themes SET name = $3, accent = $4, updated_at = now()
        WHERE organization_id = $1 AND theme_key = $2 AND deleted_at IS NULL`,
      [orgId, theme.id, theme.name, theme.accent]
    );
  } catch (error) {
    if (isDuplicateName(error)) return fail(res, 409, 'A theme with that name already exists.');
    logger.error('Failed to update theme', { error });
    return fail(res, 500, 'Could not save the theme');
  }

  audit(
    req,
    'theme.update',
    theme.name,
    { name: existing.name, accent: existing.accent },
    { name: theme.name, accent: theme.accent }
  );
  res.json({ success: true, data: { theme } });
});

router.delete('/:id', requireAdmin, async (req: Request, res: Response) => {
  const orgId = req.user!.organizationId as string;
  const existing = await findTheme(orgId, req.params.id);
  if (!existing) return fail(res, 404, 'Theme not found');

  const inUse = await db.query(
    `SELECT 1 FROM ui_theme_settings WHERE organization_id = $1 AND theme_key = $2`,
    [orgId, existing.id]
  );
  if (inUse.rows.length) {
    return fail(res, 409, 'This is the theme your organization uses. Choose another one for the organization first.');
  }

  await db.query(
    `UPDATE ui_themes SET deleted_at = now()
      WHERE organization_id = $1 AND theme_key = $2 AND deleted_at IS NULL`,
    [orgId, existing.id]
  );
  audit(req, 'theme.delete', existing.name, { id: existing.id, name: existing.name, accent: existing.accent });
  res.json({ success: true, data: { deleted: true } });
});

router.put('/organization', requireAdmin, async (req: Request, res: Response) => {
  const orgId = req.user!.organizationId as string;
  const parsed = OrganizationBody.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'Send the theme to use');
  const key = parsed.data.theme;

  let name: string;
  if (isThemeId(key)) {
    name = getBuiltIn(key).name;
  } else {
    const custom = await findTheme(orgId, key);
    if (!custom) return fail(res, 404, 'Theme not found');
    name = custom.name;
  }

  const before = await organizationTheme(orgId, await listThemes(orgId));
  await db.query(
    `INSERT INTO ui_theme_settings (organization_id, theme_key, updated_by, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (organization_id) DO UPDATE SET theme_key = $2, updated_by = $3, updated_at = now()`,
    [orgId, key, req.user!.userId]
  );
  audit(req, 'theme.organization.set', name, { theme: before }, { theme: key });
  res.json({ success: true, data: { organizationTheme: key } });
});

// Self-service: only ever the caller's own row, from the session.
router.put('/mode', requireAuth, async (req: Request, res: Response) => {
  const parsed = ModeBody.safeParse(req.body);
  if (!parsed.success) return fail(res, 400, 'Choose light, dark or match my device');

  await db.query(`UPDATE organization_users SET theme_mode = $3 WHERE id = $1 AND organization_id = $2`, [
    req.user!.userId,
    req.user!.organizationId,
    parsed.data.mode,
  ]);
  res.json({ success: true, data: { mode: parsed.data.mode } });
});

export default router;

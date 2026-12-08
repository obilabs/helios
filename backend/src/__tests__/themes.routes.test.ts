/**
 * Themes routes (routes/themes.routes.ts): who may change what, the checks the
 * shared package applies to every colour, and the audit rows.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import express from 'express';
import { encodeThemeCode } from '@obilabs/ui-foundation';

interface State {
  signedIn: boolean;
  admin: boolean;
  rows: Array<{ id: string; name: string; accent: string }>;
  orgTheme: string | null;
  userMode: string | null;
  inserts: unknown[][];
  updates: unknown[][];
  settings: unknown[][];
  modes: unknown[][];
  audit: Array<Record<string, any>>;
  duplicate: boolean;
}
const fresh = (): State => ({
  signedIn: true, admin: true, rows: [], orgTheme: null, userMode: null,
  inserts: [], updates: [], settings: [], modes: [], audit: [], duplicate: false,
});
const state: State = fresh();

jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query: async (sql: string, params: unknown[]) => {
      if (/^\s*INSERT INTO ui_themes/.test(sql)) {
        if (state.duplicate) throw Object.assign(new Error('dup'), { code: '23505' });
        state.inserts.push(params);
        return { rows: [] };
      }
      if (/^\s*INSERT INTO ui_theme_settings/.test(sql)) {
        state.settings.push(params);
        return { rows: [] };
      }
      if (/^\s*UPDATE organization_users SET theme_mode/.test(sql)) {
        state.modes.push(params);
        return { rows: [] };
      }
      if (/^\s*UPDATE ui_themes/.test(sql)) {
        state.updates.push(params);
        return { rows: [] };
      }
      if (/FROM ui_theme_settings/.test(sql)) {
        const key = params[1];
        const row = state.orgTheme ? [{ theme_key: state.orgTheme }] : [];
        return { rows: key === undefined ? row : row.filter((r) => r.theme_key === key) };
      }
      if (/SELECT theme_mode FROM organization_users/.test(sql)) return { rows: [{ theme_mode: state.userMode }] };
      if (/FROM ui_themes/.test(sql)) {
        const key = params[1];
        return { rows: key ? state.rows.filter((r) => r.id === key) : state.rows };
      }
      return { rows: [] };
    },
  },
}));

const signIn = (req: any, res: any, next: any) => {
  if (!state.signedIn) return res.status(401).json({ success: false, error: 'Authentication required' });
  req.user = {
    userId: 'user-1',
    email: 'admin@example.com',
    organizationId: 'org-1',
    role: state.admin ? 'admin' : 'user',
  };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({
  requireAuth: signIn,
  authenticateToken: signIn,
  requireAdmin: (req: any, res: any, next: any) =>
    signIn(req, res, () => (state.admin ? next() : res.status(403).json({ success: false, error: 'Forbidden' }))),
  isAdminRole: (role: string) => role === 'admin',
}));

jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: {
    log: async (entry: Record<string, any>) => {
      state.audit.push(entry);
      return 'audit-id';
    },
  },
}));

const { default: themesRoutes } = await import('../routes/themes.routes.js');
const app = express();
app.use(express.json());
app.use('/themes', themesRoutes);

const ocean = { name: 'Ocean', accent: '#2563eb' };

beforeEach(() => {
  Object.assign(state, fresh());
});

describe('GET /themes', () => {
  it('refuses a visitor who is not signed in', async () => {
    state.signedIn = false;
    expect((await request(app).get('/themes')).status).toBe(401);
  });

  it('gives anyone signed in the themes, the organization theme and their own mode', async () => {
    state.admin = false;
    state.rows = [{ id: 'custom-a1', ...ocean }];
    state.orgTheme = 'custom-a1';
    state.userMode = 'system';
    const res = await request(app).get('/themes');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ themes: state.rows, organizationTheme: 'custom-a1', mode: 'system', canManage: false });
  });

  it('falls back to the Helios theme and no mode when nothing is set, or the chosen theme is gone', async () => {
    expect((await request(app).get('/themes')).body.data).toMatchObject({ organizationTheme: 'helios', mode: null });
    state.orgTheme = 'custom-removed';
    expect((await request(app).get('/themes')).body.data).toMatchObject({ organizationTheme: 'helios' });
  });
});

describe('POST /themes', () => {
  it('refuses someone who is not an administrator', async () => {
    state.admin = false;
    expect((await request(app).post('/themes').send(ocean)).status).toBe(403);
    expect(state.inserts).toHaveLength(0);
  });

  it('adds a readable theme and records it in the audit log', async () => {
    const res = await request(app).post('/themes').send(ocean);
    expect(res.status).toBe(201);
    const { theme } = res.body.data;
    expect(theme).toMatchObject(ocean);
    expect(theme.id).toMatch(/^custom-[0-9a-f]{10}$/);
    expect(state.inserts[0]).toEqual(['org-1', theme.id, 'Ocean', '#2563eb', 'user-1']);
    expect(state.audit[0]).toMatchObject({ action: 'theme.create', targetIdentifier: 'Ocean', organizationId: 'org-1' });
  });

  it('refuses a colour that is hard to read, and says why', async () => {
    const res = await request(app).post('/themes').send({ ...ocean, accent: '#fde047' });
    expect(res.status).toBe(400);
    expect(res.body.problems.join(' ')).toMatch(/button text/);
    expect(state.inserts).toHaveLength(0);
  });

  it('refuses extra fields', async () => {
    expect((await request(app).post('/themes').send({ ...ocean, organization_id: 'other' })).status).toBe(400);
    expect((await request(app).post('/themes').send({ ...ocean, mode: 'dark' })).status).toBe(400);
  });

  it('adds a theme from a code copied out of another product', async () => {
    const code = encodeThemeCode({ id: 'custom-elsewhere', ...ocean });
    const res = await request(app).post('/themes').send({ code });
    expect(res.status).toBe(201);
    expect(state.inserts[0].slice(2, 4)).toEqual(['Ocean', '#2563eb']);
  });

  it('points a built-in theme code at the list instead of copying it', async () => {
    const res = await request(app).post('/themes').send({ code: encodeThemeCode('aegis') });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/built-in/);
  });

  it('reports a name that is already taken', async () => {
    state.duplicate = true;
    expect((await request(app).post('/themes').send(ocean)).status).toBe(409);
  });
});

describe('PATCH and DELETE /themes/:id', () => {
  beforeEach(() => {
    state.rows = [{ id: 'custom-a1', ...ocean }];
  });

  it('refuses someone who is not an administrator', async () => {
    state.admin = false;
    expect((await request(app).patch('/themes/custom-a1').send({ name: 'Sea' })).status).toBe(403);
    expect((await request(app).delete('/themes/custom-a1')).status).toBe(403);
    expect(state.updates).toHaveLength(0);
  });

  it('changes a theme and checks the result again', async () => {
    const ok = await request(app).patch('/themes/custom-a1').send({ name: 'Sea' });
    expect(ok.status).toBe(200);
    expect(state.updates[0]).toEqual(['org-1', 'custom-a1', 'Sea', '#2563eb']);
    expect(state.audit[0]).toMatchObject({ action: 'theme.update', changesBefore: { name: 'Ocean', accent: '#2563eb' } });

    // Fine on a light page, too dark for links in dark mode: refused.
    expect((await request(app).patch('/themes/custom-a1').send({ accent: '#1e1b4b' })).status).toBe(400);
  });

  it('removes a theme and records it', async () => {
    const res = await request(app).delete('/themes/custom-a1');
    expect(res.status).toBe(200);
    expect(state.updates[0]).toEqual(['org-1', 'custom-a1']);
    expect(state.audit[0]).toMatchObject({ action: 'theme.delete', targetIdentifier: 'Ocean' });
  });

  it("will not remove the organization's theme", async () => {
    state.orgTheme = 'custom-a1';
    expect((await request(app).delete('/themes/custom-a1')).status).toBe(409);
    expect(state.updates).toHaveLength(0);
  });

  it('answers 404 for a theme that does not exist', async () => {
    expect((await request(app).patch('/themes/custom-zz').send({ name: 'x' })).status).toBe(404);
    expect((await request(app).delete('/themes/custom-zz')).status).toBe(404);
  });
});

describe('PUT /themes/organization', () => {
  it('refuses someone who is not an administrator', async () => {
    state.admin = false;
    expect((await request(app).put('/themes/organization').send({ theme: 'aegis' })).status).toBe(403);
    expect(state.settings).toHaveLength(0);
  });

  it('sets a built-in or an own theme, and records old and new', async () => {
    state.rows = [{ id: 'custom-a1', ...ocean }];
    expect((await request(app).put('/themes/organization').send({ theme: 'aegis' })).status).toBe(200);
    expect(state.settings[0]).toEqual(['org-1', 'aegis', 'user-1']);
    expect(state.audit[0]).toMatchObject({
      action: 'theme.organization.set',
      targetIdentifier: 'Aegis',
      changesBefore: { theme: 'helios' },
      changesAfter: { theme: 'aegis' },
    });
    expect((await request(app).put('/themes/organization').send({ theme: 'custom-a1' })).status).toBe(200);
    expect(state.audit[1]).toMatchObject({ targetIdentifier: 'Ocean' });
  });

  it('refuses a theme that does not exist, including the retired Helios names', async () => {
    expect((await request(app).put('/themes/organization').send({ theme: 'custom-zz' })).status).toBe(404);
    expect((await request(app).put('/themes/organization').send({ theme: 'helios-dark' })).status).toBe(404);
    expect(state.settings).toHaveLength(0);
  });
});

describe('PUT /themes/mode', () => {
  it('saves the signed-in person’s own choice, for anyone signed in', async () => {
    state.admin = false;
    for (const mode of ['light', 'dark', 'system']) {
      expect((await request(app).put('/themes/mode').send({ mode })).status).toBe(200);
    }
    expect(state.modes).toEqual([
      ['user-1', 'org-1', 'light'],
      ['user-1', 'org-1', 'dark'],
      ['user-1', 'org-1', 'system'],
    ]);
  });

  it('refuses anything else, and visitors who are not signed in', async () => {
    expect((await request(app).put('/themes/mode').send({ mode: 'sepia' })).status).toBe(400);
    expect((await request(app).put('/themes/mode').send({ mode: 'dark', userId: 'someone-else' })).status).toBe(400);
    state.signedIn = false;
    expect((await request(app).put('/themes/mode').send({ mode: 'dark' })).status).toBe(401);
    expect(state.modes).toHaveLength(0);
  });
});

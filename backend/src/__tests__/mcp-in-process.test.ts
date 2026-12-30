/**
 * MCP tools and resources answer as the caller, in this process.
 *
 * They used to call Helios's own API over HTTP with the caller's bearer token.
 * With the session cookie as the one sign-in there is no bearer token, so they
 * now run the API's own handlers in-process with the caller's session: the
 * same authentication and guards, no internal credential.
 *
 *   - a member reading each MCP resource gets exactly what the same member
 *     gets from the API route behind it (a refusal stays a refusal);
 *   - an administrator gets the administrator's answer;
 *   - tools work with a cookie session and run as that person.
 */
import { jest, describe, it, expect } from '@jest/globals';
import express, { Express, Request, Response } from 'express';
import request from 'supertest';

const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>(async (_text, params) => {
  // The per-request account check (lib/session-gate.ts): everyone is active;
  // an administrator holds the admin role (the session's role, by id).
  const id = String(params?.[0] ?? '');
  const role = id.replace(/-id$/, '');
  return { rows: [{
    account_status: 'active', person_deleted_at: null, must_change_password: false, is_contact: false,
    permissions: (role === 'admin') ? ['admin:full'] : ['ai:write'], is_owner: false,
  }] };
});
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

// A session is a cookie naming the role: `session=user`, `session=admin`.
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const role = /session=(\w+)/.exec(headers.get('cookie') ?? '')?.[1];
        if (!role) return null;
        return {
          user: { id: `${role}-id`, email: `${role}@corp.test`, role, organizationId: 'org-1' },
          session: { token: `${role}-token` },
        };
      },
    },
  },
}));

// The tools are built from the API description; three documented routes are enough.
jest.unstable_mockModule('../config/swagger.js', () => ({
  swaggerSpec: {
    openapi: '3.0.0',
    info: { title: 't', version: '1' },
    paths: {
      '/organization/departments': {
        get: { operationId: 'list_departments', summary: 'List departments', tags: ['Departments'], responses: {} },
      },
      '/api/v1/organization/groups': {
        get: { operationId: 'list_groups', summary: 'List groups', tags: ['Groups'], responses: {} },
      },
      '/api/v1/organization/locations/{id}': {
        put: {
          operationId: 'update_location', summary: 'Update a location', tags: ['Locations'], responses: {},
          parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' } }],
          requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } } },
        },
      },
    },
  },
}));

const { authenticateToken, optionalAuth } = await import('../middleware/auth.js');
const { requirePermission } = await import('../middleware/require-permission.js');
const requireAdmin = requirePermission('admin:full');
const { default: mcpRouter } = await import('../routes/mcp.routes.js');
const { clearRequestAccessCacheForTests } = await import('../lib/session-gate.js');

/** Stand-ins for the API routes behind the resources, with the real guards. */
function buildApp(): Express {
  const app = express();
  app.use(express.json());
  const whoAmI = (label: string) => (req: Request, res: Response) =>
    res.json({ success: true, data: { from: label, caller: req.user?.userId ?? null, role: req.user?.role ?? null } });
  app.get('/api/v1/organization/current', optionalAuth, whoAmI('organization'));
  app.get('/api/v1/organization/users', requireAdmin, whoAmI('users'));
  app.get('/api/v1/organization/groups', requireAdmin, whoAmI('groups'));
  app.get('/api/v1/organization/departments', authenticateToken, whoAmI('departments'));
  app.put('/api/v1/organization/locations/:id', requireAdmin, (req: Request, res: Response) => res.json({ success: true, data: { id: req.params.id, body: req.body } }));
  app.use('/api/v1/mcp', mcpRouter);
  return app;
}

const RESOURCES: Array<[string, string]> = [
  ['helios://organization', '/api/v1/organization/current'],
  ['helios://users', '/api/v1/organization/users?limit=500'],
  ['helios://groups', '/api/v1/organization/groups'],
  ['helios://departments', '/api/v1/organization/departments'],
];

const resourceUrl = (uri: string) => `/api/v1/mcp/resources/${encodeURIComponent(uri)}`;

describe('MCP resources answer what the API answers the same person', () => {
  for (const role of ['user', 'admin']) {
    it.each(RESOURCES)(`${role}: %s matches GET %s`, async (uri, apiPath) => {
      clearRequestAccessCacheForTests();
      const app = buildApp();
      const cookie = `session=${role}`;
      const direct = await request(app).get(apiPath).set('Cookie', cookie);
      const viaMcp = await request(app).get(resourceUrl(uri)).set('Cookie', cookie);

      if (direct.status >= 400) {
        expect(viaMcp.status).toBe(direct.status);
        expect(viaMcp.body).toEqual(direct.body);
      } else {
        expect(viaMcp.status).toBe(200);
        expect(viaMcp.body.data).toEqual(direct.body);
      }
    });
  }

  it('a member is refused the people list and the groups, as by the API', async () => {
    const app = buildApp();
    for (const uri of ['helios://users', 'helios://groups']) {
      const res = await request(app).get(resourceUrl(uri)).set('Cookie', 'session=user');
      expect(res.status).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('"from"');
    }
  });

  it.each(['%', 'helios%3A%2F%2Fusers', '%E0%A4%A'])('%s names no resource: 404', async (uri) => {
    clearRequestAccessCacheForTests();
    const res = await request(buildApp()).get(resourceUrl(uri)).set('Cookie', 'session=admin');
    expect([res.status, res.body.error?.code]).toEqual([404, 'not_found']);
  });

  it('no session: 401, and nothing is read', async () => {
    const res = await request(buildApp()).get(resourceUrl('helios://departments'));
    expect(res.status).toBe(401);
  });
});

describe('MCP tools work with a cookie session', () => {
  it('runs the tool as the signed-in administrator', async () => {
    const app = buildApp();
    const list = await request(app).get('/api/v1/mcp/tools').set('Cookie', 'session=admin');
    expect(list.status).toBe(200);
    const names: string[] = JSON.stringify(list.body).match(/"name":"([^"]+)"/g)?.map((m) => m.slice(8, -1)) ?? [];
    const departments = names.find((n) => /department/i.test(n));
    expect(departments).toBeDefined();

    const res = await request(app).post(`/api/v1/mcp/tools/${departments}`).set('Cookie', 'session=admin').send({});
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ success: true, data: { from: 'departments', caller: 'admin-id', role: 'admin' } });
  });

  it('a documented path given in full is served at that path', async () => {
    const app = buildApp();
    const list = await request(app).get('/api/v1/mcp/tools').set('Cookie', 'session=admin');
    const names: string[] = JSON.stringify(list.body).match(/"name":"([^"]+)"/g)?.map((m) => m.slice(8, -1)) ?? [];
    const groups = names.find((n) => /group/i.test(n));
    const res = await request(app).post(`/api/v1/mcp/tools/${groups}`).set('Cookie', 'session=admin').send({});
    expect(res.status).toBe(200);
    expect(res.body.data.data).toMatchObject({ from: 'groups', caller: 'admin-id' });
  });

  it('an argument the tool does not have is refused by name, and the route is not called', async () => {
    const app = buildApp();
    const list = await request(app).get('/api/v1/mcp/tools').set('Cookie', 'session=admin');
    const names: string[] = JSON.stringify(list.body).match(/"name":"([^"]+)"/g)?.map((m) => m.slice(8, -1)) ?? [];
    const groups = names.find((n) => /group/i.test(n));
    const res = await request(app).post(`/api/v1/mcp/tools/${groups}`).set('Cookie', 'session=admin').send({ isActive: false });
    expect([res.status, res.body.error]).toEqual([400, { code: 'tool_failed', message: `${groups} does not take isActive. It takes no arguments.` }]);
  });

  it('a tool that takes a body passes on everything it was given, for the route to judge', async () => {
    const app = buildApp();
    const list = await request(app).get('/api/v1/mcp/tools').set('Cookie', 'session=admin');
    const names: string[] = JSON.stringify(list.body).match(/"name":"([^"]+)"/g)?.map((m) => m.slice(8, -1)) ?? [];
    const locations = names.find((n) => /location/i.test(n));
    const res = await request(app).post(`/api/v1/mcp/tools/${locations}`).set('Cookie', 'session=admin').send({ id: 'l-1', name: 'Head office', notes: 'x' });
    expect([res.status, res.body.data?.data]).toEqual([200, { id: 'l-1', body: { name: 'Head office', notes: 'x' } }]);
  });

  it('a member may not run tools', async () => {
    const res = await request(buildApp()).post('/api/v1/mcp/tools/anything').set('Cookie', 'session=user').send({});
    expect(res.status).toBe(403);
  });
});

describe('which paths may be called in process', () => {
  it('refuses MCP itself, whatever the case of the path', async () => {
    const { mayCallInProcess } = await import('../lib/in-process-request.js');
    expect(mayCallInProcess('/api/v1/mcp/tools')).toBe(false);
    expect(mayCallInProcess('/api/v1/MCP/tools')).toBe(false);
    expect(mayCallInProcess('/API/V1/Mcp')).toBe(false);
    expect(mayCallInProcess('/api/v1/organization/current')).toBe(true);
    expect(mayCallInProcess('/api/v1/google/admin/directory/v1/users/x')).toBe(true);
    expect(mayCallInProcess('/api/auth/sign-in/email')).toBe(false);
  });
});

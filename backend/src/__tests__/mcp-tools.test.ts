/**
 * Every assistant tool has a name of its own, and calling it runs exactly the
 * operation the list describes.
 *
 * The tools are the real ones, made from the API document of this source, and
 * are listed and called through the real MCP routes. Behind them every address
 * answers with what was asked of it, so a test sees which method and address a
 * tool reached. What is expected is worked out here from the document alone.
 * That each address is a real route is checked in every-route-answers.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import type { Server } from 'node:http';
import request from 'supertest';

jest.unstable_mockModule('../middleware/require-permission.js', () => ({
  requirePermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const { swaggerSpec } = await import('../config/swagger.js');
const { pathToToolName, singular, toolNameProblems, TOOL_NAME_LIMIT } = await import('../mcp/openapi-converter.js');
const { default: mcpRoutes } = await import('../routes/mcp.routes.js');

interface Schema { type?: string; format?: string; enum?: unknown[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema }
interface Operation {
  operationId?: string; summary?: string; tags?: string[];
  parameters?: Array<{ name: string; in: string; required?: boolean; schema?: Schema }>;
  requestBody?: { content?: Record<string, { schema?: Schema }> };
}
type Paths = Record<string, Record<string, Operation>>;
const paths = swaggerSpec!.paths as unknown as Paths;

/** The operations that should be tools, in the order of the document. */
const offered = Object.entries(paths).flatMap(([path, item]) => ['get', 'post', 'put', 'patch', 'delete']
  .filter((method) => item[method])
  .map((method) => ({ method, path, address: path.startsWith('/api/') ? path : `/api/v1${path}`, operation: item[method] })))
  .filter(({ address, operation }) => !/^\/api\/v1\/(mcp|auth)(\/|$)/.test(address)
    && address !== '/api/v1/setup/organization' && address !== '/api/v1/health'
    && !operation.tags?.some((tag) => ['Setup', 'Tracking', 'Asset Proxy', 'Authentication', 'MCP'].includes(tag)));

const reached: Array<{ method: string; url: string; body: unknown }> = [];
let server: Server;
let listed: Array<{ name: string; description: string }>;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/mcp', mcpRoutes);
  app.use((req, res) => {
    reached.push({ method: req.method, url: req.originalUrl, body: req.body });
    res.json({ data: 'reached' });
  });
  server = app.listen(0, '127.0.0.1');
  listed = (await request(server).get('/api/v1/mcp/tools')).body.data;
});
afterAll(() => new Promise((done) => server.close(done)));
beforeEach(() => { reached.length = 0; });

const call = (name: string, input: object) => request(server).post(`/api/v1/mcp/tools/${name}`).send(input);

/** A value that has to be encoded in an address, different for each parameter. */
const awkward = (name: string): string => `${name}/../a b?c=d&e#f%2F+é{id}`;
const sample = ({ type, enum: allowed }: Schema = {}): unknown =>
  allowed?.[0] ?? { integer: 1, number: 1, boolean: true, array: [], object: {} }[type ?? ''] ?? 'x&y=z';

describe('the names', () => {
  it('there is one tool for each operation, and one name for each tool', () => {
    expect(offered.length).toBeGreaterThan(300);
    expect(listed).toHaveLength(offered.length);
    expect(new Set(listed.map((tool) => tool.name)).size).toBe(offered.length);
    expect(toolNameProblems(swaggerSpec as never)).toEqual([]);
  });

  it('an MCP client takes them, with its own prefix in front', () => {
    expect(listed.filter(({ name }) => !/^helios_[a-z0-9_]+$/.test(name) || `mcp__helios__${name}`.length > 64)).toEqual([]);
  });

  it.each([
    ['get', '/organization/groups', 'helios_list_groups'],
    ['get', '/api/v1/me/groups', 'helios_list_my_groups'],
    ['get', '/microsoft/groups/{id}', 'helios_get_microsoft_group'],
    ['delete', '/api/v1/signatures/templates/{template_id}', 'helios_delete_signature_template'],
    ['delete', '/api/v1/bulk/templates/{id}', 'helios_delete_bulk_template'],
    ['get', '/organization/groups/details', 'helios_get_groups_details'],
    ['get', '/organization/security/2fa-status/{email}', 'helios_get_security_2fa_status_by_email'],
    ['post', '/api/v1/lifecycle/requests/{id}/approve', 'helios_approve_lifecycle_request'],
    ['post', '/ai/test-connection', 'helios_test_ai_connection'],
    ['get', '/api/v1/signatures/v2/assignments', 'helios_list_signature_assignments'],
  ])('%s %s is %s', (method, path, name) => {
    expect(pathToToolName(method, path)).toBe(name);
  });

  it('an operationId is the name where the operation gives one', () => {
    expect(pathToToolName('post', '/user/change-password', 'change_my_password')).toBe('helios_change_my_password');
  });

  it.each([['categories', 'category'], ['licenses', 'license'], ['people', 'person'], ['status', 'status'], ['access', 'access'], ['email_settings', 'email_settings']])(
    'one of the %s is a %s', (many, one) => { expect(singular(many)).toBe(one); });

  it('the category filter finds a thing by its plural', async () => {
    const { body } = await request(server).get('/api/v1/mcp/tools?category=signatures');
    const names = body.data.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['helios_list_signature_templates', 'helios_delete_signature_template']));
    expect(names).not.toContain('helios_delete_bulk_template');
  });
});

describe('names that would not do are reported', () => {
  const problems = (document: Paths) => toolNameProblems({ openapi: '3.0.0', info: { title: 't', version: '1' }, paths: document } as never);
  it('two operations with one name', () => {
    expect(problems({ '/things': { get: { operationId: 'list_things' } }, '/others': { get: { operationId: 'list_things' } } }))
      .toEqual([expect.stringMatching(/GET \/things .* and GET \/others .* need names that tell them apart/)]);
  });
  it('names that differ only by a number', () => {
    expect(problems({ '/things': { get: {} }, '/others': { get: { operationId: 'list_things_2' } } })).toHaveLength(1);
  });
  it('a name that is too long, and one that is not snake_case', () => {
    expect(problems({ '/a': { get: { operationId: 'x'.repeat(TOOL_NAME_LIMIT) } }, '/b': { get: { operationId: 'listThings' } } })).toHaveLength(2);
  });
});

describe('a call runs the operation the list describes', () => {
  const every = offered.map((entry, i) => [`${entry.method.toUpperCase()} ${entry.path}`, i] as const);

  it.each(every)('%s', async (_title, i) => {
    const { method, address, operation } = offered[i];
    const { name, description } = listed[i];
    expect(description).toBe((operation.summary ?? '').split('\n')[0]);

    const inPath = [...address.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    const query = (operation.parameters ?? []).filter((p) => p.in === 'query');
    const schema = ['post', 'put', 'patch'].includes(method) ? operation.requestBody?.content?.['application/json']?.schema : undefined;
    const bodyInput = Object.fromEntries(Object.entries(schema?.properties ?? {}).map(([field, about]) => [field, sample(about)]));
    const queryInput = Object.fromEntries(query.map((p) => [p.name, sample(p.schema)]));
    const input: Record<string, unknown> = { ...bodyInput, ...queryInput, ...Object.fromEntries(inPath.map((p) => [p, awkward(p)])) };

    const res = await call(name, input);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(reached).toHaveLength(1);
    const [path, search = ''] = reached[0].url.split('?');
    expect(`${reached[0].method} ${path}`)
      .toBe(`${method.toUpperCase()} ${address.replace(/\{([^}]+)\}/g, (_all, p) => encodeURIComponent(awkward(p)))}`);
    expect(Object.fromEntries(new URLSearchParams(search)))
      .toEqual(Object.fromEntries(Object.entries(queryInput).map(([field, value]) => [field, String(value)])));
    if (Object.keys(bodyInput).length > 0) expect(reached[0].body).toEqual(bodyInput);

    // Without one of the required inputs nothing is called, and the answer names it.
    const required = [...inPath, ...query.filter((p) => p.required).map((p) => p.name), ...(schema?.properties ? schema.required ?? [] : [])];
    reached.length = 0;
    for (const field of required) {
      const { [field]: _left, ...rest } = input;
      const refused = await call(name, rest);
      expect([refused.status, refused.body.error.code]).toEqual([400, 'tool_failed']);
      expect(refused.body.error.message).toContain(field);
    }
    expect(reached).toEqual([]);
  });
});

describe('a call that would run something else is refused', () => {
  it.each([
    ['helios_get_group', { id: 'details' }, 'the address of another operation'],
    ['helios_get_group', { id: 'DETAILS' }, 'the address of another operation'],
    ['helios_update_feature_flag', { key: 'bulk' }, 'the address of another operation'],
    ['helios_get_group', { id: '' }, 'Missing required path parameter: id'],
    ['helios_get_group', { id: '..' }, 'id cannot be ..'],
  ])('%s with %j', async (name, input, why) => {
    const res = await call(name, input);
    expect([res.status, res.body.error.code]).toEqual([400, 'tool_failed']);
    expect(res.body.error.message).toContain(why);
    expect(reached).toEqual([]);
  });

  it('a name two operations share: neither is run', async () => {
    const [first, second] = [paths['/organization/departments'].get, paths['/organization/job-titles'].get];
    const before = [first.operationId, second.operationId];
    [first.operationId, second.operationId] = ['shared_name', 'shared_name'];
    try {
      const res = await call('helios_shared_name', {});
      expect([res.status, res.body.error.code]).toEqual([500, 'ambiguous_tool']);
      expect(reached).toEqual([]);
    } finally {
      [first.operationId, second.operationId] = before;
    }
  });

  it('a name no operation has: 404', async () => {
    const res = await call('helios_list_nothing', {});
    expect([res.status, res.body.error.code]).toEqual([404, 'not_found']);
  });
});

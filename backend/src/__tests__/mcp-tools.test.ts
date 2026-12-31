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
    && !operation.tags?.some((tag) => ['Setup', 'Tracking', 'Asset Proxy', 'Authentication', 'MCP', 'Deleted people'].includes(tag)));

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

/**
 * The tools that delete something, and every other tool that changes something
 * and has its name from an operationId: a name that is written down can be
 * written at the wrong operation. The rest are named after their address.
 */
const WRITTEN_DOWN = `
  delete_group                           DELETE /organization/groups/{id}
  test_ai_tool_calling                   POST /ai/test-tools
  chat_with_ai                           POST /ai/chat
  revoke_api_key                         DELETE /organization/api-keys/{id}
  log_console_command                    POST /organization/audit-logs/console
  upload_bulk_operation_file             POST /api/v1/bulk/upload
  preview_bulk_operation                 POST /api/v1/bulk/preview
  execute_bulk_operation                 POST /api/v1/bulk/execute
  export_bulk_data                       POST /api/v1/bulk/export
  delete_bulk_template                   DELETE /api/v1/bulk/templates/{id}
  update_users_with_google_sync          POST /api/v1/bulk/sync/users
  delete_cost_center                     DELETE /organization/cost-centers/{id}
  delete_custom_field_definition         DELETE /api/v1/organization/custom-fields/definitions/{field_key}
  update_user_custom_fields              PUT /api/v1/organization/custom-fields/user/{user_id}
  add_default_custom_fields              POST /api/v1/organization/custom-fields/initialize-defaults
  import_master_data_from_users          POST /api/v1/organization/data-quality/auto-import
  delete_department                      DELETE /organization/departments/{id}
  trash_email_security_search_copies     POST /api/v1/email-security/searches/{id}/trash
  restore_email_security_search_copies   POST /api/v1/email-security/searches/{id}/restore
  retry_queued_email                     POST /settings/email/queue/{id}/retry
  cancel_waiting_email                   POST /settings/email/queue/{id}/cancel
  cancel_all_waiting_emails              POST /settings/email/queue/cancel-waiting
  revoke_external_sharing                POST /api/v1/external-sharing/revoke
  bulk_revoke_external_sharing           POST /api/v1/external-sharing/bulk-revoke
  reset_feature_flag                     DELETE /organization/feature-flags/{key}
  set_up_google_workspace                POST /api/v1/google-workspace/setup
  delete_job_title                       DELETE /organization/job-titles/{id}
  reset_labels                           POST /api/v1/organization/labels/reset
  delete_lifecycle_onboarding_template   DELETE /api/v1/lifecycle/onboarding-templates/{id}
  delete_lifecycle_offboarding_template  DELETE /api/v1/lifecycle/offboarding-templates/{id}
  onboard_person                         POST /api/v1/lifecycle/onboard
  offboard_person                        POST /api/v1/lifecycle/offboard
  cancel_lifecycle_scheduled_action      DELETE /api/v1/lifecycle/scheduled-actions/{id}
  cancel_lifecycle_request               DELETE /api/v1/lifecycle/requests/{id}
  delete_location                        DELETE /organization/locations/{id}
  delete_media_file                      DELETE /api/v1/media-files/{id}
  set_up_media_storage                   POST /api/v1/media-files/setup
  disconnect_microsoft                   DELETE /microsoft/disconnect
  assign_microsoft_user_licenses         POST /microsoft/users/{id}/licenses
  remove_microsoft_user_license          DELETE /microsoft/users/{id}/licenses/{sku_id}
  set_up_organization                    POST /organization/setup
  change_person_email                    PUT /organization/users/{person_id}/email
  transfer_user_data                     POST /organization/users/{person_id}/transfer
  reassign_direct_reports                POST /organization/users/{person_id}/reassign-reports
  update_user_email_settings             POST /organization/users/{person_id}/email-settings
  delete_relay_rule                      DELETE /organization/relay/rules/{id}
  acknowledge_security_event             PATCH /api/v1/organization/security-events/{id}/acknowledge
  revoke_oauth_app_for_all_users         DELETE /organization/security/oauth-apps/{client_id}
  sync_security_oauth_apps               POST /organization/security/oauth-apps/sync
  revoke_user_oauth_token                DELETE /organization/security/users/{email}/oauth-tokens/{client_id}
  delete_signature_assignment            DELETE /api/v1/signatures/v2/assignments/{id}
  delete_signature_campaign              DELETE /api/v1/signatures/campaigns/{campaign_id}
  delete_signature_campaign_assignment   DELETE /api/v1/signatures/campaigns/{campaign_id}/assignments/{assignment_id}
  deploy_user_signature                  POST /api/v1/signatures/sync/users/{user_id}
  deploy_pending_signatures              POST /api/v1/signatures/sync/deploy
  deploy_all_signatures                  POST /api/v1/signatures/sync/deploy/all
  delete_signature_template              DELETE /api/v1/signatures/templates/{template_id}
  create_legacy_signature_assignment     POST /api/v1/signatures/assignments
  delete_legacy_signature_assignment     DELETE /api/v1/signatures/assignments/{assignment_id}
  change_my_password                     POST /api/v1/user/change-password
  add_workspace_member                   POST /api/v1/organization/workspaces/{id}/members
`;

describe('what the tools that delete or change something run', () => {
  it('is what is written down here: a new or renamed one is added by hand', () => {
    const expected = WRITTEN_DOWN.trim().split('\n').map((line) => line.trim().split(/\s+/).join(' '));
    const actual = offered.map((entry, i) => ({ ...entry, name: listed[i].name.replace('helios_', '') }))
      .filter(({ method, operation }) => method === 'delete' || (method !== 'get' && operation.operationId))
      .map(({ name, method, path }) => `${name} ${method.toUpperCase()} ${path}`);
    expect(actual.sort()).toEqual(expected.sort());
  });
});

describe('the examples in the API reference', () => {
  it('are calls that run', async () => {
    const { description = '', parameters, requestBody } = (paths['/api/v1/mcp/tools/{name}'] as any).post;
    const written = [...description.matchAll(/POST \/api\/v1\/mcp\/tools\/(\w+)\s*(\{[\s\S]*?\n\})/g)].map(([, name, input]) => [name, JSON.parse(input)]);
    expect(written).toHaveLength(1);
    const filledIn = [parameters.find((p: any) => p.name === 'name').example, requestBody.content['application/json'].example];
    for (const [name, input] of [...written, filledIn]) {
      reached.length = 0;
      const res = await call(name, input);
      expect([name, res.status, reached.length]).toEqual([name, 200, 1]);
    }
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
    ['helios_get_group', { id: [] }, 'id must be text or a number'],
    ['helios_get_group', { id: [''] }, 'id must be text or a number'],
    ['helios_get_group', { id: ['a'] }, 'id must be text or a number'],
    ['helios_get_group', { id: {} }, 'id must be text or a number'],
    ['helios_get_group', { id: true }, 'id must be text or a number'],
    ['helios_get_signature_campaign_stats', { campaign_id: [] }, 'campaign_id must be text or a number'],
  ])('%s with %j', async (name, input, why) => {
    const res = await call(name, input);
    expect([res.status, res.body.error.code]).toEqual([400, 'tool_failed']);
    expect(res.body.error.message).toContain(why);
    expect(reached).toEqual([]);
  });

  it('__proto__ is not an input of any tool', async () => {
    const send = (name: string, json: string) => request(server).post(`/api/v1/mcp/tools/${name}`).set('content-type', 'application/json').send(json);
    for (const [name, json] of [
      ['helios_offboard_person', '{"person_id":"p1","__proto__":{"scheduled_for":"z"}}'],
      ['helios_get_group', '{"id":"g1","__proto__":{"limit":1}}'],
    ]) {
      const res = await send(name, json);
      expect([name, res.status, res.body.error?.code]).toEqual([name, 400, 'tool_failed']);
      expect(res.body.error.message).toContain('does not take __proto__');
    }
    expect(reached).toEqual([]);
  });

  it('a number is an id too', async () => {
    expect((await call('helios_get_group', { id: 7 })).status).toBe(200);
    expect(reached[0].url).toBe('/api/v1/organization/groups/7');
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

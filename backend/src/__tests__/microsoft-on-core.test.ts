/**
 * The Microsoft side answers core's reply shapes (7c-4b): the Microsoft 365
 * routes, the licence overview (Google and Microsoft) and workspaces.
 * `{ data }`, `{ data, next_cursor }` and `{ error: { code, message, details? } }`,
 * with the statuses they had.
 *
 * The database, the session check, the target rule and the services are
 * mocked; the routers, `requirePermission` and the reply helpers are real.
 * The status table pins every status the old bodies had, so it passes before
 * and after the move; the body assertions are the move.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

const query = fn();
const ms: Record<string, any> = {};
for (const m of ['testConnection', 'storeCredentials', 'removeCredentials', 'initialize', 'createGroup', 'updateGroup', 'deleteGroup',
  'addGroupMember', 'removeGroupMember', 'assignLicense', 'removeLicense']) ms[m] = fn();
const msSync: Record<string, any> = {};
for (const m of ['getSyncStatus', 'syncAll']) msSync[m] = fn();
const plan: Record<string, any> = {};
for (const m of ['loadPlan', 'generateDefaultPlan', 'validatePlan', 'reconcileExistence', 'savePlan', 'toGoogleMigrationCsv',
  'toGoogleScopeCsv', 'provisionMigrationDestinations']) plan[m] = fn();
const gws: Record<string, any> = {};
for (const m of ['fetchDataMigrationActivity', 'getLicenseInventory', 'getLicenseUsers']) gws[m] = fn();
const beginAudit = fn();
const auditDone = fn();
const disconnectPlatform = fn();

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'] },
  member: { userId: 'u-member', email: 'member@example.com', organizationId: 'org-1', permissions: [] },
  noorg: { userId: 'u-noorg', email: 'noorg@example.com', organizationId: undefined, permissions: ['admin:full'] },
};

const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: ms }));
jest.unstable_mockModule('../services/microsoft-sync.service.js', () => ({ microsoftSyncService: msSync }));
jest.unstable_mockModule('../services/migration/migration-plan.service.js', () => ({ migrationPlanService: plan, OutdatedMigrationPlanError: class extends Error {} }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => undefined) },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k) }),
}));
jest.unstable_mockModule('../lib/audited-change.js', () => ({ AUDIT_REFUSAL: 'Not changed: the audit row could not be written.', beginAudit }));
jest.unstable_mockModule('../lib/group-members.js', () => ({
  addGroupMember: jest.fn(async () => true), removeGroupMember: jest.fn(async () => true), deleteGroup: jest.fn(async () => true),
  peopleByMicrosoftId: async () => new Map([['msu1', 'p-1']]),
  requestActor: () => 'u-admin', requestContext: () => ({}),
}));
jest.unstable_mockModule('../lib/directory-link.js', () => ({ disconnectPlatform, MICROSOFT_DISCONNECTED: 'Microsoft 365 disconnected' }));

const { default: msRoutes } = await import('../routes/microsoft.routes.js');
const { default: licenseRoutes } = await import('../routes/licenses.routes.js');
const { default: workspaceRoutes } = await import('../routes/workspaces.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/microsoft', msRoutes);
  // The licence routes sit behind the session check in api-mount.
  a.use('/api/v1/organization/licenses', authenticate, licenseRoutes);
  a.use('/api/v1/organization/workspaces', workspaceRoutes);
  return a;
}

// Built at run time so no fixture looks like a stored secret.
const SECRET = ['fixture', 'client', 'value'].join('-');
const CREDS = { microsoft_tenant_id: 't-1', client_id: 'c-1', client_secret: SECRET };
const DB_TEXT = 'relation "ms_synced_users" does not exist';
const GRAPH_TEXT = 'Request_ResourceNotFound: graph said no';

const LICENSE = {
  id: 'l1', source: 'microsoft_365', external_id: 's1', name: 'E3', sku_code: 'SPE_E3', seat_unit: 'seat',
  seat_count: 5, seats_assigned: 2, seats_available: 3, last_synced_at: '2026-12-21T10:00:00.000Z',
  service_plans: [{ service_plan_id: 'sp1', service_plan_name: 'EXCHANGE_S_ENTERPRISE', provisioning_status: 'Success', applies_to: 'User' }],
};
const USER = { id: 'u1', ms_id: 'msu1', upn: 'pat@example.com', display_name: 'Pat', assigned_licenses: [{ sku_id: 's1', disabled_plans: [] as string[] }] };
const GROUP = { id: 'g1', ms_id: 'msg1', display_name: 'Team' };
const WORKSPACE = { id: 'w1', name: 'Ops' };

function answer(sql: string): { rows: any[]; rowCount?: number } {
  if (sql.includes('FROM ms_synced_users') && sql.includes('id = $2')) return { rows: [USER] };
  if (sql.includes('FROM ms_synced_users')) return { rows: [{ id: 'u1' }, { id: 'u2' }, { id: 'u3' }] };
  if (sql.includes('FROM ms_synced_groups') && sql.includes('id = $2')) return { rows: [GROUP] };
  if (sql.includes('FROM ms_synced_groups')) return { rows: [{ id: 'g1' }, { id: 'g2' }] };
  if (sql.includes('FROM ms_group_memberships m')) return { rows: [{ id: 'u1', display_name: 'Pat' }] };
  if (sql.includes('FROM platform_licenses') && sql.includes('ANY(')) return { rows: [{ id: 'l1', external_id: 's1', sku_code: 'SPE_E3', name: 'E3' }] };
  if (sql.includes('FROM platform_licenses')) return { rows: [LICENSE] };
  if (sql.includes('FROM gw_credentials')) return { rows: [{ licenses_sync_status: 'failed', licenses_last_synced_at: '2026-12-20T08:00:00.000Z', licenses_sync_error: 'Google did not answer the licence request.' }] };
  if (sql.includes('FROM groups WHERE')) return { rows: [{ id: 'hg1' }] };
  if (sql.includes('INSERT INTO workspaces')) return { rows: [WORKSPACE] };
  if (sql.includes('FROM workspaces WHERE id = $1')) return { rows: [WORKSPACE] };
  if (sql.includes('SELECT id FROM workspaces')) return { rows: [{ id: 'w1' }] };
  if (sql.includes('FROM workspaces')) return { rows: [WORKSPACE, { id: 'w2', name: 'Sales' }] };
  if (sql.includes('FROM workspace_members wm')) return { rows: [{ id: 'wm1', user_id: 'p-1' }] };
  return { rows: [], rowCount: 1 };
}

const PLAN = { organization_id: 'org-1', targets: [] as unknown[] };

beforeEach(() => {
  for (const f of [query, beginAudit, auditDone, disconnectPlatform, ...Object.values(ms), ...Object.values(msSync),
    ...Object.values(plan), ...Object.values(gws)]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  ms.testConnection.mockResolvedValue({ success: true, message: 'Successfully connected to Microsoft 365', details: { display_name: 'Contoso' } });
  ms.storeCredentials.mockResolvedValue({ success: true, message: 'saved' });
  ms.removeCredentials.mockResolvedValue({ success: true, message: 'Microsoft 365 disconnected successfully' });
  ms.initialize.mockResolvedValue(true);
  ms.createGroup.mockResolvedValue({ id: 'msg9', displayName: 'New', groupTypes: [] });
  for (const m of ['updateGroup', 'deleteGroup', 'addGroupMember', 'removeGroupMember', 'assignLicense', 'removeLicense']) ms[m].mockResolvedValue(undefined);
  msSync.getSyncStatus.mockResolvedValue({ is_configured: true, is_active: true, sync_status: 'ok', last_sync_at: null, sync_error: null, stats: { users: 3, groups: 2, licenses: 1 } });
  msSync.syncAll.mockResolvedValue({ success: true });
  plan.loadPlan.mockResolvedValue(PLAN);
  plan.generateDefaultPlan.mockResolvedValue(PLAN);
  plan.validatePlan.mockReturnValue({ ok: true });
  plan.reconcileExistence.mockImplementation(async (p: any) => p);
  plan.savePlan.mockResolvedValue(undefined);
  plan.toGoogleMigrationCsv.mockReturnValue('Source Email,Destination Email\n');
  plan.toGoogleScopeCsv.mockReturnValue('Source OneDrive User\n');
  plan.provisionMigrationDestinations.mockResolvedValue({ execute: false, would_create: 0 });
  gws.fetchDataMigrationActivity.mockResolvedValue({ summary: { events: 0 } });
  gws.getLicenseInventory.mockResolvedValue({ success: false });
  gws.getLicenseUsers.mockResolvedValue({ success: true, users: [{ email: 'a@example.com' }, { email: 'b@example.com' }, { email: 'c@example.com' }] });
  auditDone.mockResolvedValue(undefined);
  beginAudit.mockResolvedValue({ done: auditDone });
  disconnectPlatform.mockResolvedValue({ accountsRemoved: 3, peopleDeleted: 2 });
});

const send = (verb: string, path: string, as?: string, body?: object) => {
  const r = (request(app()) as any)[verb](path);
  if (as) r.set('x-as', as);
  if (body) r.send(body);
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; call: () => request.Test }

const M = '/api/v1/microsoft';
const L = '/api/v1/organization/licenses';
const W = '/api/v1/organization/workspaces';

/** [verb, path, permission, body] for every moved route. */
const ROUTES: Array<[string, string, string, object?]> = [
  ['get', `${M}/status`, 'settings:read'],
  ['post', `${M}/connect`, 'admin:full', CREDS],
  ['post', `${M}/test`, 'admin:full', CREDS],
  ['post', `${M}/sync`, 'sync:write', {}],
  ['delete', `${M}/disconnect`, 'admin:full'],
  ['get', `${M}/users`, 'people:read'],
  ['get', `${M}/users/u1`, 'people:read'],
  ['get', `${M}/groups`, 'groups:read'],
  ['get', `${M}/groups/g1`, 'groups:read'],
  ['post', `${M}/groups`, 'groups:write', { display_name: 'New' }],
  ['patch', `${M}/groups/g1`, 'groups:write', { display_name: 'Renamed' }],
  ['delete', `${M}/groups/g1`, 'groups:delete'],
  ['post', `${M}/groups/g1/members`, 'groups:write', { microsoft_account_id: 'u1' }],
  ['delete', `${M}/groups/g1/members/u1`, 'groups:delete'],
  ['get', `${M}/licenses`, 'platform_licenses:read'],
  ['get', `${M}/users/u1/licenses`, 'platform_licenses:read'],
  ['post', `${M}/users/u1/licenses`, 'platform_licenses:write', { sku_ids: ['s1'] }],
  ['delete', `${M}/users/u1/licenses/s1`, 'platform_licenses:write'],
  ['get', `${M}/migration/plan`, 'admin:full'],
  ['put', `${M}/migration/plan`, 'admin:full', { plan: PLAN }],
  ['get', `${M}/migration/plan/csv`, 'admin:full'],
  ['get', `${M}/migration/plan/scope-csv`, 'admin:full'],
  ['post', `${M}/migration/provision`, 'admin:full', {}],
  ['get', `${M}/migration/status`, 'admin:full'],
  ['get', L, 'platform_licenses:read'],
  ['get', `${L}/l1`, 'platform_licenses:read'],
  ['get', `${L}/Google-Apps/s1/users`, 'platform_licenses:read'],
  ['get', W, 'groups:read'],
  ['get', `${W}/w1`, 'groups:read'],
  ['post', W, 'groups:write', { name: 'Ops' }],
  ['post', `${W}/w1/members`, 'groups:write', { userId: 'p-1' }],
];

const CSV = new Set([`get ${M}/migration/plan/csv`, `get ${M}/migration/plan/scope-csv`]);

/** No session: 401. A member holds no permission: 403 `forbidden`. An admin: the route's success status. */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, _perm, body]) => [
  { name: `${verb} ${path}: no session`, status: 401, code: 'unauthorized', call: () => send(verb, path, undefined, body) },
  { name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body) },
]);

const created201 = new Set([`post ${W}`]);
const SUCCESSES: Case[] = ROUTES.filter(([verb, path]) => !CSV.has(`${verb} ${path}`))
  .map(([verb, path, _p, body]) => ({
    name: `${verb} ${path}: admin`, status: created201.has(`${verb} ${path}`) ? 201 : 200, call: () => send(verb, path, 'admin', body),
  }));

const fails = (f: any, value: any) => (): void => { f.mockResolvedValue(value); };
const throws = (f: any, text = GRAPH_TEXT) => (): void => { f.mockRejectedValue(new Error(text)); };
const dbThrows = (): void => { query.mockRejectedValue(new Error(DB_TEXT)); };
const noRow = (table: string) => (): void => {
  query.mockImplementation(async (sql: string) => (sql.includes(table) && sql.includes('id = $') ? { rows: [] } : answer(sql)));
};
const withCase = (name: string, status: number, code: string, setup: () => void, verb: string, path: string, body?: object, as = 'admin'): Case =>
  ({ name, status, code, call: () => { setup(); return send(verb, path, as, body); } });
const none = (): void => undefined;

/** Every Microsoft route but /test reads the session's organization first. */
const NO_ORGANIZATION: Case[] = ROUTES.filter(([verb, path]) => path.startsWith(M) && path !== `${M}/test`)
  .map(([verb, path, _p, body]) => withCase(`${verb} ${path}: no organization`, 400, 'no_organization', none, verb, path, body, 'noorg'));

const OUTCOMES: Case[] = [
  ...NO_ORGANIZATION,
  withCase('licences: no organization', 401, 'unauthorized', none, 'get', L, undefined, 'noorg'),
  withCase('licence users: no organization', 401, 'unauthorized', none, 'get', `${L}/Google-Apps/s1/users`, undefined, 'noorg'),
  withCase('workspaces: no organization', 400, 'no_organization', none, 'get', W, undefined, 'noorg'),
  // Connection
  withCase('status: throws', 500, 'internal_error', throws(msSync.getSyncStatus, DB_TEXT), 'get', `${M}/status`),
  withCase('connect: a credential missing', 400, 'validation_failed', none, 'post', `${M}/connect`, { microsoft_tenant_id: 't-1' }),
  withCase('connect: Microsoft refuses', 400, 'connection_failed', fails(ms.testConnection, { success: false, message: 'Invalid client ID or secret', error: 'invalid_client' }), 'post', `${M}/connect`, CREDS),
  withCase('connect: not stored', 500, 'internal_error', fails(ms.storeCredentials, { success: false, message: `Failed to save credentials: ${DB_TEXT}` }), 'post', `${M}/connect`, CREDS),
  withCase('connect: throws', 500, 'internal_error', throws(ms.testConnection), 'post', `${M}/connect`, CREDS),
  withCase('test: a credential missing', 400, 'validation_failed', none, 'post', `${M}/test`, { client_id: 'c-1' }),
  withCase('test: Microsoft refuses', 400, 'connection_failed', fails(ms.testConnection, { success: false, message: 'Invalid client ID or secret' }), 'post', `${M}/test`, CREDS),
  withCase('test: throws', 500, 'internal_error', throws(ms.testConnection), 'post', `${M}/test`, CREDS),
  withCase('sync: throws', 500, 'internal_error', () => msSync.syncAll.mockImplementation(() => { throw new Error(DB_TEXT); }), 'post', `${M}/sync`, {}),
  withCase('disconnect: not removed', 500, 'internal_error', fails(ms.removeCredentials, { success: false, message: `Failed to disconnect: ${DB_TEXT}` }), 'delete', `${M}/disconnect`),
  withCase('disconnect: throws', 500, 'internal_error', throws(disconnectPlatform, DB_TEXT), 'delete', `${M}/disconnect`),
  // Users and groups (Helios's copy)
  withCase('users: throws', 500, 'internal_error', dbThrows, 'get', `${M}/users`),
  withCase('user: not found', 404, 'not_found', noRow('ms_synced_users'), 'get', `${M}/users/u1`),
  withCase('user: throws', 500, 'internal_error', dbThrows, 'get', `${M}/users/u1`),
  withCase('groups: throws', 500, 'internal_error', dbThrows, 'get', `${M}/groups`),
  withCase('group: not found', 404, 'not_found', noRow('ms_synced_groups'), 'get', `${M}/groups/g1`),
  withCase('group: throws', 500, 'internal_error', dbThrows, 'get', `${M}/groups/g1`),
  // Group writes
  withCase('create group: no name', 400, 'validation_failed', none, 'post', `${M}/groups`, { description: 'x' }),
  withCase('create group: dynamic', 400, 'group_not_manageable', none, 'post', `${M}/groups`, { display_name: 'D', group_types: ['DynamicMembership'] }),
  withCase('create group: distribution list', 400, 'group_not_manageable', none, 'post', `${M}/groups`, { display_name: 'D', mail_enabled: true }),
  withCase('create group: role-assignable', 400, 'group_not_manageable', none, 'post', `${M}/groups`, { display_name: 'D', is_assignable_to_role: true }),
  withCase('create group: not configured', 400, 'not_configured', fails(ms.initialize, false), 'post', `${M}/groups`, { display_name: 'New' }),
  withCase('create group: Microsoft refuses', 500, 'internal_error', throws(ms.createGroup), 'post', `${M}/groups`, { display_name: 'New' }),
  withCase('update group: not found', 404, 'not_found', noRow('ms_synced_groups'), 'patch', `${M}/groups/g1`, { display_name: 'Renamed' }),
  withCase('update group: not configured', 400, 'not_configured', fails(ms.initialize, false), 'patch', `${M}/groups/g1`, { display_name: 'Renamed' }),
  withCase('update group: nothing to change', 400, 'validation_failed', none, 'patch', `${M}/groups/g1`, { other: 1 }),
  withCase('update group: Microsoft refuses', 500, 'internal_error', throws(ms.updateGroup), 'patch', `${M}/groups/g1`, { display_name: 'Renamed' }),
  withCase('delete group: not found', 404, 'not_found', noRow('ms_synced_groups'), 'delete', `${M}/groups/g1`),
  withCase('delete group: not configured', 400, 'not_configured', fails(ms.initialize, false), 'delete', `${M}/groups/g1`),
  withCase('delete group: Microsoft refuses', 500, 'internal_error', throws(ms.deleteGroup), 'delete', `${M}/groups/g1`),
  withCase('add member: no microsoft_account_id', 400, 'validation_failed', none, 'post', `${M}/groups/g1/members`, {}),
  withCase('add member: group not found', 404, 'not_found', noRow('ms_synced_groups'), 'post', `${M}/groups/g1/members`, { microsoft_account_id: 'u1' }),
  withCase('add member: user not found', 404, 'not_found', noRow('ms_synced_users'), 'post', `${M}/groups/g1/members`, { microsoft_account_id: 'u1' }),
  withCase('add member: not configured', 400, 'not_configured', fails(ms.initialize, false), 'post', `${M}/groups/g1/members`, { microsoft_account_id: 'u1' }),
  withCase('add member: audit row not written', 500, 'internal_error', fails(beginAudit, null), 'post', `${M}/groups/g1/members`, { microsoft_account_id: 'u1' }),
  withCase('add member: Microsoft refuses', 500, 'internal_error', throws(ms.addGroupMember), 'post', `${M}/groups/g1/members`, { microsoft_account_id: 'u1' }),
  withCase('add member: Helios copy not written', 200, '', () => query.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO ms_group_memberships')) throw new Error(DB_TEXT);
    return answer(sql);
  }), 'post', `${M}/groups/g1/members`, { microsoft_account_id: 'u1' }),
  withCase('remove member: Microsoft refuses', 500, 'internal_error', throws(ms.removeGroupMember), 'delete', `${M}/groups/g1/members/u1`),
  // Licences
  withCase('licences: throws', 500, 'internal_error', dbThrows, 'get', `${M}/licenses`),
  withCase('user licences: not found', 404, 'not_found', noRow('ms_synced_users'), 'get', `${M}/users/u1/licenses`),
  withCase('user licences: none assigned', 200, '', () => query.mockImplementation(async (sql: string) =>
    (sql.includes('FROM ms_synced_users') ? { rows: [{ assigned_licenses: [] }] } : answer(sql))), 'get', `${M}/users/u1/licenses`),
  withCase('user licences: throws', 500, 'internal_error', dbThrows, 'get', `${M}/users/u1/licenses`),
  withCase('assign: no SKU', 400, 'validation_failed', none, 'post', `${M}/users/u1/licenses`, { sku_ids: [] }),
  withCase('assign: user not found', 404, 'not_found', noRow('ms_synced_users'), 'post', `${M}/users/u1/licenses`, { sku_ids: ['s1'] }),
  withCase('assign: not configured', 400, 'not_configured', fails(ms.initialize, false), 'post', `${M}/users/u1/licenses`, { sku_ids: ['s1'] }),
  withCase('assign: Microsoft refuses', 500, 'internal_error', throws(ms.assignLicense), 'post', `${M}/users/u1/licenses`, { sku_ids: ['s1'] }),
  withCase('remove licence: user not found', 404, 'not_found', noRow('ms_synced_users'), 'delete', `${M}/users/u1/licenses/s1`),
  withCase('remove licence: not configured', 400, 'not_configured', fails(ms.initialize, false), 'delete', `${M}/users/u1/licenses/s1`),
  withCase('remove licence: Microsoft refuses', 500, 'internal_error', throws(ms.removeLicense), 'delete', `${M}/users/u1/licenses/s1`),
  // Migration
  withCase('plan: throws', 500, 'internal_error', throws(plan.loadPlan, DB_TEXT), 'get', `${M}/migration/plan`),
  withCase('save plan: not this organization', 400, 'validation_failed', none, 'put', `${M}/migration/plan`, { plan: { organization_id: 'org-2', targets: [] } }),
  withCase('save plan: throws', 500, 'internal_error', throws(plan.savePlan, DB_TEXT), 'put', `${M}/migration/plan`, { plan: PLAN }),
  withCase('plan CSV: throws', 500, 'internal_error', throws(plan.loadPlan, DB_TEXT), 'get', `${M}/migration/plan/csv`),
  withCase('scope CSV: throws', 500, 'internal_error', throws(plan.loadPlan, DB_TEXT), 'get', `${M}/migration/plan/scope-csv`),
  withCase('provision: throws', 500, 'internal_error', throws(plan.provisionMigrationDestinations), 'post', `${M}/migration/provision`, {}),
  withCase('migration status: throws', 500, 'internal_error', throws(gws.fetchDataMigrationActivity), 'get', `${M}/migration/status`),
  // Licence overview
  withCase('licence: no Microsoft row', 404, 'not_found', () => query.mockResolvedValue({ rows: [] }), 'get', `${L}/l1`),
  withCase('licence: throws', 500, 'internal_error', dbThrows, 'get', `${L}/l1`),
  withCase('licence overview: the stored licences cannot be read', 500, 'internal_error', dbThrows, 'get', L),
  withCase('licence users: Google refuses', 500, 'internal_error', fails(gws.getLicenseUsers, { success: false, error: 'Not Authorized to access this resource/api' }), 'get', `${L}/Google-Apps/s1/users`),
  withCase('licence users: throws', 500, 'internal_error', throws(gws.getLicenseUsers), 'get', `${L}/Google-Apps/s1/users`),
  // Workspaces
  withCase('workspaces: throws', 500, 'internal_error', dbThrows, 'get', W),
  withCase('workspace: not found', 404, 'not_found', noRow('workspaces'), 'get', `${W}/w1`),
  withCase('workspace: throws', 500, 'internal_error', dbThrows, 'get', `${W}/w1`),
  withCase('create workspace: no name', 400, 'validation_failed', none, 'post', W, { description: 'x' }),
  withCase('create workspace: throws', 500, 'internal_error', dbThrows, 'post', W, { name: 'Ops' }),
  withCase('add workspace member: not found', 404, 'not_found', noRow('workspaces'), 'post', `${W}/w1/members`, { userId: 'p-1' }),
  withCase('add workspace member: throws', 500, 'internal_error', dbThrows, 'post', `${W}/w1/members`, { userId: 'p-1' }),
];

/**
 * New with the move (list paging): a `limit` outside 1 to 500 or a cursor this
 * server did not issue is 400. Before, these were ignored (200). Kept out of
 * the status table above, which is the same on main.
 */
const PAGING: Case[] = [
  withCase('microsoft users: bad limit', 400, 'invalid_request', none, 'get', `${M}/users?limit=0`),
  withCase('microsoft groups: bad cursor', 400, 'invalid_request', none, 'get', `${M}/groups?cursor=nope`),
  withCase('microsoft licences: bad limit', 400, 'invalid_request', none, 'get', `${M}/licenses?limit=501`),
  withCase('user licences: bad limit', 400, 'invalid_request', none, 'get', `${M}/users/u1/licenses?limit=x`),
  withCase('licence users: bad cursor', 400, 'invalid_request', none, 'get', `${L}/Google-Apps/s1/users?cursor=nope`),
  withCase('workspaces: bad limit', 400, 'invalid_request', none, 'get', `${W}?limit=0`),
];

const ALL = [...REFUSALS, ...SUCCESSES, ...OUTCOMES];

describe('Microsoft, licence and workspace routes: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });

  it('the migration CSVs answer a CSV file', async () => {
    const mapping = await send('get', `${M}/migration/plan/csv`, 'admin');
    expect(mapping.status).toBe(200);
    expect(mapping.headers['content-type']).toMatch(/text\/csv/);
    expect(mapping.text).toBe('Source Email,Destination Email\n');
    const scope = await send('get', `${M}/migration/plan/scope-csv`, 'admin');
    expect(scope.status).toBe(200);
    expect(scope.text).toBe('Source OneDrive User\n');
  });
});

describe('Microsoft, licence and workspace routes: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it.each(ALL.filter((c) => c.status < 400).map((c) => [c.name, c] as const))('%s: `{ data }` body', async (_n, c) => {
    const res = await c.call();
    expect(res.body).toHaveProperty('data');
    expect(res.body.success).toBeUndefined();
    expect(res.body.message).toBeUndefined();
    expect(res.body.meta).toBeUndefined();
  });

  it.each(PAGING.map((c) => [c.name, c] as const))('paging: %s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
    expect(res.body.error.code).toBe(c.code);
  });

  it('a server error never sends what Microsoft, Google or the database said', async () => {
    for (const c of OUTCOMES.filter((o) => o.status === 500)) {
      const res = await c.call();
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('does not exist');
      expect(text).not.toContain('graph said no');
      expect(text).not.toContain('Not Authorized');
    }
  });

  it('a validation refusal names the field and the rule, never the value', async () => {
    const res = await send('post', `${M}/connect`, 'admin', { microsoft_tenant_id: 't-1', client_secret: SECRET });
    expect(res.body).toEqual({ error: {
      code: 'validation_failed',
      message: 'Tenant ID, Client ID, and Client Secret are required',
      details: { fields: [{ field: 'credentials', message: 'Tenant ID, Client ID, and Client Secret are required' }] },
    } });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
  });

  it('a refused connection carries the explanation written for people', async () => {
    ms.testConnection.mockResolvedValue({ success: false, message: 'Invalid client ID or secret', error: 'invalid_client: raw' });
    const res = await send('post', `${M}/test`, 'admin', CREDS);
    expect(res.body).toEqual({ error: { code: 'connection_failed', message: 'Invalid client ID or secret' } });
  });

  it('connection: what the screens read', async () => {
    expect((await send('get', `${M}/status`, 'admin')).body.data).toMatchObject({ is_configured: true, stats: { users: 3 } });
    expect((await send('post', `${M}/test`, 'admin', CREDS)).body)
      .toEqual({ data: { message: 'Successfully connected to Microsoft 365', details: { display_name: 'Contoso' } } });
    const connected = await send('post', `${M}/connect`, 'admin', CREDS);
    expect(connected.body).toEqual({ data: { connected: true, details: { display_name: 'Contoso' } } });
    expect(JSON.stringify(connected.body)).not.toContain(SECRET);
    expect((await send('post', `${M}/sync`, 'admin', {})).body).toEqual({ data: { started: true } });
    expect((await send('delete', `${M}/disconnect`, 'admin')).body).toEqual({ data: { disconnected: true } });
  });

  it('Helios\'s Microsoft lists are paged in the query (one more row than the page, ties broken by id)', async () => {
    const res = await send('get', `${M}/users?limit=2`, 'admin');
    expect(res.body.data).toEqual([{ id: 'u1' }, { id: 'u2' }]);
    expect(res.body.next_cursor).toEqual(expect.any(String));
    const sql = query.mock.calls.find((c) => String(c[0]).includes('FROM ms_synced_users'))!;
    expect(sql[0]).toMatch(/ORDER BY display_name, id\s+LIMIT \$2 OFFSET \$3/);
    expect(sql[1]).toEqual(['org-1', 3, 0]);
    for (const [path, table] of [[`${M}/groups`, 'FROM ms_synced_groups'], [`${M}/licenses`, 'FROM platform_licenses'], [W, 'FROM workspaces']] as const) {
      query.mockClear();
      const r = await send('get', path, 'admin');
      expect(r.body.next_cursor).toBeNull();
      const call = query.mock.calls.find((c) => String(c[0]).includes(table))!;
      expect(call[0]).toMatch(/LIMIT \$2 OFFSET \$3/);
      expect(call[1]).toEqual(['org-1', 101, 0]);
    }
  });

  it('a user\'s licences are a list; the group and the workspace are one object with their members', async () => {
    expect((await send('get', `${M}/users/u1/licenses`, 'admin')).body).toEqual({ data: [{ id: 'l1', external_id: 's1', sku_code: 'SPE_E3', name: 'E3' }], next_cursor: null });
    expect((await send('get', `${M}/groups/g1`, 'admin')).body).toEqual({ data: { ...GROUP, members: [{ id: 'u1', display_name: 'Pat' }] } });
    expect((await send('get', `${W}/w1`, 'admin')).body).toEqual({ data: { workspace: WORKSPACE, members: [{ id: 'wm1', user_id: 'p-1' }] } });
  });

  it('writes answer what changed', async () => {
    expect((await send('post', `${M}/groups`, 'admin', { display_name: 'New' })).body).toEqual({ data: { ms_id: 'msg9', display_name: 'New', group_types: [] } });
    expect((await send('patch', `${M}/groups/g1`, 'admin', { display_name: 'Renamed' })).body).toEqual({ data: { updated: true, id: 'g1' } });
    expect((await send('delete', `${M}/groups/g1`, 'admin')).body).toEqual({ data: { deleted: true, id: 'g1' } });
    expect((await send('post', `${M}/groups/g1/members`, 'admin', { microsoft_account_id: 'u1' })).body).toEqual({ data: { added: true, group_id: 'g1', microsoft_account_id: 'u1' } });
    expect((await send('delete', `${M}/groups/g1/members/u1`, 'admin')).body).toEqual({ data: { removed: true, group_id: 'g1', microsoft_account_id: 'u1' } });
    expect((await send('post', `${M}/users/u1/licenses`, 'admin', { sku_ids: ['s1'] })).body).toEqual({ data: { assigned: true, microsoft_account_id: 'u1', sku_ids: ['s1'] } });
    expect((await send('delete', `${M}/users/u1/licenses/s1`, 'admin')).body).toEqual({ data: { removed: true, microsoft_account_id: 'u1', sku_id: 's1' } });
    expect((await send('post', W, 'admin', { name: 'Ops' })).body).toEqual({ data: WORKSPACE });
    expect((await send('post', `${W}/w1/members`, 'admin', { userId: 'p-1' })).body).toEqual({ data: { added: true, workspaceId: 'w1', userId: 'p-1', role: 'member' } });
  });

  it('a group kind Microsoft cannot manage is refused with the reason', async () => {
    const res = await send('post', `${M}/groups`, 'admin', { display_name: 'D', group_types: ['DynamicMembership'] });
    expect(res.body.error.message).toMatch(/Dynamic-membership groups require Entra ID P1/);
    expect(ms.createGroup).not.toHaveBeenCalled();
  });

  it('migration: the plan, the provisioning result and the status window', async () => {
    expect((await send('get', `${M}/migration/plan`, 'admin')).body).toEqual({ data: { plan: PLAN, validation: { ok: true }, saved_plan_outdated: false } });
    expect((await send('put', `${M}/migration/plan`, 'admin', { plan: PLAN })).body).toEqual({ data: { plan: PLAN, validation: { ok: true } } });
    expect((await send('post', `${M}/migration/provision`, 'admin', {})).body).toEqual({ data: { execute: false, would_create: 0 } });
    expect((await send('get', `${M}/migration/status?days=7`, 'admin')).body).toEqual({ data: { summary: { events: 0 }, window_days: 7 } });
  });

  it('licence overview answers the platform_licenses fields and a summary per source; the users of a Google licence are a list paged in memory', async () => {
    const overview = await send('get', L, 'admin');
    expect(overview.body.data.summary).toEqual({ total: 1, google_workspace: 0, microsoft_365: 1 });
    const { service_plans: _plans, ...row } = LICENSE;
    expect(overview.body.data.licenses).toEqual([{ ...row, features: ['EXCHANGE_S_ENTERPRISE'] }]);
    expect(overview.body.data.google_workspace_sync).toEqual({ status: 'failed', last_synced_at: '2026-12-20T08:00:00.000Z', error: 'Google did not answer the licence request.' });
    // Read from the table: the Google service is not asked.
    expect(gws.getLicenseInventory).not.toHaveBeenCalled();
    const one = await send('get', `${L}/l1`, 'admin');
    expect(one.body.data).toMatchObject({ ...row, features: ['EXCHANGE_S_ENTERPRISE'], service_plans: LICENSE.service_plans });
    // Nothing on these routes writes a licence (the table is filled by sync only).
    expect(query.mock.calls.filter((c) => /INSERT|UPDATE|DELETE/i.test(String(c[0])))).toEqual([]);
    const first = await send('get', `${L}/Google-Apps/s1/users?limit=2`, 'admin');
    expect(first.body.data).toEqual([{ email: 'a@example.com' }, { email: 'b@example.com' }]);
    const second = await send('get', `${L}/Google-Apps/s1/users?limit=2&cursor=${first.body.next_cursor}`, 'admin');
    expect(second.body).toEqual({ data: [{ email: 'c@example.com' }], next_cursor: null });
  });
});

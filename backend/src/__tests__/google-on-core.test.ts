/**
 * The Google side answers core's reply shapes (7c-4a): google-workspace,
 * Sign in with Google settings, external sharing and the API relay settings.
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
const gws: Record<string, any> = {};
for (const m of ['storeServiceAccountCredentials', 'getDomainWideDelegationInfo', 'testConnection', 'testConnectionWithCredentials',
  'getUsers', 'getOrgUnits', 'syncOrgUnits', 'getGroups', 'syncGroups', 'getGroupMembers', 'addGroupMember', 'removeGroupMember',
  'createGroup', 'recordCreatedGroup', 'updateGroup', 'markModuleEnabled', 'getSetupStatus', 'createUser', 'listBuildings',
  'listCalendarResources']) gws[m] = fn();
const sched: Record<string, any> = {};
for (const m of ['scheduleFromSettings', 'startTokenSync', 'manualSync', 'pullLoginActivity', 'getOrganizationStats', 'getCachedUsers']) sched[m] = fn();
const scopeLoad = fn();
const scopeCheck = fn();
const beginAudit = fn();
const auditDone = fn();
const disconnectPlatform = fn();
const signInView = fn();
const saveClientFile = fn();
const removeClient = fn();
const reloadAuth = fn();
const drive: Record<string, any> = {};
for (const m of ['scanForExternalSharing', 'getSharesByRiskLevel', 'getFileSharing', 'revokeAccess', 'bulkRevokeAccess', 'generateCsvReport']) drive[m] = fn();
const relay: Record<string, any> = {};
for (const m of ['loadRelayConfig', 'setRelayConfig', 'listRelayRules', 'createRelayRule', 'deleteRelayRule', 'loadRelayAuthorization']) relay[m] = fn();
const flagEnabled = fn();
const setFlag = fn();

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

class GoogleSignInSettingsError extends Error {}

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction: (work: () => Promise<unknown>) => work() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws }));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: sched }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => undefined) },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k) }),
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackGroupChange: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../services/google-scope-grants.service.js', () => ({ googleScopeGrants: { load: scopeLoad, check: scopeCheck } }));
jest.unstable_mockModule('../lib/audited-change.js', () => ({ AUDIT_REFUSAL: 'Not changed: the audit row could not be written.', beginAudit }));
jest.unstable_mockModule('../lib/group-members.js', () => ({
  addGroupMember: jest.fn(async () => true), removeGroupMember: jest.fn(async () => true),
  googleMemberRole: () => 'member', peopleByEmail: async () => new Map([['pat@example.com', 'p-1']]),
  requestActor: () => 'u-admin', requestContext: () => ({}),
}));
jest.unstable_mockModule('../lib/person-store.js', () => ({ upsertPlatformAccount: jest.fn(async () => undefined) }));
jest.unstable_mockModule('../lib/directory-link.js', () => ({ disconnectPlatform, GOOGLE_DISCONNECTED: 'Google Workspace disconnected' }));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ project_id: 'proj', client_email: 'sa@proj.iam.example' }),
}));
jest.unstable_mockModule('../lib/auth.js', () => ({ reloadAuth }));
jest.unstable_mockModule('../services/google-sign-in-settings.service.js', () => ({
  googleSignInView: signInView, saveClientFile, removeClient, GoogleSignInSettingsError,
}));
jest.unstable_mockModule('../services/drive-sharing-audit.service.js', () => ({ driveSharingAuditService: drive }));
jest.unstable_mockModule('../services/relay/store.js', () => relay);
jest.unstable_mockModule('../services/feature-flags.service.js', () => ({ featureFlagsService: { isEnabled: flagEnabled, setFlag } }));

const { default: gwRoutes } = await import('../routes/google-workspace.routes.js');
const { default: signInRoutes } = await import('../routes/google-sign-in-settings.routes.js');
const { default: sharingRoutes } = await import('../routes/external-sharing.routes.js');
const { default: relayRoutes } = await import('../routes/relay.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  // google-sign-in-settings and relay sit behind the session check in api-mount.
  a.use('/api/v1/google-workspace', gwRoutes);
  a.use('/api/v1/settings/google-sign-in', authenticate, signInRoutes);
  a.use('/api/v1/external-sharing', sharingRoutes);
  a.use('/api/v1/organization/relay', authenticate, relayRoutes);
  return a;
}

const DB_TEXT = 'relation "gw_credentials" does not exist';

function answer(sql: string): { rows: any[]; rowCount?: number } {
  if (sql.includes('SELECT id FROM organizations')) return { rows: [{ id: 'org-1' }] };
  if (sql.includes('FROM organization_modules')) return { rows: [{ is_enabled: true, is_configured: true, config: {}, updated_at: null, last_sync_at: null, sync_status: 'ok' }] };
  if (sql.includes('service_account_key, admin_email, domain, is_valid')) return { rows: [{ service_account_key: 'k', admin_email: 'a@example.com', domain: 'example.com', is_valid: true }] };
  if (sql.includes('COUNT(*) as count FROM gw_synced_users')) return { rows: [{ count: '4' }] };
  if (sql.includes("slug = 'google_workspace'")) return { rows: [{ id: 'm-1' }] };
  if (sql.includes('SELECT admin_email, domain FROM gw_credentials')) return { rows: [{ admin_email: 'a@example.com', domain: 'example.com' }] };
  if (sql.includes('SELECT domain, admin_email, is_valid FROM gw_credentials')) return { rows: [{ domain: 'example.com', admin_email: 'a@example.com', is_valid: true }] };
  if (sql.includes('FROM groups')) return { rows: [{ id: 'g-local', name: 'Team', email: 'team@example.com', is_system: false }] };
  if (sql.includes('FROM person_directory')) return { rows: [{ id: 'p-1' }] };
  return { rows: [], rowCount: 1 };
}

const SA = { client_email: 'sa@proj.iam.example', private_key: 'k', client_id: '1' };
const RULE = { id: 'r-1', effect: 'allow', matchPattern: 'admin.directory.users:GET' };

beforeEach(() => {
  for (const f of [query, scopeLoad, scopeCheck, beginAudit, auditDone, disconnectPlatform, signInView, saveClientFile, removeClient,
    reloadAuth, flagEnabled, setFlag, ...Object.values(gws), ...Object.values(sched), ...Object.values(drive), ...Object.values(relay)]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  gws.storeServiceAccountCredentials.mockResolvedValue({ success: true, message: 'stored' });
  gws.getDomainWideDelegationInfo.mockReturnValue({ features: [{ id: 'f' }] });
  gws.testConnection.mockResolvedValue({ success: true, message: 'ok', details: { project_id: 'proj', domain: 'example.com' } });
  gws.testConnectionWithCredentials.mockResolvedValue({ success: true, message: 'ok' });
  gws.getUsers.mockResolvedValue({ success: true, users: [{ id: 'gu1' }, { id: 'gu2' }, { id: 'gu3' }] });
  gws.getOrgUnits.mockResolvedValue({ success: true, data: { org_units: [{ path: '/' }, { path: '/a' }] } });
  gws.syncOrgUnits.mockResolvedValue({ success: true, message: 'synced', count: 2, org_units: [] });
  gws.getGroups.mockResolvedValue({ success: true, data: { groups: [{ id: 'g1' }] } });
  gws.syncGroups.mockResolvedValue({ success: true, message: 'synced' });
  gws.getGroupMembers.mockResolvedValue({ success: true, data: { members: [{ email: 'pat@example.com' }] } });
  gws.addGroupMember.mockResolvedValue({ success: true, message: 'added' });
  gws.removeGroupMember.mockResolvedValue({ success: true, message: 'removed' });
  gws.createGroup.mockResolvedValue({ success: true, message: 'created', data: { group: { id: 'g9', email: 'new@example.com' } } });
  gws.recordCreatedGroup.mockResolvedValue('g-local');
  gws.updateGroup.mockResolvedValue({ success: true, message: 'updated', data: { group: { id: 'g1' } } });
  gws.markModuleEnabled.mockResolvedValue(undefined);
  gws.getSetupStatus.mockResolvedValue({ isConfigured: true });
  gws.createUser.mockResolvedValue({ success: true, userId: 'gu9' });
  gws.listBuildings.mockResolvedValue({ success: true, buildings: [{ building_id: 'b1' }] });
  gws.listCalendarResources.mockResolvedValue({ success: true, resources: [{ resource_id: 'r1' }] });
  for (const m of ['scheduleFromSettings', 'startTokenSync']) sched[m].mockResolvedValue(undefined);
  sched.manualSync.mockResolvedValue({ success: true, message: 'Sync completed successfully', stats: { total_users: 3 } });
  sched.getOrganizationStats.mockResolvedValue({ google: { connected: true } });
  sched.getCachedUsers.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]);
  scopeLoad.mockResolvedValue({ missing: [] });
  scopeCheck.mockResolvedValue({ missing: ['x'] });
  auditDone.mockResolvedValue(undefined);
  beginAudit.mockResolvedValue({ done: auditDone });
  disconnectPlatform.mockResolvedValue({ accountsRemoved: 3, peopleDeleted: 2 });
  signInView.mockResolvedValue({ on: true, source: 'settings' });
  saveClientFile.mockResolvedValue({ warning: null, clientId: 'cid' });
  removeClient.mockResolvedValue(true);
  reloadAuth.mockResolvedValue(undefined);
  drive.scanForExternalSharing.mockResolvedValue({ success: true, shares: [{ file_id: 'f1' }], summary: { total: 1 } });
  drive.getSharesByRiskLevel.mockResolvedValue({ success: true, shares: [{ file_id: 'f1' }], truncated: true, accounts_not_scanned: [] });
  drive.getFileSharing.mockResolvedValue({ success: true, file: { id: 'f1' } });
  drive.revokeAccess.mockResolvedValue({ success: true });
  drive.bulkRevokeAccess.mockResolvedValue({ success: false, success_count: 1, failure_count: 1, results: [{ file_id: 'f1', permission_id: 'p1', success: true }, { file_id: 'f2', permission_id: 'p2', success: false, error: 'nope' }] });
  drive.generateCsvReport.mockReturnValue('a,b\n');
  relay.loadRelayConfig.mockResolvedValue({ relayEnabled: false, writesEnabled: false });
  relay.setRelayConfig.mockResolvedValue(undefined);
  relay.listRelayRules.mockResolvedValue([RULE]);
  relay.createRelayRule.mockResolvedValue(RULE);
  relay.deleteRelayRule.mockResolvedValue(true);
  flagEnabled.mockResolvedValue(false);
  setFlag.mockResolvedValue(undefined);
});

const send = (verb: string, path: string, as?: string, body?: object) => {
  const r = (request(app()) as any)[verb](path);
  if (as) r.set('x-as', as);
  if (body) r.send(body);
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; call: () => request.Test }

const G = '/api/v1/google-workspace';
const S = '/api/v1/settings/google-sign-in';
const X = '/api/v1/external-sharing';
const RL = '/api/v1/organization/relay';
// Setup names the admin Helios acts as; there is no guessed admin@<domain>.
const SETUP = { domain: 'example.com', admin_email: 'it-admin@example.com', credentials: SA };

/** [verb, path, permission, body] for every moved route. */
const ROUTES: Array<[string, string, string, object?]> = [
  ['post', `${G}/setup`, 'admin:full', SETUP],
  ['post', `${G}/test-connection`, 'admin:full', { domain: 'example.com' }],
  ['post', `${G}/test-credentials`, 'admin:full', { service_account: SA, domain: 'example.com', admin_email: 'a@example.com' }],
  ['get', `${G}/delegation-info`, 'settings:read'],
  ['get', `${G}/permissions`, 'settings:read'],
  ['post', `${G}/permissions/check`, 'settings:write', {}],
  ['post', `${G}/sync-now`, 'sync:write', {}],
  ['get', `${G}/organization-stats/org-1`, 'people:read'],
  ['get', `${G}/cached-users/org-1`, 'people:read'],
  ['get', `${G}/org-units/org-1`, 'organization:read'],
  ['post', `${G}/sync-org-units`, 'sync:write', {}],
  ['get', `${G}/module-status/org-1`, 'settings:read'],
  ['get', `${G}/groups/org-1`, 'groups:read'],
  ['post', `${G}/sync-groups`, 'sync:write', {}],
  ['get', `${G}/groups/g1/members?organization_id=org-1`, 'groups:read'],
  ['post', `${G}/groups/g1/members`, 'groups:write', { email: 'pat@example.com' }],
  ['delete', `${G}/groups/g1/members/pat@example.com?organization_id=org-1`, 'groups:delete'],
  ['post', `${G}/groups`, 'groups:write', { email: 'new@example.com', name: 'New' }],
  ['patch', `${G}/groups/g1`, 'groups:write', { name: 'Renamed' }],
  ['post', `${G}/disable/org-1`, 'admin:full', {}],
  ['post', `${G}/disconnect/org-1`, 'admin:full', {}],
  ['post', `${G}/enable`, 'admin:full', {}],
  ['post', `${G}/users`, 'people:write', { email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee' }],
  ['get', `${G}/resources/buildings/org-1`, 'organization:read'],
  ['get', `${G}/resources/calendars/org-1`, 'organization:read'],
  ['get', S, 'settings:read'],
  ['put', S, 'admin:full', { file: '{"web":{}}' }],
  ['delete', S, 'admin:full'],
  ['post', `${X}/scan`, 'security:write', {}],
  ['get', `${X}/summary`, 'security:read'],
  ['get', `${X}/risk/high`, 'security:read'],
  ['get', `${X}/file/f1`, 'security:read'],
  ['post', `${X}/revoke`, 'security:write', { file_id: 'f1', permission_id: 'p1' }],
  ['post', `${X}/bulk-revoke`, 'security:write', { shares: [{ file_id: 'f1', permission_id: 'p1' }] }],
  ['post', `${X}/export`, 'security:read', {}],
  ['get', `${RL}/config`, 'admin:full'],
  ['put', `${RL}/config`, 'admin:full', { relay_enabled: true }],
  ['get', `${RL}/rules`, 'admin:full'],
  ['post', `${RL}/rules`, 'admin:full', { effect: 'allow', match_pattern: 'admin.directory.users:GET' }],
  ['delete', `${RL}/rules/r-1`, 'admin:full'],
];

/** No session: 401. A member holds no permission: 403 `forbidden`. An admin: the route's success status. */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, _perm, body]) => [
  { name: `${verb} ${path}: no session`, status: 401, code: 'unauthorized', call: () => send(verb, path, undefined, body) },
  { name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body) },
]);

const created201 = new Set([`post ${G}/users`, `post ${RL}/rules`]);
const SUCCESSES: Case[] = ROUTES.filter(([verb, path]) => !(verb === 'post' && path === `${X}/export`))
  .map(([verb, path, _p, body]) => ({
    name: `${verb} ${path}: admin`, status: created201.has(`${verb} ${path}`) ? 201 : 200, call: () => send(verb, path, 'admin', body),
  }));

const fails = (f: any, value: any) => (): void => { f.mockResolvedValue(value); };
const throws = (f: any) => (): void => { f.mockRejectedValue(new Error(DB_TEXT)); };
const withCase = (name: string, status: number, code: string, setup: () => void, verb: string, path: string, body?: object, as = 'admin'): Case =>
  ({ name, status, code, call: () => { setup(); return send(verb, path, as, body); } });
const none = (): void => undefined;
/** No service account stored: the delegation subject cannot be read. */
const noStoredSubject = (): void => {
  query.mockImplementation(async (sql: string) => (sql.includes('SELECT admin_email, domain FROM gw_credentials') ? { rows: [] } : answer(sql)));
};

const OUTCOMES: Case[] = [
  // Session organization checks
  withCase('no organization on the session', 403, 'no_organization', none, 'get', `${G}/delegation-info`, undefined, 'noorg'),
  withCase('query organization is not the session\'s', 403, 'organization_mismatch', none, 'get', `${G}/delegation-info?organization_id=org-2`),
  withCase('body organization is not the session\'s', 403, 'organization_mismatch', none, 'post', `${G}/sync-now`, { organization_id: 'org-2' }),
  withCase('path organization is not the session\'s', 403, 'organization_mismatch', none, 'get', `${G}/module-status/org-2`),
  // Setup
  withCase('setup: validation', 400, 'validation_failed', none, 'post', `${G}/setup`, { credentials: SA }),
  withCase('setup: organization gone', 400, 'organization_not_found', () => query.mockResolvedValueOnce({ rows: [] }), 'post', `${G}/setup`, SETUP),
  withCase('setup: not stored', 400, 'setup_failed', fails(gws.storeServiceAccountCredentials, { success: false, message: 'Bad key' }), 'post', `${G}/setup`, SETUP),
  withCase('setup: throws', 500, 'internal_error', throws(gws.storeServiceAccountCredentials), 'post', `${G}/setup`, SETUP),
  // Service results: status from the error text, as before
  withCase('test connection: not configured', 409, 'not_configured', fails(gws.testConnection, { success: false, message: 'Service account credentials not found', error: 'No credentials found for this organization.' }), 'post', `${G}/test-connection`, { domain: 'example.com' }),
  withCase('test connection: Google refuses', 502, 'upstream_error', fails(gws.testConnection, { success: false, message: 'Delegation is not set up.', error: 'unauthorized_client: Client is unauthorized' }), 'post', `${G}/test-connection`, { domain: 'example.com' }),
  withCase('test connection: throws', 500, 'internal_error', throws(gws.testConnection), 'post', `${G}/test-connection`, { domain: 'example.com' }),
  withCase('test credentials: validation', 400, 'validation_failed', none, 'post', `${G}/test-credentials`, { domain: 'example.com' }),
  withCase('test credentials: invalid', 400, 'invalid_request', fails(gws.testConnectionWithCredentials, { success: false, error: 'invalid_grant' }), 'post', `${G}/test-credentials`, { service_account: SA, domain: 'example.com', admin_email: 'a@example.com' }),
  withCase('test connection: nothing stored', 409, 'not_configured', noStoredSubject, 'post', `${G}/test-connection`, { domain: 'example.com' }),
  withCase('delegation info: throws', 500, 'internal_error', () => gws.getDomainWideDelegationInfo.mockImplementation(() => { throw new Error(DB_TEXT); }), 'get', `${G}/delegation-info`),
  withCase('permissions: throws', 500, 'internal_error', throws(scopeLoad), 'get', `${G}/permissions`),
  withCase('permissions check: not connected', 409, 'not_connected', fails(scopeCheck, null), 'post', `${G}/permissions/check`, {}),
  withCase('permissions check: throws', 500, 'internal_error', throws(scopeCheck), 'post', `${G}/permissions/check`, {}),
  withCase('sync now: Google refused', 502, 'sync_failed', fails(sched.manualSync, { success: false, message: 'invalid_grant' }), 'post', `${G}/sync-now`, {}),
  withCase('sync now: throws', 500, 'internal_error', throws(sched.manualSync), 'post', `${G}/sync-now`, {}),
  withCase('organization stats: throws', 500, 'internal_error', throws(sched.getOrganizationStats), 'get', `${G}/organization-stats/org-1`),
  withCase('cached users: throws', 500, 'internal_error', throws(sched.getCachedUsers), 'get', `${G}/cached-users/org-1`),
  withCase('org units: not configured', 409, 'not_configured', fails(gws.getOrgUnits, { success: false, error: 'No credentials found for this organization' }), 'get', `${G}/org-units/org-1`),
  withCase('org units: throws', 500, 'internal_error', throws(gws.getOrgUnits), 'get', `${G}/org-units/org-1`),
  withCase('sync org units: Google', 502, 'upstream_error', fails(gws.syncOrgUnits, { success: false, error: 'Backend Error' }), 'post', `${G}/sync-org-units`, {}),
  withCase('module status: throws', 500, 'internal_error', () => query.mockRejectedValueOnce(new Error(DB_TEXT)), 'get', `${G}/module-status/org-1`),
  withCase('groups: Google', 502, 'upstream_error', fails(gws.getGroups, { success: false, error: 'Backend Error' }), 'get', `${G}/groups/org-1`),
  withCase('groups: throws', 500, 'internal_error', throws(gws.getGroups), 'get', `${G}/groups/org-1`),
  withCase('sync groups: throws', 500, 'internal_error', throws(gws.syncGroups), 'post', `${G}/sync-groups`, {}),
  withCase('group members: no organization in the query', 400, 'fields_required', none, 'get', `${G}/groups/g1/members`),
  withCase('group members: group not found', 404, 'not_found', fails(gws.getGroupMembers, { success: false, error: 'Resource Not Found: groupKey' }), 'get', `${G}/groups/g1/members?organization_id=org-1`),
  withCase('add member: validation', 400, 'validation_failed', none, 'post', `${G}/groups/g1/members`, { email: 'not-an-email' }),
  withCase('add member: system group', 409, 'system_group', () => query.mockImplementation(async (sql: string) => sql.includes('FROM groups') ? { rows: [{ id: 'g-local', is_system: true }] } : answer(sql)), 'post', `${G}/groups/g1/members`, { email: 'pat@example.com' }),
  withCase('add member: audit row not written', 500, 'internal_error', fails(beginAudit, null), 'post', `${G}/groups/g1/members`, { email: 'pat@example.com' }),
  withCase('add member: Google refuses', 502, 'upstream_error', fails(gws.addGroupMember, { success: false, error: 'Member already exists.' }), 'post', `${G}/groups/g1/members`, { email: 'pat@example.com' }),
  withCase('add member: throws', 500, 'internal_error', throws(gws.addGroupMember), 'post', `${G}/groups/g1/members`, { email: 'pat@example.com' }),
  withCase('remove member: no organization in the query', 400, 'fields_required', none, 'delete', `${G}/groups/g1/members/pat@example.com`),
  withCase('remove member: not configured', 409, 'not_configured', fails(gws.removeGroupMember, { success: false, error: 'No credentials found for this organization' }), 'delete', `${G}/groups/g1/members/pat@example.com?organization_id=org-1`),
  withCase('create group: validation', 400, 'validation_failed', none, 'post', `${G}/groups`, { email: 'new@example.com' }),
  withCase('create group: Google refuses', 502, 'upstream_error', fails(gws.createGroup, { success: false, error: 'Entity already exists.' }), 'post', `${G}/groups`, { email: 'new@example.com', name: 'New' }),
  withCase('create group: throws', 500, 'internal_error', throws(gws.createGroup), 'post', `${G}/groups`, { email: 'new@example.com', name: 'New' }),
  withCase('update group: Google refuses', 502, 'upstream_error', fails(gws.updateGroup, { success: false, error: 'Backend Error' }), 'patch', `${G}/groups/g1`, { name: 'Renamed' }),
  withCase('disable: module missing', 404, 'not_found', () => query.mockImplementation(async (sql: string) => sql.includes("slug = 'google_workspace'") ? { rows: [] } : answer(sql)), 'post', `${G}/disable/org-1`, {}),
  withCase('disable: throws', 500, 'internal_error', () => query.mockRejectedValueOnce(new Error(DB_TEXT)), 'post', `${G}/disable/org-1`, {}),
  withCase('disconnect: throws', 500, 'internal_error', throws(disconnectPlatform), 'post', `${G}/disconnect/org-1`, {}),
  withCase('enable: no stored credentials', 400, 'not_configured', () => query.mockResolvedValueOnce({ rows: [] }), 'post', `${G}/enable`, {}),
  withCase('enable: throws', 500, 'internal_error', () => query.mockRejectedValueOnce(new Error(DB_TEXT)), 'post', `${G}/enable`, {}),
  withCase('create user: fields missing', 400, 'fields_required', none, 'post', `${G}/users`, { email: 'pat@example.com' }),
  withCase('create user: Google not set up', 400, 'not_configured', fails(gws.getSetupStatus, { isConfigured: false }), 'post', `${G}/users`, { email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee' }),
  withCase('create user: Google refuses', 400, 'google_refused', fails(gws.createUser, { success: false, error: 'Entity already exists.' }), 'post', `${G}/users`, { email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee' }),
  withCase('create user: throws', 500, 'internal_error', throws(gws.createUser), 'post', `${G}/users`, { email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee' }),
  withCase('buildings: Google refuses', 400, 'google_refused', fails(gws.listBuildings, { success: false, error: 'Not Authorized' }), 'get', `${G}/resources/buildings/org-1`),
  withCase('buildings: throws', 500, 'internal_error', throws(gws.listBuildings), 'get', `${G}/resources/buildings/org-1`),
  withCase('calendars: Google refuses', 400, 'google_refused', fails(gws.listCalendarResources, { success: false, error: 'Not Authorized' }), 'get', `${G}/resources/calendars/org-1`),
  // Sign in with Google
  withCase('sign-in settings: throws', 500, 'internal_error', throws(signInView), 'get', S),
  withCase('sign-in upload: no file', 400, 'file_required', none, 'put', S, {}),
  withCase('sign-in upload: bad file', 400, 'invalid_client_file', () => saveClientFile.mockRejectedValue(new GoogleSignInSettingsError('That file is not JSON.')), 'put', S, { file: '{' }),
  withCase('sign-in upload: throws', 500, 'internal_error', throws(saveClientFile), 'put', S, { file: '{"web":{}}' }),
  withCase('sign-in remove: throws', 500, 'internal_error', throws(removeClient), 'delete', S),
  // External sharing
  withCase('scan: Google refuses', 400, 'scan_failed', fails(drive.scanForExternalSharing, { success: false, error: 'No Google Workspace credentials configured' }), 'post', `${X}/scan`, {}),
  withCase('scan: throws', 500, 'internal_error', throws(drive.scanForExternalSharing), 'post', `${X}/scan`, {}),
  withCase('summary: Google refuses', 400, 'scan_failed', fails(drive.scanForExternalSharing, { success: false, error: 'No Google Workspace credentials configured' }), 'get', `${X}/summary`),
  withCase('risk: unknown level', 400, 'invalid_risk_level', none, 'get', `${X}/risk/extreme`),
  withCase('risk: limit not a number is the default, as before', 200, '', none, 'get', `${X}/risk/high?limit=abc`),
  withCase('risk: Google refuses', 400, 'scan_failed', fails(drive.getSharesByRiskLevel, { success: false, error: 'x' }), 'get', `${X}/risk/high`),
  withCase('risk: throws', 500, 'internal_error', throws(drive.getSharesByRiskLevel), 'get', `${X}/risk/high`),
  withCase('file: not found', 404, 'not_found', fails(drive.getFileSharing, { success: false, error: 'File not found' }), 'get', `${X}/file/f1`),
  withCase('file: other refusal', 400, 'lookup_failed', fails(drive.getFileSharing, { success: false, error: 'Insufficient permission' }), 'get', `${X}/file/f1`),
  withCase('revoke: fields missing', 400, 'fields_required', none, 'post', `${X}/revoke`, { file_id: 'f1' }),
  withCase('revoke: refused', 400, 'revoke_failed', fails(drive.revokeAccess, { success: false, error: 'Not revoked: the action could not be recorded in the audit log. Nothing was changed.' }), 'post', `${X}/revoke`, { file_id: 'f1', permission_id: 'p1' }),
  withCase('revoke: throws', 500, 'internal_error', throws(drive.revokeAccess), 'post', `${X}/revoke`, { file_id: 'f1', permission_id: 'p1' }),
  withCase('bulk revoke: no shares', 400, 'fields_required', none, 'post', `${X}/bulk-revoke`, { shares: [] }),
  withCase('bulk revoke: a share without ids', 400, 'fields_required', none, 'post', `${X}/bulk-revoke`, { shares: [{ file_id: 'f1' }] }),
  withCase('bulk revoke: more than 100', 400, 'too_many_shares', none, 'post', `${X}/bulk-revoke`, { shares: Array.from({ length: 101 }, (_v, i) => ({ file_id: `f${i}`, permission_id: 'p' })) }),
  withCase('bulk revoke: throws', 500, 'internal_error', throws(drive.bulkRevokeAccess), 'post', `${X}/bulk-revoke`, { shares: [{ file_id: 'f1', permission_id: 'p1' }] }),
  withCase('export: Google refuses', 400, 'scan_failed', fails(drive.scanForExternalSharing, { success: false, error: 'x' }), 'post', `${X}/export`, {}),
  withCase('export: throws', 500, 'internal_error', throws(drive.scanForExternalSharing), 'post', `${X}/export`, {}),
  // Relay
  withCase('relay config: no organization', 400, 'no_organization', none, 'get', `${RL}/config`, undefined, 'noorg'),
  withCase('relay config: throws', 500, 'internal_error', throws(relay.loadRelayConfig), 'get', `${RL}/config`),
  withCase('relay config save: not a boolean', 400, 'validation_failed', none, 'put', `${RL}/config`, { relay_enabled: 'yes' }),
  withCase('relay config save: throws', 500, 'internal_error', throws(relay.setRelayConfig), 'put', `${RL}/config`, { relay_enabled: true }),
  withCase('relay rules: no organization', 400, 'no_organization', none, 'get', `${RL}/rules`, undefined, 'noorg'),
  withCase('relay rules: throws', 500, 'internal_error', throws(relay.listRelayRules), 'get', `${RL}/rules`),
  withCase('relay rule: validation', 400, 'validation_failed', none, 'post', `${RL}/rules`, { effect: 'maybe', match_pattern: 'Bad Pattern' }),
  withCase('relay rule: throws', 500, 'internal_error', throws(relay.createRelayRule), 'post', `${RL}/rules`, { effect: 'allow', match_pattern: '*' }),
  withCase('relay rule delete: not found', 404, 'not_found', fails(relay.deleteRelayRule, false), 'delete', `${RL}/rules/r-1`),
  withCase('relay rule delete: throws', 500, 'internal_error', throws(relay.deleteRelayRule), 'delete', `${RL}/rules/r-1`),
];

/**
 * New with the move (list paging): a `limit` outside 1 to 500 or a cursor this
 * server did not issue is 400. Before, these were ignored (200). Kept out of
 * the status table above, which is the same on main.
 */
const PAGING: Case[] = [
  withCase('org units: bad limit', 400, 'invalid_request', none, 'get', `${G}/org-units/org-1?limit=0`),
  withCase('cached users: bad cursor', 400, 'invalid_request', none, 'get', `${G}/cached-users/org-1?cursor=nope`),
  withCase('relay rules: bad limit', 400, 'invalid_request', none, 'get', `${RL}/rules?limit=501`),
];

const ALL = [...REFUSALS, ...SUCCESSES, ...OUTCOMES];

describe('Google routes: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });

  it('export answers a CSV file', async () => {
    const res = await send('post', `${X}/export`, 'admin', {});
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.text).toBe('a,b\n');
  });
});

describe('Google routes: core reply shapes', () => {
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
  });

  it.each(PAGING.map((c) => [c.name, c] as const))('paging: %s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
    expect(res.body.error.code).toBe(c.code);
  });

  it('a server error never sends the caught text', async () => {
    for (const c of OUTCOMES.filter((o) => o.status === 500)) {
      const res = await c.call();
      expect(JSON.stringify(res.body)).not.toContain('does not exist');
    }
  });

  it('validation names the field and the rule, never the value', async () => {
    const res = await send('post', `${G}/setup`, 'admin', { ...SETUP, credentials: { ...SA, private_key: '' } });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Private key is required');
    expect(res.body.error.details).toEqual({ fields: [{ field: 'credentials.private_key', message: 'Private key is required' }] });
  });

  it('a connection test refusal carries the explanation written for people, not the raw cause', async () => {
    gws.testConnection.mockResolvedValue({ success: false, message: 'Delegation is not set up.', error: 'unauthorized_client: Client is unauthorized' });
    const res = await send('post', `${G}/test-connection`, 'admin', { domain: 'example.com' });
    expect(res.body.error.message).toBe('Delegation is not set up.');
    expect(JSON.stringify(res.body)).not.toContain('unauthorized_client');
  });

  it('a connection test success answers the details the screen shows', async () => {
    const res = await send('post', `${G}/test-connection`, 'admin', { domain: 'example.com' });
    expect(res.body).toEqual({ data: { message: 'ok', details: { project_id: 'proj', domain: 'example.com' } } });
  });

  it('sync now: the stats, or 502 sync_failed naming the cause', async () => {
    expect((await send('post', `${G}/sync-now`, 'admin', {})).body).toEqual({ data: { message: 'Sync completed successfully', stats: { total_users: 3 }, not_linked: [] } });
    sched.manualSync.mockResolvedValue({ success: false, message: 'invalid_grant' });
    expect((await send('post', `${G}/sync-now`, 'admin', {})).body).toEqual({ error: { code: 'sync_failed', message: 'invalid_grant' } });
  });

  it('live Google lists page in memory, by cursor', async () => {
    const first = await send('get', `${G}/org-units/org-1?limit=1`, 'admin');
    expect(first.body.data).toEqual([{ path: '/' }]);
    expect(first.body.next_cursor).toEqual(expect.any(String));
    const second = await send('get', `${G}/org-units/org-1?limit=1&cursor=${first.body.next_cursor}`, 'admin');
    expect(second.body).toEqual({ data: [{ path: '/a' }], next_cursor: null });
    for (const [path, rows] of [
      [`${G}/org-units/org-1`, [{ path: '/' }, { path: '/a' }]],
      [`${G}/groups/org-1`, [{ id: 'g1' }]],
      [`${G}/groups/g1/members?organization_id=org-1`, [{ email: 'pat@example.com' }]],
      [`${G}/resources/buildings/org-1`, [{ building_id: 'b1' }]],
      [`${G}/resources/calendars/org-1`, [{ resource_id: 'r1' }]],
    ] as const) {
      expect((await send('get', path, 'admin')).body).toEqual({ data: rows, next_cursor: null });
    }
  });

  it('cached users and relay rules are paged in the query (one more row than the page)', async () => {
    const res = await send('get', `${G}/cached-users/org-1?limit=1`, 'admin');
    expect(sched.getCachedUsers).toHaveBeenCalledWith('org-1', { limit: 2, offset: 0 });
    expect(res.body.data).toEqual([{ id: 'c1' }]);
    expect(res.body.next_cursor).toEqual(expect.any(String));
    await send('get', `${RL}/rules`, 'admin');
    expect(relay.listRelayRules).toHaveBeenCalledWith('org-1', { limit: 101, offset: 0 });
  });

  it('writes answer what changed', async () => {
    expect((await send('post', `${G}/disable/org-1`, 'admin', {})).body).toEqual({ data: { disabled: true } });
    expect((await send('post', `${G}/enable`, 'admin', {})).body).toEqual({ data: { enabled: true, sync_triggered: true } });
    expect((await send('post', `${G}/disconnect/org-1`, 'admin', {})).body.data).toMatchObject({ disconnected: true, cleared_credentials: false });
    expect((await send('post', `${G}/groups`, 'admin', { email: 'new@example.com', name: 'New' })).body)
      .toEqual({ data: { group: { id: 'g9', email: 'new@example.com', helios_group_id: 'g-local' } } });
    expect((await send('post', `${X}/revoke`, 'admin', { file_id: 'f1', permission_id: 'p1' })).body).toEqual({ data: { revoked: true, file_id: 'f1', permission_id: 'p1' } });
    expect((await send('delete', `${RL}/rules/r-1`, 'admin')).body).toEqual({ data: { deleted: true, id: 'r-1' } });
    expect((await send('post', `${RL}/rules`, 'admin', { effect: 'allow', match_pattern: '*' })).body).toEqual({ data: RULE });
  });

  it.each([[false, 'syncing'], [true, 'pending']])('setup and enable say whether a sync was started: sync settings need saving again = %s', async (needSaving, moduleState) => {
    query.mockImplementation(async (sql: string) => (needSaving && /FROM organization_settings/.test(sql) ? { rows: [{ value: '{}' }] } : /FROM organization_settings/.test(sql) ? { rows: [] } : answer(sql)));
    expect((await send('post', `${G}/setup`, 'admin', SETUP)).body.data.sync_triggered).toBe(!needSaving);
    expect((await send('post', `${G}/enable`, 'admin', {})).body.data.sync_triggered).toBe(!needSaving);
    expect(gws.markModuleEnabled.mock.calls.at(-1)[2]).toBe(moduleState);
  });

  it('a sync Helios refused answers 409 with its reason, one the platform refused 502', async () => {
    sched.manualSync.mockResolvedValueOnce({ success: false, code: 'sync_settings_need_saving', message: 'Save them again' });
    const refused = await send('post', `${G}/sync-now`, 'admin', {});
    expect([refused.status, refused.body.error]).toEqual([409, { code: 'sync_settings_need_saving', message: 'Save them again' }]);
    sched.manualSync.mockResolvedValueOnce({ success: false, message: 'Google said no' });
    const failed = await send('post', `${G}/sync-now`, 'admin', {});
    expect([failed.status, failed.body.error.code]).toEqual([502, 'sync_failed']);
  });

  it('create user answers the new account, never the temporary password', async () => {
    const res = await send('post', `${G}/users`, 'admin', { email: 'Pat@example.com', first_name: 'Pat', last_name: 'Lee' });
    expect(res.body).toEqual({ data: { google_workspace_id: 'gu9', email: 'Pat@example.com', first_name: 'Pat', last_name: 'Lee', linked_to_person: false } });
    expect(gws.createUser.mock.calls[0][1].password).toEqual(expect.any(String));
    expect(JSON.stringify(res.body)).not.toContain(gws.createUser.mock.calls[0][1].password);
  });

  it('module status keeps its fields inside data and never the key', async () => {
    const res = await send('get', `${G}/module-status/org-1`, 'admin');
    expect(res.body.data).toMatchObject({ is_enabled: true, has_credentials: true, platform_account_count: 4 });
    expect(res.body.data.configuration).toMatchObject({ domain: 'example.com', project_id: 'proj', client_email: 'sa@proj.iam.example' });
    expect(JSON.stringify(res.body)).not.toContain('service_account_key');
  });

  it('risk list keeps saying when the scan stopped short', async () => {
    const res = await send('get', `${X}/risk/high`, 'admin');
    expect(res.body).toEqual({ data: { shares: [{ file_id: 'f1' }], truncated: true, accounts_not_scanned: [] } });
  });

  it('bulk revoke: always 200, `succeeded` false when one failed', async () => {
    const res = await send('post', `${X}/bulk-revoke`, 'admin', { shares: [{ file_id: 'f1', permission_id: 'p1' }, { file_id: 'f2', permission_id: 'p2' }] });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ succeeded: false, success_count: 1, failure_count: 1 });
  });

  it('relay validation names each field', async () => {
    const res = await send('post', `${RL}/rules`, 'admin', { effect: 'maybe', match_pattern: '' });
    expect(res.body.error.details.fields.map((f: any) => f.field)).toEqual(['effect', 'match_pattern']);
  });

  it('sign-in upload answers the view and the warning; the client secret is never in it', async () => {
    saveClientFile.mockResolvedValue({ warning: 'Add the redirect URI.', clientId: 'cid' });
    const res = await send('put', S, 'admin', { file: '{"web":{"client_secret":"shh-value"}}' });
    expect(res.body).toEqual({ data: { on: true, source: 'settings', warning: 'Add the redirect URI.' } });
    expect(JSON.stringify(res.body)).not.toContain('shh-value');
  });
});

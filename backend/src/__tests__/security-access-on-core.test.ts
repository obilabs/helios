/**
 * Security (/api/v1/organization/security), security events
 * (/api/v1/organization/security-events), modules (/api/v1/modules), MCP
 * (/api/v1/mcp), Mail Search (/api/v1/email-security) and help
 * (/api/v1/help) answer core's reply shapes (7c-7b): `{ data }`,
 * `{ data, next_cursor }` and `{ error: { code, message, details? } }`, with
 * the statuses they had.
 *
 * The services, the database, the session check, the audit log and the
 * knowledge base are mocked; the routers, `requirePermission`, `sessionHolds`
 * and the reply helpers are real. The status table pins every status the old
 * bodies had, so it passes before and after the move; the body assertions are
 * the move. The statuses that change are kept out of the table, each in its
 * own block: a path id that is not a UUID (400 `invalid_id`; was 500, or 404
 * on Mail Search), and a `limit` or cursor a list cannot use (400; was
 * ignored).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

// Built at run time so no fixture looks like real data.
const DB_TEXT = ['relation', '"security_events"', 'does not exist'].join(' ');
const UUID_TEXT = ['invalid input syntax for type uuid:', '"nope"'].join(' ');
const GOOGLE_TEXT = ['Request had insufficient', 'authentication scopes'].join(' ');
const KEY_TEXT = ['-----BEGIN', 'PRIVATE KEY-----', 'abc'].join(' ');
const CAUGHT = [DB_TEXT, UUID_TEXT, GOOGLE_TEXT, KEY_TEXT];

const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const isUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
/** Postgres refuses a non-UUID for a uuid column. */
const uuidColumn = (id: unknown) => { if (!isUuid(id)) throw new Error(UUID_TEXT); };

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const oauth: Record<string, any> = {};
for (const m of ['get2FAStatus', 'getUnified2FAStatus', 'getUserUnified2FAStatus', 'getUserSecurity', 'getConnectedApps', 'getAppUsers',
  'revokeAppFromAll', 'isGoogleConnected', 'syncAllTokens', 'getUserTokens', 'revokeToken', 'getUserPasskeys']) oauth[m] = fn();
const appAccess: Record<string, any> = {};
for (const m of ['loadEvents', 'loadPullState', 'loadDenyGroups', 'loadPolicyState', 'loadOrgUnitTree', 'pull']) appAccess[m] = fn();
const audit = { log: fn(), logRequired: fn() };
const workspace = { testConnectionWithDelegation: fn() };
const workspaceSync = { performFullSync: fn() };
const credentials = { encodeServiceAccountKey: fn(), decodeServiceAccountKey: fn() };
const forgetDomains = fn();
const callApi = fn();
const mail: Record<string, any> = {};
for (const m of ['status', 'list', 'search', 'get', 'trash', 'restore']) mail[m] = fn();
const knowledge = { searchKnowledge: fn(), getKnowledgeById: fn(), loadKnowledgeBase: fn() };
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };

class MailSearchError extends Error {
  constructor(public readonly code: 'invalid' | 'not_connected' | 'scope_not_granted' | 'not_found' | 'audit_failed', message: string) {
    super(message);
  }
}

/** The database: answers by statement; `dbFails` names a statement that throws. */
const dbState = { failOn: null as RegExp | null, moduleEnabled: false, moduleFound: true, credentials: true };
const MODULE = { id: ID, slug: 'google_workspace', name: 'Google Workspace', description: 'd', version: '1', icon: 'i',
  is_available: true, is_enabled: true, config: { admin_email: 'admin@example.com' }, enabled_at: null as string | null };
const EVENT = { id: ID, event_type: 'login', severity: 'warning', title: 'T', description: 'D', acknowledged: false, created_at: '2026-12-01T00:00:00.000Z' };
const GW_USER = { id: ID, email: 'a@example.com', full_name: 'A' };
const query = jest.fn(async (text: string, params: unknown[] = []): Promise<{ rows: any[]; rowCount?: number }> => {
  if (dbState.failOn?.test(text)) throw new Error(DB_TEXT);
  if (/FROM modules m[\s\S]*WHERE m\.is_available/.test(text)) return { rows: [MODULE, { ...MODULE, id: ID2, slug: 'microsoft_365', is_enabled: false }] };
  if (/WHERE m\.id = \$2/.test(text)) { uuidColumn(params[1]); return { rows: dbState.moduleFound ? [MODULE] : [] }; }
  if (/WHERE m\.slug = \$2/.test(text)) return { rows: dbState.moduleFound ? [{ id: ID, slug: 'google_workspace', name: 'Google Workspace', is_enabled: dbState.moduleEnabled }] : [] };
  if (/COUNT\(\*\) as count FROM (gw_synced_users|gw_groups)/.test(text)) return { rows: [{ count: '3' }] };
  if (/SELECT \* FROM gw_credentials/.test(text)) return { rows: dbState.credentials ? [{ domain: 'example.com', admin_email: 'admin@example.com', service_account_key: 'enc' }] : [] };
  if (/SELECT id FROM modules WHERE slug/.test(text)) return { rows: [{ id: ID }] };
  if (/FROM gw_synced_users\s+WHERE organization_id = \$1/.test(text)) return { rows: [GW_USER, { ...GW_USER, id: ID2 }] };
  if (/FROM security_events/.test(text)) return { rows: [EVENT, { ...EVENT, id: ID2 }] };
  if (/UPDATE security_events/.test(text)) { uuidColumn(params[2]); return { rows: [] }; }
  return { rows: [] };
});

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'] },
  reader: { userId: 'u-reader', email: 'reader@example.com', organizationId: 'org-1',
    permissions: ['security:read', 'people:read', 'mail_messages:read', 'ai:write'] },
  member: { userId: 'u-member', email: 'member@example.com', organizationId: 'org-1', permissions: [] },
};
const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

const specState = { throws: false };
const PATHS = { '/organization/departments': { get: { operationId: 'listDepartments', summary: 'List departments', tags: ['Departments'], responses: {} } } };

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/oauth-token-sync.service.js', () => ({ oauthTokenSyncService: oauth }));
jest.unstable_mockModule('../services/app-access-activity-sync.service.js', () => ({ appAccessActivitySync: appAccess }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: audit,
  AuditActions: { SECURITY_BULK_REVOKE_REQUESTED: 'r1', SECURITY_BULK_REVOKE: 'r2', SECURITY_TOKEN_REVOKE_REQUESTED: 't1', SECURITY_TOKEN_REVOKE: 't2' },
}));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: workspace }));
jest.unstable_mockModule('../services/google-workspace-sync.service.js', () => ({ googleWorkspaceSyncService: workspaceSync }));
jest.unstable_mockModule('../services/gw-credentials.js', () => credentials);
jest.unstable_mockModule('../lib/google-delegation-subject.js', () => ({ forgetAllowedImpersonationDomains: forgetDomains }));
jest.unstable_mockModule('../config/swagger.js', () => ({
  swaggerSpec: {
    openapi: '3.0.0',
    info: { title: 't', version: '1' },
    get paths() { if (specState.throws) throw new Error(DB_TEXT); return PATHS; },
  },
}));
jest.unstable_mockModule('../lib/in-process-request.js', () => ({ callApiAsCaller: callApi }));
jest.unstable_mockModule('../services/mail-search.service.js', () => ({ mailSearchService: mail, MailSearchError }));
jest.unstable_mockModule('../knowledge/search.js', () => ({ searchKnowledge: knowledge.searchKnowledge, getKnowledgeById: knowledge.getKnowledgeById }));
jest.unstable_mockModule('../knowledge/index.js', () => ({ loadKnowledgeBase: knowledge.loadKnowledgeBase }));

const { default: securityRoutes } = await import('../routes/security.routes.js');
const { default: eventRoutes } = await import('../routes/security-events.routes.js');
const { default: moduleRoutes } = await import('../routes/modules.routes.js');
const { default: mcpRoutes } = await import('../routes/mcp.routes.js');
const { default: mailRoutes } = await import('../routes/email-security.routes.js');
const { default: helpRoutes } = await import('../routes/help.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  // As api-mount, each at its own path (security-events before security).
  a.use('/api/v1/organization/security-events', eventRoutes);
  a.use('/api/v1/organization/security', securityRoutes);
  a.use('/api/v1/email-security', mailRoutes);
  a.use('/api/v1/modules', moduleRoutes);
  a.use('/api/v1/mcp', mcpRoutes);
  a.use('/api/v1/help', helpRoutes);
  return a;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const APP = { id: ID, clientId: 'cid-1', displayName: 'App', scopes: ['s'], riskLevel: 'high', userCount: 2, firstSeenAt: 'f', lastSeenAt: 'l' };
const TOKEN = { id: ID, clientId: 'cid-1', displayName: 'App', scopes: ['s'], nativeApp: false, lastTimeUsed: null as string | null, syncedAt: 's' };
const TOKEN_REPLY = { id: ID, client_id: 'cid-1', display_name: 'App', scopes: ['s'], native_app: false, last_time_used: null as string | null, synced_at: 's' };
const UNIFIED = { email: 'a@example.com', sources: [{ source: 'helios', is_enrolled: true, is_enforced: false, updated_at: null as string | null }], any_enrolled: true, all_enrolled: true };
const SA = { type: 'service_account', project_id: 'p', private_key_id: 'k', private_key: KEY_TEXT, client_email: 'sa@p.iam',
  client_id: '1', auth_uri: 'a', token_uri: 't' };
const JOB = { id: ID, status: 'done', match_count: 1 };
const ARTICLE = { id: 'guide-x', title: 'Guide', type: 'guide', category: 'setup', summary: 's', content: 'c', keywords: ['users'],
  subcategory: null as string | null, examples: [] as string[], relatedIds: [] as string[] };

let toolName = '';

beforeEach(() => {
  for (const f of [...Object.values(oauth), ...Object.values(appAccess), audit.log, audit.logRequired, workspace.testConnectionWithDelegation,
    workspaceSync.performFullSync, credentials.encodeServiceAccountKey, credentials.decodeServiceAccountKey, forgetDomains, callApi,
    ...Object.values(mail), ...Object.values(knowledge), ...Object.values(logged)]) f.mockReset();
  query.mockClear();
  Object.assign(dbState, { failOn: null, moduleEnabled: false, moduleFound: true, credentials: true });
  specState.throws = false;

  oauth.get2FAStatus.mockResolvedValue({ summary: { total: 2, enrolled: 1, not_enrolled: 1, percentage: 50 },
    users: [{ email: 'a@example.com', is_enrolled_2sv: true }, { email: 'b@example.com', is_enrolled_2sv: false }] });
  oauth.getUnified2FAStatus.mockResolvedValue({ summary: { total: 1 }, users: [] });
  oauth.getUserUnified2FAStatus.mockResolvedValue(UNIFIED);
  oauth.getUserSecurity.mockResolvedValue({ two_factor: { is_enrolled: true, is_enforced: false }, tokens: [TOKEN] });
  oauth.getUserPasskeys.mockResolvedValue({ count: 0, devices: [] });
  oauth.getConnectedApps.mockResolvedValue({ apps: [APP, { ...APP, id: ID2, clientId: 'cid-2' }], total: 2, totalGrants: 4 });
  oauth.getAppUsers.mockResolvedValue([{ email: 'a@example.com', scopes: [], synced_at: 's' }]);
  oauth.revokeAppFromAll.mockResolvedValue({ success: true, revokedCount: 2, failedCount: 0, failedUsers: [], errors: [], cleanupErrors: [] });
  oauth.isGoogleConnected.mockResolvedValue(true);
  oauth.syncAllTokens.mockResolvedValue({ success: true, appsFound: 2, tokensProcessed: 3, usersProcessed: 2, errors: 0 });
  oauth.getUserTokens.mockResolvedValue([TOKEN]);
  oauth.revokeToken.mockResolvedValue({ success: true });
  appAccess.loadEvents.mockResolvedValue([]);
  appAccess.loadPullState.mockResolvedValue({ last_success_at: null, last_attempt_at: null, last_error: null, covered_from: null, truncated: false });
  appAccess.loadDenyGroups.mockResolvedValue([]);
  appAccess.loadPolicyState.mockResolvedValue({ lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastErrorKind: null, policies: null, truncated: false });
  appAccess.loadOrgUnitTree.mockResolvedValue(null);
  appAccess.pull.mockResolvedValue({ success: true, fetched: 3, stored: 1, truncated: false, window: {} });
  audit.log.mockResolvedValue('a');
  audit.logRequired.mockResolvedValue('a');
  workspace.testConnectionWithDelegation.mockResolvedValue({ success: true, message: 'ok', details: { project_id: 'p', client_email: 'sa@p.iam', domain: 'example.com' } });
  workspaceSync.performFullSync.mockResolvedValue({ success: true, platform_accounts_created: 1, platform_accounts_updated: 2, platform_accounts_removed: 0, groups_created: 0, groups_updated: 0,
    org_units_created: 0, platform_account_count: 3, group_count: 0 });
  credentials.encodeServiceAccountKey.mockReturnValue('enc');
  credentials.decodeServiceAccountKey.mockReturnValue(SA);
  callApi.mockResolvedValue({ status: 200, body: { data: [{ id: 'd1' }], next_cursor: null } });
  mail.status.mockResolvedValue({ connected: true, scope_granted: true, scope: 's' });
  mail.list.mockResolvedValue([JOB, { ...JOB, id: ID2 }]);
  mail.search.mockResolvedValue({ job: JOB, matches: [] });
  mail.get.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return { job: JOB, matches: [] as unknown[] }; });
  mail.trash.mockResolvedValue({ moved: 1, failed: [], job: JOB, matches: [] });
  mail.restore.mockResolvedValue({ moved: 1, failed: [], job: JOB, matches: [] });
  knowledge.searchKnowledge.mockReturnValue({ results: [{ entry: ARTICLE, score: 1, matchedOn: ['title'] }], totalFound: 1 });
  knowledge.getKnowledgeById.mockReturnValue(ARTICLE);
  knowledge.loadKnowledgeBase.mockReturnValue([ARTICLE]);
});

const send = (verb: string, path: string, as?: string, body?: object) => {
  let r = (request(app()) as any)[verb](path);
  if (as) r = r.set('x-as', as);
  if (body) r = r.send(body);
  return r as request.Test;
};

/** The MCP tool for the departments list, by its generated name. */
async function departmentsTool(): Promise<string> {
  if (toolName) return toolName;
  const list = await send('get', '/api/v1/mcp/tools', 'admin');
  const rows: Array<{ name: string }> = Array.isArray(list.body.data) ? list.body.data : list.body.data.tools;
  toolName = rows.map((t) => t.name).find((n) => /department/i.test(n)) ?? 'none';
  return toolName;
}

interface Case { name: string; status: number; code?: string; call: () => PromiseLike<request.Response> }

const S = '/api/v1/organization/security';
const E = '/api/v1/organization/security-events';
const M = '/api/v1/modules';
const P = '/api/v1/mcp';
const X = '/api/v1/email-security';
const H = '/api/v1/help';
const SCHEMA = `${P}/resources/${encodeURIComponent('helios://api-schema')}`;
const TOOL = `${P}/tools/listDepartments`;

/** [verb, path, permission ('' = a session only, '-' = none), body, status for a good admin call] for every moved route. */
type Route = [string, string, string, object?, number?];
const ROUTES: Route[] = [
  // security (13)
  ['get', `${S}/2fa-status`, 'security:read'],
  ['get', `${S}/unified-2fa`, 'security:read'],
  ['get', `${S}/unified-2fa/a@example.com`, 'security:read'],
  ['get', `${S}/2fa-status/a@example.com`, 'security:read'],
  ['get', `${S}/oauth-apps`, 'security:read'],
  ['get', `${S}/oauth-apps/cid-1/users`, 'security:read'],
  ['delete', `${S}/oauth-apps/cid-1`, 'security:write'],
  ['post', `${S}/oauth-apps/sync`, 'security:write'],
  ['get', `${S}/app-access/summary`, 'security:read'],
  ['post', `${S}/app-access/sync`, 'security:write'],
  ['get', `${S}/users/a@example.com/oauth-tokens`, ''],
  ['delete', `${S}/users/a@example.com/oauth-tokens/cid-1`, 'security:write'],
  ['get', `${S}/users/a@example.com/security`, ''],
  // security events (2)
  ['get', E, 'security:read'],
  ['patch', `${E}/${ID}/acknowledge`, 'security:write', { note: 'seen' }],
  // modules (8)
  ['get', M, ''],
  ['get', `${M}/${ID}`, ''],
  ['post', `${M}/google_workspace/enable`, 'admin:full', {}],
  ['post', `${M}/google_workspace/disable`, 'admin:full', {}],
  ['post', `${M}/google-workspace/test`, 'admin:full', { service_account: SA, admin_email: 'admin@example.com', domain: 'example.com' }],
  ['post', `${M}/google-workspace/configure`, 'admin:full', { service_account: SA, admin_email: 'admin@example.com', domain: 'example.com' }],
  ['post', `${M}/google-workspace/sync`, 'sync:write'],
  ['get', `${M}/google-workspace/users`, 'people:read'],
  // mcp (5)
  ['get', `${P}/info`, 'ai:write'],
  ['get', `${P}/tools`, 'ai:write'],
  ['post', TOOL, 'admin:full', {}],
  ['get', `${P}/resources`, 'ai:write'],
  ['get', SCHEMA, 'ai:write'],
  // Mail Search (6)
  ['get', `${X}/status`, 'mail_messages:read'],
  ['get', `${X}/searches`, 'mail_messages:read'],
  ['post', `${X}/searches`, 'mail_messages:read', { search_by: 'sender', value: 'x@example.com' }],
  ['get', `${X}/searches/${ID}`, 'mail_messages:read'],
  ['post', `${X}/searches/${ID}/trash`, 'mail_messages:delete', { match_ids: [ID], reason: 'phish' }],
  ['post', `${X}/searches/${ID}/restore`, 'mail_messages:delete', { match_ids: [ID], reason: 'oops' }],
  // help (4), open to anyone
  ['get', `${H}/context/users`, '-'],
  ['get', `${H}/search?q=users`, '-'],
  ['get', `${H}/article/guide-x`, '-'],
  ['get', `${H}/quick-tips/users`, '-'],
];

const READER_HOLDS = new Set(SESSIONS.reader.permissions);

/** The MCP tool route is addressed by the tool's generated name. */
const at = async (path: string) => (path === TOOL ? `${P}/tools/${await departmentsTool()}` : path);
/** What a route needs to succeed: disabling needs the module on. */
const READY: Record<string, () => void> = { [`${M}/google_workspace/disable`]: () => { dbState.moduleEnabled = true; } };
const call = (verb: string, path: string, as?: string, body?: object) => async () => {
  READY[path]?.();
  return send(verb, await at(path), as, body);
};

/** No session: 401. A member holds no permission: 403. A reader is refused what it does not hold. */
const REFUSALS: Case[] = ROUTES.filter(([, , perm]) => perm !== '-').flatMap(([verb, path, perm, body]) => [
  { name: `${verb} ${path}: no session`, status: 401, code: 'unauthorized', call: call(verb, path, undefined, body) },
  ...(perm
    ? [{ name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: call(verb, path, 'member', body) }]
    : []),
  ...(perm && !READER_HOLDS.has(perm)
    ? [{ name: `${verb} ${path}: reader`, status: 403, code: 'forbidden', call: call(verb, path, 'reader', body) }]
    : []),
]);

const SUCCESSES: Case[] = [
  ...ROUTES.map(([verb, path, , body, status]) => ({
    name: `${verb} ${path}: admin`, status: status ?? 200, call: call(verb, path, 'admin', body),
  })),
  ...ROUTES.filter(([, , perm]) => perm === '' || READER_HOLDS.has(perm)).map(([verb, path, , body]) => ({
    name: `${verb} ${path}: reader`, status: 200, call: call(verb, path, 'reader', body),
  })),
  ...ROUTES.filter(([, , perm]) => perm === '-').map(([verb, path, , body]) => ({
    name: `${verb} ${path}: no session (help is open)`, status: 200, call: call(verb, path, undefined, body),
  })),
  // A person reads their own security details without security:read; modules are read by any session.
  { name: 'own tokens: member', status: 200, call: call('get', `${S}/users/member@example.com/oauth-tokens`, 'member') },
  { name: 'own security: member', status: 200, call: call('get', `${S}/users/Member@Example.com/security`, 'member') },
  { name: 'modules: member', status: 200, call: call('get', M, 'member') },
  { name: 'one module: member', status: 200, call: call('get', `${M}/${ID}`, 'member') },
];

const none = (): void => undefined;
const resolves = (f: any, value: any) => (): void => { f.mockResolvedValue(value); };
const returns = (f: any, value: any) => (): void => { f.mockReturnValue(value); };
const throws = (f: any, text = DB_TEXT) => (): void => { f.mockRejectedValue(new Error(text)); };
const throwsSync = (f: any, text = DB_TEXT) => (): void => { f.mockImplementation(() => { throw new Error(text); }); };
const dbFails = (re: RegExp) => (): void => { dbState.failOn = re; };
const mailRefuses = (f: any, code: any, message: string) => (): void => { f.mockRejectedValue(new MailSearchError(code, message)); };
const withCase = (name: string, status: number, code: string, setup: () => void, verb: string, path: string, body?: object, as = 'admin'): Case =>
  ({ name, status, code, call: async () => { setup(); return send(verb, await at(path), as, body); } });

const GOOD_GW = { service_account: SA, admin_email: 'admin@example.com', domain: 'example.com' };

const OUTCOMES: Case[] = [
  // Security
  withCase('2fa: throws', 500, 'internal_error', throws(oauth.get2FAStatus), 'get', `${S}/2fa-status`),
  withCase('unified 2fa: throws', 500, 'internal_error', throws(oauth.getUnified2FAStatus), 'get', `${S}/unified-2fa`),
  withCase('person unified 2fa: none', 404, 'not_found', resolves(oauth.getUserUnified2FAStatus, null), 'get', `${S}/unified-2fa/a@example.com`),
  withCase('person unified 2fa: throws', 500, 'internal_error', throws(oauth.getUserUnified2FAStatus), 'get', `${S}/unified-2fa/a@example.com`),
  withCase('person 2fa: none', 404, 'not_found', resolves(oauth.getUserSecurity, null), 'get', `${S}/2fa-status/a@example.com`),
  withCase('person 2fa: throws', 500, 'internal_error', throws(oauth.getUserSecurity), 'get', `${S}/2fa-status/a@example.com`),
  withCase('apps: throws', 500, 'internal_error', throws(oauth.getConnectedApps), 'get', `${S}/oauth-apps`),
  withCase('app users: throws', 500, 'internal_error', throws(oauth.getAppUsers), 'get', `${S}/oauth-apps/cid-1/users`),
  withCase('revoke app: not recorded', 500, 'audit_failed', throws(audit.logRequired), 'delete', `${S}/oauth-apps/cid-1`),
  withCase('revoke app: partial (still 200)', 200, '', resolves(oauth.revokeAppFromAll, { success: false, revokedCount: 1, failedCount: 1,
    failedUsers: ['b@example.com'], errors: [`b@example.com: ${GOOGLE_TEXT}`], cleanupErrors: [] }), 'delete', `${S}/oauth-apps/cid-1`),
  withCase('revoke app: throws', 500, 'internal_error', throws(oauth.revokeAppFromAll), 'delete', `${S}/oauth-apps/cid-1`),
  withCase('token sync: not connected', 409, 'not_configured', resolves(oauth.isGoogleConnected, false), 'post', `${S}/oauth-apps/sync`),
  withCase('token sync: throws', 500, 'internal_error', throws(oauth.syncAllTokens, GOOGLE_TEXT), 'post', `${S}/oauth-apps/sync`),
  withCase('register: throws', 500, 'internal_error', throws(appAccess.loadEvents), 'get', `${S}/app-access/summary`),
  withCase('register pull: failed (still 200)', 200, '', resolves(appAccess.pull, { success: false, fetched: 0, stored: 0, truncated: false, error: 'x' }),
    'post', `${S}/app-access/sync`),
  withCase('register pull: throws', 500, 'internal_error', throws(appAccess.pull), 'post', `${S}/app-access/sync`),
  withCase('tokens: another person, member', 403, 'forbidden', none, 'get', `${S}/users/a@example.com/oauth-tokens`, undefined, 'member'),
  withCase('tokens: throws', 500, 'internal_error', throws(oauth.getUserTokens), 'get', `${S}/users/a@example.com/oauth-tokens`),
  withCase('revoke token: not recorded', 500, 'audit_failed', throws(audit.logRequired), 'delete', `${S}/users/a@example.com/oauth-tokens/cid-1`),
  withCase('revoke token: Google refused', 500, 'revoke_failed', resolves(oauth.revokeToken, { success: false, error: GOOGLE_TEXT }),
    'delete', `${S}/users/a@example.com/oauth-tokens/cid-1`),
  withCase('revoke token: throws', 500, 'internal_error', throws(oauth.revokeToken), 'delete', `${S}/users/a@example.com/oauth-tokens/cid-1`),
  withCase('security: another person, member', 403, 'forbidden', none, 'get', `${S}/users/a@example.com/security`, undefined, 'member'),
  withCase('security: none', 404, 'not_found', () => { oauth.getUserUnified2FAStatus.mockResolvedValue(null); oauth.getUserSecurity.mockResolvedValue(null); },
    'get', `${S}/users/a@example.com/security`),
  withCase('security: throws', 500, 'internal_error', throws(oauth.getUserPasskeys), 'get', `${S}/users/a@example.com/security`),
  // Security events
  withCase('events: throws', 500, 'internal_error', dbFails(/FROM security_events/), 'get', E),
  withCase('acknowledge: throws', 500, 'internal_error', dbFails(/UPDATE security_events/), 'patch', `${E}/${ID}/acknowledge`, {}),
  // Modules
  withCase('modules: throws', 500, 'internal_error', dbFails(/WHERE m\.is_available/), 'get', M),
  withCase('module: not found', 404, 'not_found', () => { dbState.moduleFound = false; }, 'get', `${M}/${ID}`),
  withCase('module: throws', 500, 'internal_error', dbFails(/WHERE m\.id = \$2/), 'get', `${M}/${ID}`),
  withCase('enable: not found', 404, 'not_found', () => { dbState.moduleFound = false; }, 'post', `${M}/nope/enable`, {}),
  withCase('enable: already on', 400, 'already_enabled', () => { dbState.moduleEnabled = true; }, 'post', `${M}/google_workspace/enable`, {}),
  withCase('enable: throws', 500, 'internal_error', dbFails(/INSERT INTO organization_modules/), 'post', `${M}/google_workspace/enable`, {}),
  withCase('disable: not found', 404, 'not_found', () => { dbState.moduleFound = false; }, 'post', `${M}/nope/disable`, {}),
  withCase('disable: already off', 400, 'already_disabled', () => { dbState.moduleEnabled = false; }, 'post', `${M}/google_workspace/disable`, {}),
  withCase('disable: throws', 500, 'internal_error', () => { dbState.moduleEnabled = true; dbState.failOn = /UPDATE organization_modules/; },
    'post', `${M}/google_workspace/disable`, {}),
  withCase('test: missing', 400, 'validation_failed', none, 'post', `${M}/google-workspace/test`, { admin_email: 'a' }),
  withCase('test: service account incomplete', 400, 'validation_failed', none, 'post', `${M}/google-workspace/test`,
    { ...GOOD_GW, service_account: { ...SA, client_email: '' } }),
  withCase('test: Google refused', 400, 'connection_failed', resolves(workspace.testConnectionWithDelegation,
    { success: false, message: 'Domain-wide delegation is not set up.', error: GOOGLE_TEXT }), 'post', `${M}/google-workspace/test`, GOOD_GW),
  withCase('test: throws', 500, 'internal_error', throws(workspace.testConnectionWithDelegation, KEY_TEXT), 'post', `${M}/google-workspace/test`, GOOD_GW),
  withCase('configure: missing', 400, 'validation_failed', none, 'post', `${M}/google-workspace/configure`, { domain: 'x' }),
  withCase('configure: throws', 500, 'internal_error', dbFails(/INSERT INTO gw_credentials/), 'post', `${M}/google-workspace/configure`, GOOD_GW),
  withCase('sync: not configured', 400, 'not_configured', () => { dbState.credentials = false; }, 'post', `${M}/google-workspace/sync`),
  withCase('sync: did not finish (still 200)', 200, '', resolves(workspaceSync.performFullSync, { success: false, platform_accounts_created: 0, error: GOOGLE_TEXT }),
    'post', `${M}/google-workspace/sync`),
  withCase('sync: throws', 500, 'internal_error', throws(workspaceSync.performFullSync, GOOGLE_TEXT), 'post', `${M}/google-workspace/sync`),
  withCase('synced users: throws', 500, 'internal_error', dbFails(/FROM gw_synced_users\s+WHERE organization_id = \$1/), 'get', `${M}/google-workspace/users`),
  // MCP
  withCase('info: throws', 500, 'internal_error', () => { specState.throws = true; }, 'get', `${P}/info`),
  withCase('tools: throws', 500, 'internal_error', () => { specState.throws = true; }, 'get', `${P}/tools`),
  withCase('tool: none by that name', 404, 'not_found', none, 'post', `${P}/tools/helios_nothing`, {}),
  withCase('tool: the API refused (400, as before)', 400, 'tool_failed', resolves(callApi, { status: 403, body: { error: { code: 'forbidden', message: 'Not allowed.' } } }),
    'post', TOOL, {}),
  withCase('tool: the call threw (400, as before)', 400, 'tool_failed', throws(callApi), 'post', TOOL, {}),
  withCase('resource: none by that name', 404, 'not_found', none, 'get', `${P}/resources/${encodeURIComponent('helios://nope')}`),
  withCase('resource: refused as by the API', 403, 'forbidden', resolves(callApi, { status: 403, body: { error: { code: 'forbidden', message: 'Not allowed.' } } }),
    'get', `${P}/resources/${encodeURIComponent('helios://users')}`),
  withCase('resource: throws', 500, 'internal_error', throws(callApi), 'get', `${P}/resources/${encodeURIComponent('helios://users')}`),
  // Mail Search
  withCase('mail status: throws', 500, 'internal_error', throws(mail.status), 'get', `${X}/status`),
  withCase('mail searches: throws', 500, 'internal_error', throws(mail.list), 'get', `${X}/searches`),
  withCase('mail search: invalid', 400, 'invalid', mailRefuses(mail.search, 'invalid', 'Too short.'), 'post', `${X}/searches`, {}),
  withCase('mail search: not connected', 409, 'not_connected', mailRefuses(mail.search, 'not_connected', 'Connect Google.'), 'post', `${X}/searches`, {}),
  withCase('mail search: scope', 409, 'scope_not_granted', mailRefuses(mail.search, 'scope_not_granted', 'Grant it.'), 'post', `${X}/searches`, {}),
  withCase('mail search: not recorded', 503, 'audit_failed', mailRefuses(mail.search, 'audit_failed', 'Not recorded.'), 'post', `${X}/searches`, {}),
  withCase('mail search: throws', 500, 'internal_error', throws(mail.search, GOOGLE_TEXT), 'post', `${X}/searches`, {}),
  withCase('mail job: not found', 404, 'not_found', mailRefuses(mail.get, 'not_found', 'That search was not found.'), 'get', `${X}/searches/${ID}`),
  withCase('mail job: throws', 500, 'internal_error', throws(mail.get), 'get', `${X}/searches/${ID}`),
  withCase('mail trash: invalid', 400, 'invalid', mailRefuses(mail.trash, 'invalid', 'Say why.'), 'post', `${X}/searches/${ID}/trash`, {}),
  withCase('mail trash: throws', 500, 'internal_error', throws(mail.trash, GOOGLE_TEXT), 'post', `${X}/searches/${ID}/trash`, {}),
  withCase('mail restore: throws', 500, 'internal_error', throws(mail.restore, GOOGLE_TEXT), 'post', `${X}/searches/${ID}/restore`, {}),
  // Help
  withCase('help context: throws', 500, 'internal_error', throwsSync(knowledge.searchKnowledge), 'get', `${H}/context/users`),
  withCase('help search: no q', 400, 'invalid_request', none, 'get', `${H}/search`),
  withCase('help search: throws', 500, 'internal_error', throwsSync(knowledge.searchKnowledge), 'get', `${H}/search?q=x`),
  withCase('help article: none', 404, 'not_found', returns(knowledge.getKnowledgeById, undefined), 'get', `${H}/article/nope`),
  withCase('help article: throws', 500, 'internal_error', throwsSync(knowledge.getKnowledgeById), 'get', `${H}/article/x`),
  withCase('help tips: throws', 500, 'internal_error', throwsSync(knowledge.loadKnowledgeBase), 'get', `${H}/quick-tips/users`),
];

/**
 * The statuses this move changes for an id in the path that is not a UUID:
 * now 400 `invalid_id` before any query. `main` is the status before: 500
 * where Postgres refused it, 404 where Mail Search checked it itself.
 */
const NOT_UUID: Array<Case & { main: number }> = ([
  ['patch', `${E}/nope/acknowledge`, {}, 500],
  ['get', `${M}/nope`, undefined, 500],
  ['get', `${X}/searches/nope`, undefined, 404],
  ['post', `${X}/searches/nope/trash`, { match_ids: [ID], reason: 'x' }, 404],
  ['post', `${X}/searches/nope/restore`, { match_ids: [ID], reason: 'x' }, 404],
] as Array<[string, string, object | undefined, number]>).map(([verb, path, body, main]) => ({
  name: `${verb} ${path}`, status: 400, code: 'invalid_id', main, call: call(verb, path, 'admin', body),
}));

/** Every list, for the paging cases. */
const LISTS = [`${S}/oauth-apps`, `${S}/oauth-apps/cid-1/users`, `${S}/users/a@example.com/oauth-tokens`, E, M,
  `${M}/google-workspace/users`, `${P}/tools`, `${X}/searches`];

/** New with the move: before, a `limit` or cursor these could not use was ignored (200), or a 500. Kept out of the status table. */
const PAGING: Case[] = LISTS.flatMap((path) => [
  withCase(`${path}: bad limit`, 400, 'invalid_request', none, 'get', `${path}?limit=0`),
  withCase(`${path}: bad cursor`, 400, 'invalid_request', none, 'get', `${path}?cursor=nope`),
]);

const ALL = [...REFUSALS, ...SUCCESSES, ...OUTCOMES];

describe('security, security events, modules, MCP, Mail Search and help routes: statuses (the same before and after the move)', () => {
  it('covers every handler of the six routers', () => {
    expect(new Set(ROUTES.map(([verb, path]) => `${verb} ${path}`)).size).toBe(38);
  });

  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('security, security events, modules, MCP, Mail Search and help routes: core reply shapes', () => {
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
    expect(res.body.error).toBeUndefined();
    expect(res.body.meta).toBeUndefined();
  });

  it.each(NOT_UUID.map((c) => [c.name, c] as const))('an id that is not a UUID: %s is 400 invalid_id, before any query', async (_n, c) => {
    const res = await c.call();
    expect([res.status, res.body.error?.code]).toEqual([400, 'invalid_id']);
    expect(query.mock.calls.some(([text]) => /security_events|WHERE m\.id/.test(String(text)))).toBe(false);
    for (const f of Object.values(mail)) expect(f).not.toHaveBeenCalled();
  });

  it.each(NOT_UUID.map((c) => [c.name, c] as const))('an id that is not a UUID: %s is still refused before it is checked', async (_n, c) => {
    const res = await send(c.name.split(' ')[0], c.name.split(' ')[1], 'member', {});
    expect(res.status).toBe(c.name.startsWith('get /api/v1/modules') ? 400 : 403);
  });

  it.each(PAGING.map((c) => [c.name, c] as const))('paging: %s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
    expect(res.body.error.code).toBe(c.code);
  });

  it('a member is refused with the route\'s own permission named', async () => {
    for (const [verb, path, perm, body] of ROUTES.filter(([, , p]) => p !== '' && p !== '-')) {
      const res = await send(verb, await at(path), 'member', body);
      expect({ path, permission: res.body.error?.details?.permission }).toEqual({ path, permission: perm });
    }
  });

  it('a server error sends fixed text and logs fixed text (and the organization at most), never what was caught', async () => {
    const serverErrors = OUTCOMES.filter((o) => o.status === 500 && o.code === 'internal_error');
    expect(serverErrors.length).toBeGreaterThan(30);
    for (const c of serverErrors) {
      for (const f of Object.values(logged)) f.mockClear();
      const res = await c.call();
      const text = JSON.stringify(res.body);
      for (const caught of CAUGHT) expect({ name: c.name, leaked: text.includes(caught) }).toEqual({ name: c.name, leaked: false });
      expect({ name: c.name, logged: logged.error.mock.calls.length > 0 }).toEqual({ name: c.name, logged: true });
      for (const line of logged.error.mock.calls) {
        expect(typeof line[0]).toBe('string');
        expect([[], [{ organizationId: 'org-1' }]]).toContainEqual(line.slice(1));
      }
      const everyLine = JSON.stringify(Object.values(logged).flatMap((f) => f.mock.calls));
      for (const caught of CAUGHT) expect(everyLine).not.toContain(caught);
    }
  });

  it('a 4xx or partial result never carries what Google or the database said', async () => {
    for (const c of OUTCOMES.filter((o) => o.status !== 500 || o.code !== 'internal_error')) {
      const res = await c.call();
      for (const caught of CAUGHT) expect({ name: c.name, leaked: JSON.stringify(res.body).includes(caught) }).toEqual({ name: c.name, leaked: false });
    }
  });

  it('security: the connected apps, an app\'s users and a person\'s tokens are lists paged in the query', async () => {
    const apps = await send('get', `${S}/oauth-apps?limit=1&sort_by=name&sort_order=asc&risk_level=high`, 'admin');
    expect(apps.body).toEqual({ data: [expect.objectContaining({ client_id: 'cid-1', first_seen_at: 'f', last_seen_at: 'l' })], next_cursor: expect.any(String) });
    expect(oauth.getConnectedApps).toHaveBeenCalledWith('org-1', expect.objectContaining({ limit: 2, offset: 0, sortBy: 'name', riskLevel: 'high' }));
    await send('get', `${S}/oauth-apps?limit=1&cursor=${apps.body.next_cursor}`, 'admin');
    expect(oauth.getConnectedApps).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ limit: 2, offset: 1 }));

    expect((await send('get', `${S}/oauth-apps/cid-1/users`, 'admin')).body)
      .toEqual({ data: [{ email: 'a@example.com', scopes: [], synced_at: 's' }], next_cursor: null });
    expect(oauth.getAppUsers).toHaveBeenCalledWith('org-1', 'cid-1', { limit: 101, offset: 0 });

    expect((await send('get', `${S}/users/member@example.com/oauth-tokens`, 'member')).body).toEqual({ data: [TOKEN_REPLY], next_cursor: null });
    expect(oauth.getUserTokens).toHaveBeenCalledWith('org-1', 'member@example.com', { limit: 101, offset: 0 });
  });

  it('security: reports, revokes and syncs answer `{ data }`; a failed revoke names who still holds the app, not Google\'s words', async () => {
    expect((await send('get', `${S}/2fa-status?filter=enrolled`, 'reader')).body.data)
      .toEqual({ summary: { total: 2, enrolled: 1, not_enrolled: 1, percentage: 50 }, people: [{ email: 'a@example.com', is_enrolled_2sv: true }] });
    expect((await send('get', `${S}/2fa-status/a@example.com`, 'reader')).body)
      .toEqual({ data: { email: 'a@example.com', two_factor: { is_enrolled: true, is_enforced: false } } });
    oauth.revokeAppFromAll.mockResolvedValue({ success: false, revokedCount: 1, failedCount: 1, failedUsers: ['b@example.com'],
      errors: [`b@example.com: ${GOOGLE_TEXT}`], cleanupErrors: [] });
    expect((await send('delete', `${S}/oauth-apps/cid-1`, 'admin')).body)
      .toEqual({ data: { complete: false, revoked_count: 1, failed_count: 1, not_revoked: ['b@example.com'] } });
    // The audit row keeps what Google said.
    expect(audit.log.mock.calls[0][0]).toMatchObject({ outcome: 'partial', changesAfter: { errors: [`b@example.com: ${GOOGLE_TEXT}`] } });
    expect((await send('post', `${S}/oauth-apps/sync`, 'admin')).body)
      .toEqual({ data: { complete: true, apps_found: 2, tokens_processed: 3, processed_person_count: 2, errors: 0 } });
    expect((await send('delete', `${S}/users/a@example.com/oauth-tokens/cid-1`, 'admin')).body)
      .toEqual({ data: { revoked: true, email: 'a@example.com', client_id: 'cid-1' } });
    const pull = await send('post', `${S}/app-access/sync`, 'admin');
    expect(pull.body.data).toMatchObject({ success: true, fetched: 3, stored: 1 });
  });

  it('security events: a list, newest first and tie-broken by id, with no count in the reply; an acknowledgement says which', async () => {
    const res = await send('get', `${E}?severity=warning&acknowledged=false&limit=1`, 'reader');
    expect(res.body).toEqual({ data: [EVENT], next_cursor: expect.any(String) });
    const [text, params] = query.mock.calls.find(([t]) => /FROM security_events/.test(String(t)))!;
    expect(text).toMatch(/ORDER BY created_at DESC, id DESC LIMIT \$3 OFFSET \$4/);
    expect(text).toMatch(/acknowledged = false/);
    expect(params).toEqual(['org-1', 'warning', 2, 0]);
    expect((await send('patch', `${E}/${ID}/acknowledge`, 'admin', { note: 'seen' })).body).toEqual({ data: { id: ID, acknowledged: true } });
  });

  it('modules: the list and one module; settings only for settings:read; enable and disable keep their writes', async () => {
    const asMember = await send('get', M, 'member');
    expect(asMember.body.next_cursor).toBeNull();
    expect(asMember.body.data).toHaveLength(2);
    for (const m of asMember.body.data) expect(m.config).toBeUndefined();
    expect((await send('get', M, 'admin')).body.data[0]).toMatchObject({ slug: 'google_workspace', is_enabled: true,
      config: { admin_email: 'admin@example.com' }, stats: { users: 3, groups: 3 } });
    const listed = query.mock.calls.find(([t]) => /WHERE m\.is_available/.test(String(t)))!;
    expect(listed[0]).toMatch(/ORDER BY m\.name, m\.id\s+LIMIT \$2 OFFSET \$3/);
    expect((await send('get', `${M}/${ID}`, 'member')).body.data.config).toBeUndefined();

    query.mockClear();
    expect((await send('post', `${M}/google_workspace/enable`, 'admin', { config: { a: 1 } })).body)
      .toEqual({ data: { slug: 'google_workspace', name: 'Google Workspace', is_enabled: true } });
    const insert = query.mock.calls.find(([t]) => /INSERT INTO organization_modules/.test(String(t)))!;
    expect(insert[1]).toEqual(['org-1', ID, JSON.stringify({ a: 1 })]);

    dbState.moduleEnabled = true;
    query.mockClear();
    expect((await send('post', `${M}/google_workspace/disable`, 'admin', {})).body)
      .toEqual({ data: { slug: 'google_workspace', name: 'Google Workspace', is_enabled: false } });
    expect(query.mock.calls.some(([t, p]) => /SET\s+is_enabled = false/.test(String(t)) && JSON.stringify(p) === JSON.stringify(['org-1', ID]))).toBe(true);
  });

  it('modules: Google Workspace test, configure and sync keep their side effects and never send the key back', async () => {
    const { REQUIRED_SCOPES } = await import('../config/google-scopes.js');
    const test = await send('post', `${M}/google-workspace/test`, 'admin', GOOD_GW);
    expect(test.body).toEqual({ data: { connected: true, details: { project_id: 'p', client_email: 'sa@p.iam', domain: 'example.com' } } });
    expect(workspace.testConnectionWithDelegation).toHaveBeenCalledWith(SA, 'admin@example.com', 'example.com');
    workspace.testConnectionWithDelegation.mockResolvedValue({ success: false, message: 'Domain-wide delegation is not set up.', error: GOOGLE_TEXT });
    expect((await send('post', `${M}/google-workspace/test`, 'admin', GOOD_GW)).body)
      .toEqual({ error: { code: 'connection_failed', message: 'Domain-wide delegation is not set up.' } });
    const incomplete = await send('post', `${M}/google-workspace/test`, 'admin', { ...GOOD_GW, service_account: { ...SA, private_key: '' } });
    expect(incomplete.body.error.details).toEqual({ fields: [{ field: 'private_key', message: 'required' }] });

    query.mockClear();
    const configured = await send('post', `${M}/google-workspace/configure`, 'admin', GOOD_GW);
    expect(configured.body).toEqual({ data: { configured: true } });
    expect(credentials.encodeServiceAccountKey).toHaveBeenCalledWith(SA);
    const stored = query.mock.calls.find(([t]) => /INSERT INTO gw_credentials/.test(String(t)))!;
    expect(stored[1]).toEqual(['org-1', 'enc', 'admin@example.com', 'example.com', REQUIRED_SCOPES]);
    expect(forgetDomains).toHaveBeenCalledWith('org-1');
    const config = query.mock.calls.find(([t]) => /SET is_configured = true/.test(String(t)))!;
    expect(JSON.parse(String(config[1]![2]))).toEqual({ domain: 'example.com', admin_email: 'admin@example.com', project_id: 'p', client_email: 'sa@p.iam' });
    for (const reply of [test.body, configured.body]) expect(JSON.stringify(reply)).not.toContain(KEY_TEXT);

    query.mockClear();
    const synced = await send('post', `${M}/google-workspace/sync`, 'admin');
    expect(synced.body.data).toMatchObject({ success: true, platform_accounts_created: 1, platform_accounts_updated: 2 });
    expect(workspaceSync.performFullSync).toHaveBeenCalledWith('org-1', 'example.com', 'admin@example.com', SA);
    expect(query.mock.calls.some(([t, p]) => /sync_status = \$2/.test(String(t)) && (p as unknown[])[1] === 'success')).toBe(true);

    workspaceSync.performFullSync.mockResolvedValue({ success: false, platform_accounts_created: 0, error: GOOGLE_TEXT });
    query.mockClear();
    const unfinished = await send('post', `${M}/google-workspace/sync`, 'admin');
    expect(unfinished.body.data).toEqual({ success: false, platform_accounts_created: 0, error: 'The sync did not finish. The module sync status records why.' });
    // The module's own record keeps Google's words, as before.
    expect(query.mock.calls.some(([t, p]) => /sync_status = \$2/.test(String(t)) && (p as unknown[])[2] === GOOGLE_TEXT)).toBe(true);

    workspaceSync.performFullSync.mockRejectedValue(new Error(GOOGLE_TEXT));
    query.mockClear();
    await send('post', `${M}/google-workspace/sync`, 'admin');
    expect(query.mock.calls.some(([t, p]) => /sync_status = 'error'/.test(String(t)) && (p as unknown[])[1] === GOOGLE_TEXT)).toBe(true);
  });

  it('modules: the synced Google users are a list paged in the query', async () => {
    const res = await send('get', `${M}/google-workspace/users?limit=1&search=a`, 'reader');
    expect(res.body).toEqual({ data: [GW_USER], next_cursor: expect.any(String) });
    const [text, params] = query.mock.calls.find(([t]) => /FROM gw_synced_users\s+WHERE organization_id = \$1/.test(String(t)))!;
    expect(text).toMatch(/ORDER BY full_name ASC, id LIMIT \$3 OFFSET \$4/);
    expect(params).toEqual(['org-1', '%a%', 2, 0]);
  });

  it('MCP: the description, the tools and the resources; a tool result and a resource as `data`, no `meta`', async () => {
    expect((await send('get', `${P}/info`, 'reader')).body.data).toMatchObject({ name: 'helios', capabilities: { tools: 1, resources: 5 } });
    const tools = await send('get', `${P}/tools`, 'reader');
    expect(tools.body).toEqual({ data: [{ name: expect.stringMatching(/department/i), description: expect.any(String) }], next_cursor: null });
    const resources = await send('get', `${P}/resources`, 'reader');
    expect(resources.body.data).toHaveLength(5);
    expect(resources.body.next_cursor).toBeNull();
    const ran = await send('post', `${P}/tools/${await departmentsTool()}`, 'admin', {});
    expect(ran.body).toEqual({ data: { data: [{ id: 'd1' }], next_cursor: null } });
    const read = await send('get', `${P}/resources/${encodeURIComponent('helios://departments')}`, 'reader');
    expect(read.body).toEqual({ data: { data: [{ id: 'd1' }], next_cursor: null } });

    callApi.mockResolvedValue({ status: 403, body: { error: { code: 'forbidden', message: 'Not allowed.' } } });
    expect((await send('post', `${P}/tools/${await departmentsTool()}`, 'admin', {})).body)
      .toEqual({ error: { code: 'tool_failed', message: 'Not allowed.', details: { status: 403 } } });
    callApi.mockRejectedValue(new Error(DB_TEXT));
    expect((await send('post', `${P}/tools/${await departmentsTool()}`, 'admin', {})).body)
      .toEqual({ error: { code: 'tool_failed', message: 'Tool execution failed' } });
  });

  it('Mail Search: recent searches are a list paged in the query (25 by default); a refusal keeps the service\'s code', async () => {
    const res = await send('get', `${X}/searches`, 'reader');
    expect(res.body).toEqual({ data: [JOB, { ...JOB, id: ID2 }], next_cursor: null });
    expect(mail.list).toHaveBeenCalledWith('org-1', { limit: 26, offset: 0 });
    expect((await send('get', `${X}/status`, 'reader')).body).toEqual({ data: { connected: true, scope_granted: true, scope: 's' } });
    mail.search.mockRejectedValue(new MailSearchError('scope_not_granted', 'Grant it.'));
    expect((await send('post', `${X}/searches`, 'reader', {})).body).toEqual({ error: { code: 'scope_not_granted', message: 'Grant it.' } });
  });

  it('help: articles, search (at most 20), one article and tips answer `{ data }`', async () => {
    expect((await send('get', `${H}/context/users`)).body.data).toMatchObject({ page: 'users', total_found: 1, articles: [expect.objectContaining({ id: 'guide-x' })] });
    expect((await send('get', `${H}/search?q=users&limit=900`)).body.data).toMatchObject({ query: 'users', total_found: 1 });
    expect(knowledge.searchKnowledge).toHaveBeenLastCalledWith('users', expect.objectContaining({ limit: 20 }));
    await send('get', `${H}/search?q=users&limit=abc`);
    expect(knowledge.searchKnowledge).toHaveBeenLastCalledWith('users', expect.objectContaining({ limit: 5 }));
    expect((await send('get', `${H}/article/guide-x`)).body.data).toMatchObject({ id: 'guide-x', title: 'Guide', content: 'c' });
    expect((await send('get', `${H}/quick-tips/users`)).body).toEqual({ data: { tips: [{ id: 'guide-x', title: 'Guide', summary: 's' }] } });
  });

  it('no list or read reply carries a key, a hash, a secret or a token value', async () => {
    const reads = SUCCESSES.filter((c) => c.name.startsWith('get '));
    expect(reads.length).toBeGreaterThan(30);
    for (const c of reads) {
      const text = JSON.stringify((await c.call()).body);
      expect({ name: c.name, secret: /private_key|key_hash|secret|password|"token"\s*:|access_token|refresh_token/i.test(text) })
        .toEqual({ name: c.name, secret: false });
    }
  });
});

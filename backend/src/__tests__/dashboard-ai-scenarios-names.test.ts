/**
 * The dashboard, assistant, help and group scenario routes take and send
 * snake_case fields only: a field sent under its new name is read, one sent
 * under its old name is refused with 400 and the new name (after the
 * permission check), and no reply has a camelCase key, except Google's own
 * names for a group's settings.
 *
 * The real routers and services run. The database is a stand-in that records
 * what it is sent, the model server is a stand-in `fetch`, and Google is a
 * stand-in gateway.
 */
import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { REDACTED, redactSensitiveData } from '../lib/audit-redaction.js';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ID = '40000000-0000-4000-8000-000000000001';
const SESSION = '40000000-0000-4000-8000-000000000002';
const SYNCED = '2026-12-20T08:00:00.000Z';
const LICENSED = '2026-12-21T08:00:00.000Z';
const MODELS = 'https://models.example.com/v1';

const AI_ROW: Row = {
  id: ID, organization_id: ORG, primary_endpoint_url: MODELS, primary_api_key_encrypted: 'enc:one', primary_model: 'small',
  fallback_endpoint_url: 'https://backup.example.com/v1', fallback_api_key_encrypted: null, fallback_model: 'backup',
  tool_call_model: 'tools', is_enabled: true, max_tokens_per_request: 111, temperature: '0.5', context_window_tokens: 222,
  requests_per_minute_limit: 333, tokens_per_day_limit: 444, mcp_enabled: true,
  mcp_tools: { help: true, users: false, groups: true, reports: true, commands: true },
  use_custom_prompt: true, custom_system_prompt: 'Be brief.', ai_role: 'operator',
};
const EVENT: Row = {
  id: ID, organization_id: ORG, person_id: ID, actor_id: ID, actor_email: 'ada@example.test', actor_name: 'Ada', type: 'user.created',
  severity: 'info', title: 'Person added', description: null, metadata: null, ip_address: null, user_agent: null, created_at: SYNCED,
};

let microsoftLimit: number | null = null;
let aiConfigured = true;
let connected = '1';
let seats = '10';
let scenarios: Row[] = [];
const sent: Array<{ sql: string; params: any[] }> = [];
const query = async (text: string, params: any[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  const rows = ((): Row[] => {
    // Dashboard counts: each its own number, so that no two can be swapped unseen.
    if (/FROM gw_credentials WHERE organization_id = \$1$/.test(sql) && /COUNT/.test(sql)) return [{ count: connected }];
    if (/FROM ms_credentials WHERE organization_id = \$1$/.test(sql) && /COUNT/.test(sql)) return [{ count: connected }];
    if (/microsoft_365_last_sync/.test(sql)) return [{ total: '21', suspended: '22', admins: '23', last_sync: LICENSED }];
    if (/FROM platform_licenses/.test(sql)) return [{ name: 'Business Standard', seat_count: seats, seats_assigned: '9', last_synced_at: LICENSED }];
    if (/FROM organization_settings/.test(sql)) return [{ value: JSON.stringify({ google: null, microsoft: microsoftLimit }) }];
    if (/SELECT sync_status/.test(sql)) return [{ sync_status: 'failed', sync_error: 'Not authorized', last_sync_at: SYNCED }];
    if (/MAX\(updated_at\)/.test(sql)) return [{ last_sync: SYNCED }];
    if (/is_active = false AND google_workspace_id IS NOT NULL/.test(sql)) return [{ count: '12' }];
    if (/INTERVAL '20 days'/.test(sql)) return [{ count: '14' }];
    if (/INTERVAL '30 days'/.test(sql)) return [{ count: '15' }];
    if (/google_workspace_id IS NULL/.test(sql)) return [{ count: '31' }];
    if (/has_guest_account AND/.test(sql)) return [{ count: '32' }];
    if (/FROM org_chart_members/.test(sql)) return [{ count: '33' }];
    if (/role = 'admin'/.test(sql)) return [{ count: '13' }];
    if (/action_type = 'offboard'/.test(sql)) return [{ count: '42' }];
    if (/FROM scheduled_user_actions/.test(sql)) return [{ count: '41' }];
    if (/FROM security_events/.test(sql) && !/COUNT/.test(sql)) return [EVENT];
    if (/synced_users/.test(sql)) return [{ created_at: SYNCED, synced_users: '0' }];
    if (/COUNT\(\*\) as count/.test(sql)) return [{ count: '11' }];
    if (/FROM user_dashboard_widgets/.test(sql) && /^SELECT/.test(sql)) return [{ widget_id: 'google-licenses', position: 0, is_visible: false, config: {} }];
    // Assistant
    if (/FROM ai_config/.test(sql)) return aiConfigured ? [AI_ROW] : [];
    if (/DATE\(created_at\)/.test(sql)) return [{ date: new Date(SYNCED), requests: '2', tokens: '3' }];
    if (/model_used as model/.test(sql)) return [{ model: 'small', requests: '4', tokens: '5' }];
    if (/FROM ai_usage_log/.test(sql)) return [{ total_requests: '6', total_tokens: '7', avg_latency: '8.2', error_rate: '0.25' }];
    if (/FROM ai_chat_history/.test(sql)) return [{ role: 'user', content: 'Earlier question', tool_calls: null, tool_call_id: null, tool_name: null }];
    // Group scenarios: what was inserted is read back.
    if (/^SELECT .*FROM group_scenarios\b/.test(sql)) return scenarios;
    return [];
  })();
  return { rows, rowCount: rows.length };
};
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/cache.service.js', () => ({
  cacheService: {
    keys: new Proxy({}, { get: () => (...parts: unknown[]) => parts.join(':') }),
    remember: async (_key: string, read: () => Promise<unknown>) => read(),
    del: async () => undefined as void,
  },
}));
jest.unstable_mockModule('../services/encryption.service.js', () => ({
  encryptionService: { encrypt: (v: string) => `enc:${v}`, decrypt: (v: string) => v.replace(/^enc:/, '') },
}));
jest.unstable_mockModule('../services/oauth-token-sync.service.js', () => ({
  oauthTokenSyncService: {
    getUnified2FAStatus: async () => ({
      summary: {
        total: 51, enrolled: 52, notEnrolled: 53, percentage: 54,
        bySource: { helios: { total: 1, enrolled: 1 }, google: { total: 2, enrolled: 1 }, m365: { total: 0, enrolled: 0 } },
      },
    }),
    getConnectedApps: async () => ({ total: 61, totalGrants: 62, apps: [{ displayName: 'Notes', userCount: 63 }] }),
  },
}));
jest.unstable_mockModule('../lib/google-license-summary.js', () => ({ googleLicenseCard: async () => ({ used: 4, total: 10, sku_name: 'Business Plus' }) }));
jest.unstable_mockModule('../services/feature-flags.service.js', () => ({ featureFlagsService: { isEnabled: async () => true } }));
const audited: Row[] = [];
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: async (entry: Row) => { audited.push(entry); return 'a'; } },
  AuditActions: { GROUP_CREATE: 'group.create' },
}));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { syncGroups: async () => ({ success: true }), recordCreatedGroup: async () => 'local-id' },
}));
let applied: Record<string, string> = {};
jest.unstable_mockModule('../services/group-scenarios/google-groups.gateway.js', () => ({
  gatewayForOrganization: async () => ({
    probeSettingsScope: async () => ({ state: 'authorised', scope: 'scope' }),
    createGroup: async ({ email }: { email: string }) => ({ id: 'gid-1', email }),
    patchSettings: async (_email: string, values: Record<string, string>) => { applied = { ...values }; },
    getSettings: async () => applied,
    insertAlias: async () => undefined as void,
    listAliases: async (): Promise<string[]> => [],
    insertMember: async () => undefined as void,
    getMember: async () => ({ email: '', role: null as string | null, delivery: null as string | null }),
  }),
  googleErrorInfo: (): object => ({ status: null, message: 'x', reason: null }),
  isUnauthorisedClient: () => false,
  isApiNotEnabled: () => false,
}));

let permissions = ['admin:full'];
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: ID, email: 'ada@example.test', organizationId: ORG, permissions };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: session, authenticateToken: session }));

/** What was sent to the model server, and what it answers next. */
const asked: Array<{ url: string; auth?: string; body: any }> = [];
let answer: { choices: object[] } | string;
let status = 200;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any) => {
  asked.push({ url: String(url), auth: init?.headers?.Authorization, body: init?.body ? JSON.parse(init.body) : null });
  if (typeof answer === 'string') return new Response(answer, { status });
  const reply = String(url).endsWith('/api/tags')
    ? { models: [{ name: 'qwen3', size: 2048, modified_at: SYNCED, digest: 'd', details: { family: 'qwen', parameter_size: '8B', quantization_level: 'Q4' } }] }
    : { id: 'r1', model: 'small', usage: { prompt_tokens: 71, completion_tokens: 72, total_tokens: 73 }, ...answer };
  return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;
afterAll(() => { globalThis.fetch = realFetch; });

const app = express();
app.use(express.json());
app.use('/dashboard', session, (await import('../routes/dashboard.routes.js')).default);
app.use('/ai', (await import('../routes/ai.routes.js')).default);
app.use('/help', session, (await import('../routes/help.routes.js')).default);
app.use('/group-scenarios', (await import('../routes/group-scenarios.routes.js')).default);
const { GROUP_SETTING_FIELDS } = await import('../config/group-scenarios.js');

type Verb = 'get' | 'post' | 'put' | 'patch';
const send = (verb: Verb, path: string, body?: object) => {
  const call = request(app)[verb](path);
  return body ? call.send(body) : call;
};
function paramsOf(sql: RegExp): any[] {
  const hits = sent.filter((q) => sql.test(q.sql));
  expect(hits).toHaveLength(1);
  return hits[0].params;
}
/** The value each named column gets in the one INSERT that matches. */
function insertOf(sql: RegExp): Row {
  const params = paramsOf(sql);
  const columns = /\(([^)]*)\) VALUES/.exec(sent.find((q) => sql.test(q.sql))!.sql)![1].split(',').map((c) => c.trim());
  return Object.fromEntries(columns.map((column, i) => [column, params[i]]));
}
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}
/** Keys that are neither snake_case nor Google's name for a group setting. */
const camelKeys = (value: unknown) => keysOf(value).filter((k) => /[a-z0-9][A-Z]/.test(k) && !(k in GROUP_SETTING_FIELDS));

beforeEach(() => {
  sent.length = 0; asked.length = 0; audited.length = 0; scenarios = []; applied = {}; microsoftLimit = null; aiConfigured = true; connected = '1'; seats = '10'; status = 200;
  permissions = ['admin:full'];
  answer = { choices: [{ message: { role: 'assistant', content: 'Hi.' }, finish_reason: 'stop' }] };
});

describe('dashboard', () => {
  it('stats', async () => {
    const res = await send('get', '/dashboard/stats');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      google: {
        connected: true, person_count: 11, suspended_count: 12, admin_count: 13, last_synced_at: SYNCED,
        licenses: { used: 4, total: 10, sku_name: 'Business Plus' }, recently_deleted: 14, inactive_30d: 15,
      },
      helios: { person_count: 31, guest_count: 32, orphaned_count: 33 },
      microsoft: {
        connected: true, person_count: 21, suspended_count: 22, admin_count: 23, last_synced_at: LICENSED,
        licenses: {
          used: 9, total: 10, provider_total: 10, last_synced_at: LICENSED, sku_name: 'Business Standard',
          skus: [{ name: 'Business Standard', used: 9, total: 10, available: 1 }],
        },
      },
      security: {
        two_factor: {
          total: 51, enrolled: 52, not_enrolled: 53, percentage: 54,
          by_source: { helios: { total: 1, enrolled: 1 }, google: { total: 2, enrolled: 1 }, m365: { total: 0, enrolled: 0 } },
        },
        connected_apps: { total_apps: 61, total_grants: 62, top_apps: [{ display_name: 'Notes', person_count: 63 }] },
      },
      sync: { errors: [{ platform: 'google', error: 'Not authorized', at: SYNCED }, { platform: 'microsoft', error: 'Not authorized', at: SYNCED }] },
      lifecycle: { scheduled_actions: 41, pending_offboarding: 42 },
    });
  });

  it('the Microsoft licences with a limit entered in Settings', async () => {
    microsoftLimit = 8;
    expect((await send('get', '/dashboard/stats')).body.data.microsoft.licenses).toEqual({
      used: 9, total: 8, provider_total: 10, last_synced_at: LICENSED, skus: [{ name: 'Business Standard', used: 9, total: 10, available: 1 }],
    });
  });

  it('Microsoft licences without a seat total, and platforms that are not connected', async () => {
    seats = '0';
    expect((await send('get', '/dashboard/stats')).body.data.microsoft.licenses).toEqual({
      used: 0, total: null, provider_total: null, last_synced_at: LICENSED, skus: [{ name: 'Business Standard', used: 9, total: 0, available: 0 }],
    });
    connected = '0';
    const { google, microsoft } = (await send('get', '/dashboard/stats')).body.data;
    const none: Row = { connected: false, person_count: 0, suspended_count: 0, admin_count: 0, last_synced_at: null, licenses: null };
    expect({ google, microsoft }).toEqual({ google: { ...none, recently_deleted: null, inactive_30d: null }, microsoft: none });
  });

  it('activity and alerts', async () => {
    const activity = await send('get', '/dashboard/activity');
    expect([activity.status, activity.body]).toEqual([200, { data: [EVENT], next_cursor: null }]);
    const { sql } = sent.find((q) => /FROM security_events/.test(q.sql))!;
    expect(sql).toContain('user_id AS person_id');
    for (const column of ['organization_id', 'actor_id', 'actor_email', 'actor_name', 'event_type AS type', 'ip_address', 'user_agent', 'created_at']) {
      expect(sql).toContain(`${column},`.replace('created_at,', 'created_at FROM'));
    }
    const alerts = await send('get', '/dashboard/alerts');
    expect(alerts.body.data.map((a: Row) => a.id)).toEqual(['suspended-users', 'sync-failures', 'initial-sync']);
    expect(camelKeys(alerts.body)).toEqual([]);
  });

  it('the layout is saved as the screen sends it, and read back', async () => {
    const saved = await send('put', '/dashboard/widgets', {
      widgets: [
        { widget_id: 'google-total-users', position: 0, is_visible: true, config: {} },
        { widget_id: 'google-licenses', position: 1, is_visible: false, config: {} },
      ],
    });
    expect([saved.status, saved.body]).toEqual([200, { data: { updated: true } }]);
    expect(sent.filter((q) => /^INSERT/.test(q.sql)).map((q) => q.params)).toEqual([
      [ID, 'google-total-users', 0, true, '{}'], [ID, 'google-licenses', 1, false, '{}'],
    ]);
    expect((await send('get', '/dashboard/widgets')).body.data).toEqual([{ widget_id: 'google-licenses', position: 0, is_visible: false, config: {} }]);
  });

  it.each([['widgetId', 'widget_id'], ['isVisible', 'is_visible']])('a widget sent with %s is refused, and nothing is written', async (old, now) => {
    const res = await send('put', '/dashboard/widgets', { widgets: [{ widget_id: 'a' }, { [old]: 'x' }] });
    expect([res.status, res.body]).toEqual([400, { error: { code: 'invalid_request', message: `${old} is no longer accepted; use ${now}.` } }]);
    expect(sent).toEqual([]);
  });
});

describe('assistant', () => {
  /** The body AISettings.tsx sends, with no fallback and no tool model. */
  const form = {
    is_enabled: true, primary_endpoint_url: MODELS, primary_model: 'small', max_tokens_per_request: 1, temperature: 0.3,
    requests_per_minute_limit: 2, tokens_per_day_limit: 3, mcp_enabled: true,
    mcp_tools: { help: true, users: false, groups: true, reports: true, commands: true },
    use_custom_prompt: false, custom_system_prompt: null as string | null, ai_role: 'admin',
    fallback_endpoint_url: null as string | null, fallback_model: null as string | null, fallback_api_key: null as string | null,
    tool_call_model: null as string | null,
  };

  it('the configuration', async () => {
    expect((await send('get', '/ai/config')).body.data).toEqual({
      is_configured: true, is_enabled: true, primary_endpoint_url: MODELS, primary_model: 'small', has_primary_api_key: true,
      fallback_endpoint_url: 'https://backup.example.com/v1', fallback_model: 'backup', has_fallback_api_key: false, tool_call_model: 'tools',
      max_tokens_per_request: 111, temperature: 0.5, context_window_tokens: 222, requests_per_minute_limit: 333, tokens_per_day_limit: 444,
      mcp_enabled: true, mcp_tools: AI_ROW.mcp_tools, use_custom_prompt: true, custom_system_prompt: 'Be brief.', ai_role: 'operator',
    });
  });

  it('the configuration before the assistant is set up', async () => {
    aiConfigured = false;
    expect((await send('get', '/ai/config')).body.data).toEqual({ is_configured: false, is_enabled: false });
  });

  it('a key sent with the configuration is hidden from the audit log', () => {
    expect(redactSensitiveData({ primary_api_key: 'one', fallback_api_key: 'two', api_key: 'three', primary_model: 'm' }))
      .toEqual({ primary_api_key: REDACTED, fallback_api_key: REDACTED, api_key: REDACTED, primary_model: 'm' });
  });

  it('is saved as the screen sends it', async () => {
    const res = await send('put', '/ai/config', form);
    expect([res.status, res.body]).toEqual([200, { data: { updated: true } }]);
    expect(insertOf(/^INSERT INTO ai_config/)).toMatchObject({
      is_enabled: true, primary_endpoint_url: MODELS, primary_api_key_encrypted: null, primary_model: 'small', max_tokens_per_request: 1,
      temperature: 0.3, requests_per_minute_limit: 2, tokens_per_day_limit: 3, mcp_enabled: true, mcp_tools: JSON.stringify(form.mcp_tools),
      use_custom_prompt: false, custom_system_prompt: null, ai_role: 'admin', fallback_endpoint_url: null, fallback_model: null,
      fallback_api_key_encrypted: null, tool_call_model: null,
    });
  });

  it('every optional field is stored', async () => {
    await send('put', '/ai/config', {
      ...form, primary_api_key: 'one', fallback_endpoint_url: 'https://backup.example.com/v1', fallback_api_key: 'two', fallback_model: 'backup',
      tool_call_model: 'tools', context_window_tokens: 4, use_custom_prompt: true, custom_system_prompt: 'Be brief.',
    });
    expect(insertOf(/^INSERT INTO ai_config/)).toMatchObject({
      primary_api_key_encrypted: 'enc:one', fallback_endpoint_url: 'https://backup.example.com/v1', fallback_api_key_encrypted: 'enc:two',
      fallback_model: 'backup', tool_call_model: 'tools', context_window_tokens: 4, use_custom_prompt: true, custom_system_prompt: 'Be brief.',
    });
  });

  it('a refused configuration names the fields as they are sent', async () => {
    aiConfigured = false;
    const res = await send('put', '/ai/config', {});
    expect([res.status, res.body.error.details.fields.map((f: Row) => f.field)]).toEqual([400, ['primary_endpoint_url', 'primary_model']]);
    const address = await send('put', '/ai/config', { primary_endpoint_url: 'ftp://x', primary_model: 'm' });
    expect([address.status, address.body.error.details.fields[0].field]).toEqual([400, 'endpoint_url']);
  });

  it('a connection test sends the key to the model server and answers model_info', async () => {
    const res = await send('post', '/ai/test-connection', { endpoint: MODELS, api_key: 'typed', model: 'small' });
    expect(res.body.data).toEqual({ success: true, message: 'Connection successful', model_info: { model: 'small', response_time: expect.any(Number) } });
    expect(asked[0].auth).toBe('Bearer typed');
  });

  it('a tool test sends the key and answers supports_tools and test_result', async () => {
    answer = { choices: [{ message: { role: 'assistant', content: 'No.' }, finish_reason: 'stop' }] };
    const res = await send('post', '/ai/test-tools', { endpoint: MODELS, api_key: 'typed', model: 'small' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ supports_tools: false, test_result: 'no_tool_call', details: expect.any(String) });
    expect(asked[0].auth).toBe('Bearer typed');
    answer = { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_current_time' } }] } }] };
    expect((await send('post', '/ai/test-tools', { endpoint: MODELS, model: 'small' })).body.data).toEqual({
      supports_tools: true, test_result: 'success', details: expect.any(String), raw_response: expect.any(Object),
    });
  });

  const said = (content: string, finish = 'stop') => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: finish }] });
  it.each<[string, { choices: object[] } | string, number, string, boolean]>([
    ['refuses', 'No such model', 404, 'error', false], ['answers something else', 'not JSON', 200, 'parse_error', false],
    ['names the tool in its text', said('I would use the tool'), 200, 'no_tool_call', true], ['runs out of room', said('', 'length'), 200, 'inconclusive', true],
    ['answers without it', said('Noon.'), 200, 'no_tool_call', true],
  ])('a tool test of a model server that %s', async (_case, reply, code, result, raw) => {
    answer = reply;
    status = code;
    const { data } = (await send('post', '/ai/test-tools', { endpoint: MODELS, model: 'small' })).body;
    expect(Object.keys(data).sort()).toEqual(['details', ...(raw ? ['raw_response'] : []), 'supports_tools', 'test_result']);
    expect([data.supports_tools, data.test_result]).toEqual([false, result]);
  });

  it('a tool test of a model server that cannot be reached', async () => {
    const stand = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('no route'); }) as typeof fetch;
    try {
      expect((await send('post', '/ai/test-tools', { endpoint: MODELS, model: 'small' })).body.data).toEqual({ supports_tools: false, test_result: 'error', details: 'no route' });
      globalThis.fetch = (async () => { throw new Error('Unexpected token'); }) as typeof fetch;
      expect((await send('post', '/ai/test-tools', { endpoint: MODELS, model: 'small' })).body.data).toMatchObject({ supports_tools: false, test_result: 'parse_error' });
    } finally {
      globalThis.fetch = stand;
    }
  });

  it('models', async () => {
    const res = await send('get', `/ai/models?endpoint=${encodeURIComponent(MODELS)}&limit=500`);
    expect(res.body.data).toEqual([{
      name: 'qwen3', size: 2048, size_formatted: '2 KB', modified_at: SYNCED, digest: 'd', family: 'qwen', parameter_size: '8B',
      quantization: 'Q4', estimated_tool_support: 'likely',
    }]);
  });

  it('a chat message continues its session, says the page, and answers the usage', async () => {
    const res = await send('post', '/ai/chat', { message: 'Hello', session_id: SESSION, page_context: '/admin/groups', include_history: true });
    expect([res.status, res.body.data]).toEqual([200, {
      session_id: SESSION, message: 'Hi.', model: 'small', endpoint_used: 'primary',
      usage: { prompt_tokens: 71, completion_tokens: 72, total_tokens: 73 },
    }]);
    const messages = asked[0].body.messages;
    expect(messages[0].content).toContain('currently on the /admin/groups page');
    expect(messages.map((m: Row) => m.content)).toContain('Earlier question');
    expect(insertOf(/^INSERT INTO ai_usage_log/)).toMatchObject({ prompt_tokens: 71, completion_tokens: 72, total_tokens: 73 });

    asked.length = 0;
    await send('post', '/ai/chat', { message: 'Hello', session_id: SESSION, include_history: false });
    expect(asked[0].body.messages.map((m: Row) => m.content)).not.toContain('Earlier question');
  });

  it('the first message of a chat has a null session, and one is made', async () => {
    const res = await send('post', '/ai/chat', { message: 'Hello', session_id: null, page_context: '/' });
    expect([res.status, res.body.data.session_id]).toEqual([200, expect.stringMatching(/^[0-9a-f-]{36}$/)]);
  });

  it('usage', async () => {
    expect((await send('get', '/ai/usage?days=30')).body.data).toEqual({
      total_requests: 6, total_tokens: 7, avg_latency_ms: 8, error_rate: 0.25,
      by_day: [{ date: '2026-12-20', requests: 2, tokens: 3 }], by_model: [{ model: 'small', requests: 4, tokens: 5 }],
    });
  });
});

describe('help', () => {
  it('a page and its sub-context', async () => {
    const page = (await send('get', '/help/context/users')).body.data;
    expect(Object.keys(page).sort()).toEqual(['articles', 'page', 'total_found']);
    expect(page.total_found).toBeGreaterThan(0);
    expect((await send('get', '/help/context/users?sub_context=staged')).body.data.page).toBe('users-staged');
    expect((await send('get', '/help/context/orgChart')).body.data.total_found).toBeGreaterThan(0);
  });

  it('a search and an article', async () => {
    const found = (await send('get', '/help/search?q=group&limit=5')).body.data;
    expect(found.total_found).toBeGreaterThan(0);
    expect(Object.keys(found.articles[0])).toContain('matched_on');
    const { loadKnowledgeBase } = await import('../knowledge/index.js');
    const entry = loadKnowledgeBase().find((e) => e.relatedIds?.length)!;
    expect((await send('get', `/help/article/${encodeURIComponent(entry.id)}`)).body.data.related_ids).toEqual(entry.relatedIds);
  });

  it('subContext in the query is refused', async () => {
    const res = await send('get', '/help/context/users?subContext=staged');
    expect([res.status, res.body.error.message]).toEqual([400, 'subContext is no longer accepted; use sub_context.']);
  });
});

describe('group scenarios', () => {
  const KEY = 'public-contact-inbox';
  const text = { user_story: 'As a lead', outside_senders_see: 'A reply', members_see: 'Mail' };
  const lists = { what_happens: ['One'], suggested_aliases: ['hello'], manual_steps: ['Two'], email_checklist: ['Three'] };
  const custom = { key: 'our-inbox', name: 'Ours', base_key: KEY, member_delivery: { MEMBER: 'DIGEST' }, accepts_external_mail: false, ...text, ...lists };
  const stored: Row = {
    scenario_key: 'our-inbox', name: 'Ours', base_builtin_key: KEY, settings: { whoCanJoin: 'INVITED_CAN_JOIN' }, member_delivery: { MEMBER: 'DIGEST' },
    accepts_external_mail: false, is_disabled: false, ...text, ...lists,
  };

  it('a built-in scenario', async () => {
    const scenario = (await send('get', `/group-scenarios/${KEY}`)).body.data;
    expect(Object.keys(scenario).filter((k) => k !== 'kb_recipe').sort()).toEqual([
      'accepts_external_mail', 'base_key', 'disabled', 'email_checklist', 'kb_api_notes', 'key', 'manual_steps', 'member_delivery',
      'member_delivery_detail', 'members_see', 'name', 'needs_settings_scope', 'outside_senders_see', 'settings', 'settings_detail', 'source',
      'suggested_aliases', 'summary', 'user_story', 'what_happens',
    ]);
    expect(scenario).toMatchObject({ user_story: expect.stringMatching(/^As a/), needs_settings_scope: true, base_key: null });
    expect(scenario.settings_detail[0]).toEqual({ field: expect.any(String), value: expect.any(String), label: expect.any(String), value_label: expect.any(String), location: expect.any(String) });
    // Google's names stay as they are.
    expect(Object.keys(scenario.settings)).toContain('whoCanPostMessage');
  });

  it('the status and the fields an editor offers', async () => {
    expect((await send('get', '/group-scenarios/status')).body.data).toEqual({ google_configured: true, settings_scope: { state: 'authorised', scope: 'scope' } });
    const fields = (await send('get', '/group-scenarios/setting-fields')).body.data;
    expect(Object.keys(fields).sort()).toEqual(['max_aliases', 'member_delivery', 'settings']);
  });

  it('a scenario of our own: every field is stored', async () => {
    const res = await send('post', '/group-scenarios', custom);
    expect([res.status, res.body.error]).toEqual([201, undefined]);
    expect(res.body.data).toMatchObject({
      ...text, ...lists, base_key: KEY, accepts_external_mail: false,
      member_delivery: { MEMBER: 'DIGEST' }, member_delivery_detail: [{ role: 'MEMBER', value: 'DIGEST', value_label: expect.any(String) }],
    });
    expect(insertOf(/^INSERT INTO group_scenarios\b/)).toMatchObject({
      base_builtin_key: KEY, ...text, accepts_external_mail: false, member_delivery: '{"MEMBER":"DIGEST"}',
      what_happens: '["One"]', suggested_aliases: '["hello"]', manual_steps: '["Two"]', email_checklist: '["Three"]',
    });
    expect(audited[0]).toMatchObject({
      action: 'group_scenario.create', actionCategory: 'admin', actorId: ID, actorEmail: 'ada@example.test', organizationId: ORG,
      changesAfter: { key: 'our-inbox', base_key: KEY },
    });
  });

  it('and is changed under the same names', async () => {
    scenarios = [stored];
    const change = { user_story: 'As an owner', what_happens: ['A'], outside_senders_see: 'B', members_see: 'C', suggested_aliases: ['d'], manual_steps: ['E'], email_checklist: ['F'], accepts_external_mail: true, member_delivery: { OWNER: 'NONE' } };
    const res = await send('patch', '/group-scenarios/our-inbox', change);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(res.body.data).toMatchObject({ ...change, base_key: KEY });
    expect(paramsOf(/^UPDATE group_scenarios\b/)).toEqual(expect.arrayContaining(['As an owner', '["A"]', 'B', 'C', '["d"]', '["E"]', '["F"]', true, '{"OWNER":"NONE"}']));
  });

  it('a refused value names the field as it is sent', async () => {
    const res = await send('post', '/group-scenarios', {
      key: 'x-y', name: 'X', base_key: 'no-such', user_story: 1, what_happens: 'x', outside_senders_see: 1, members_see: 1, member_delivery: 'x',
      suggested_aliases: 'x', manual_steps: 'x', email_checklist: 'x',
    });
    expect(res.status).toBe(400);
    expect(new Set(res.body.error.details.fields.map((f: Row) => f.field))).toEqual(new Set([
      'base_key', 'user_story', 'what_happens', 'outside_senders_see', 'members_see', 'member_delivery', 'suggested_aliases', 'manual_steps', 'email_checklist',
    ]));
  });

  it('a group made from a scenario', async () => {
    const res = await send('post', `/group-scenarios/${KEY}/groups`, { email: 'hello@example.com', name: 'Hello', description: '', aliases: [], members: [] });
    expect([res.status, Object.keys(res.body.data).sort()]).toEqual([201, [
      'email_checklist', 'group', 'manual_steps', 'mismatches', 'outcome', 'scenario_key', 'steps', 'warnings',
    ]]);
    expect(res.body.data.scenario_key).toBe(KEY);
  });
});

describe('a field under its old name is refused, after the permission check', () => {
  const config = {
    primaryEndpointUrl: 'primary_endpoint_url', primaryApiKey: 'primary_api_key', primaryModel: 'primary_model',
    fallbackEndpointUrl: 'fallback_endpoint_url', fallbackApiKey: 'fallback_api_key', fallbackModel: 'fallback_model',
    toolCallModel: 'tool_call_model', isEnabled: 'is_enabled', maxTokensPerRequest: 'max_tokens_per_request',
    contextWindowTokens: 'context_window_tokens', requestsPerMinuteLimit: 'requests_per_minute_limit', tokensPerDayLimit: 'tokens_per_day_limit',
    mcpEnabled: 'mcp_enabled', mcpTools: 'mcp_tools', useCustomPrompt: 'use_custom_prompt', customSystemPrompt: 'custom_system_prompt', aiRole: 'ai_role',
  };
  const scenario = {
    baseKey: 'base_key', userStory: 'user_story', whatHappens: 'what_happens', outsideSendersSee: 'outside_senders_see', membersSee: 'members_see',
    memberDelivery: 'member_delivery', suggestedAliases: 'suggested_aliases', manualSteps: 'manual_steps', emailChecklist: 'email_checklist',
    acceptsExternalMail: 'accepts_external_mail',
  };
  const routes: Array<[Verb, string, Record<string, string>]> = [
    ['put', '/ai/config', config],
    ['post', '/ai/test-connection', { apiKey: 'api_key' }], ['post', '/ai/test-tools', { apiKey: 'api_key' }],
    ['post', '/ai/chat', { sessionId: 'session_id', pageContext: 'page_context', includeHistory: 'include_history' }],
    ['post', '/group-scenarios', scenario], ['patch', '/group-scenarios/our-inbox', scenario],
  ];
  const cases = routes.flatMap(([verb, path, names]) =>
    Object.entries(names).map(([old, now]): [Verb, string, string, string] => [verb, path, old, now]));

  it.each(cases)('%s %s: %s -> %s', async (verb, path, old, now) => {
    for (const call of [send(verb, path, { [old]: 'x' }), send(verb, `${path}?${old}=x`, {})]) {
      const res = await call;
      expect([res.status, res.body]).toEqual([400, { error: { code: 'invalid_request', message: `${old} is no longer accepted; use ${now}.` } }]);
    }
    expect([sent, asked]).toEqual([[], []]);
  });

  it.each(cases)('%s %s: %s without the permission is a plain 403', async (verb, path, old, now) => {
    permissions = [];
    const res = await send(verb, path, { [old]: 'x' });
    expect([res.status, res.body.error.code]).toEqual([403, 'forbidden']);
    expect(JSON.stringify(res.body)).not.toContain(old);
    expect(JSON.stringify(res.body)).not.toContain(now);
  });
});

it('no reply of a GET route has a camelCase key', async () => {
  const paths = [
    '/dashboard/stats', '/dashboard/activity', '/dashboard/alerts', '/dashboard/widgets',
    '/ai/config', '/ai/default-prompt', '/ai/models', '/ai/usage', '/ai/status',
    '/help/context/users', '/help/search?q=group', '/help/quick-tips/users',
    '/group-scenarios?limit=500', '/group-scenarios/status', '/group-scenarios/setting-fields', '/group-scenarios/public-contact-inbox',
  ];
  for (const path of paths) {
    const res = await send('get', path);
    expect([path, res.status]).toEqual([path, 200]);
    expect([path, camelKeys(res.body)]).toEqual([path, []]);
  }
  expect(sent.filter((q) => /\bAS "[a-z]+[A-Z]/i.test(q.sql) && /AS "[a-z]*[A-Z]/.test(q.sql))).toEqual([]);
});

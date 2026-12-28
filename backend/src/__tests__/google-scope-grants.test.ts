/**
 * The permission check: one token exchange per scope tells which features
 * Google granted, and one small read per API tells whether that API is turned
 * on in the Cloud project. A feature is on only when every scope it needs was
 * granted and its API answered; an unanswered check is never read as on.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const decode = jest.fn<(v: unknown) => any>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({ decodeServiceAccountKey: decode }));

const { GoogleScopeGrantsService, API_PROBES } = await import('../services/google-scope-grants.service.js');
const { buildPermissionStatus, classifyGrantError, classifyApiError } = await import('../lib/google-permissions.js');
const { PERMISSION_FEATURES, DELEGATION_SCOPES, REQUIRED_SCOPES, GOOGLE_API_LIST, GOOGLE_APIS } = await import('../config/google-scopes.js');

const NOW = new Date('2026-12-01T12:00:00Z');
const G = 'https://www.googleapis.com/auth/';
const refused = () => Object.assign(new Error('unauthorized_client'), {
  response: { data: { error: 'unauthorized_client', error_description: 'Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.' } },
});
const grant = (scope: string, granted: boolean | null) => ({ scope, granted, error: null as string | null, checkedAt: NOW.toISOString() });
const apiState = (api: string, enabled: boolean | null) => ({ api, enabled, error: null as string | null, checkedAt: NOW.toISOString() });
const allApisOn = () => GOOGLE_API_LIST.map((a) => apiState(a.id, true));
// What Google answers when an API is turned off in the Cloud project.
const serviceDisabled = (api: string) => Object.assign(new Error('403'), {
  response: { status: 403, data: { error: {
    code: 403, status: 'PERMISSION_DENIED',
    message: `${api} has not been used in project 123 before or it is disabled. Enable it by visiting the console.`,
    errors: [{ reason: 'accessNotConfigured' }],
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED' }],
  } } },
});
const okApis = async (): Promise<void> => undefined;

beforeEach(() => {
  query.mockReset().mockImplementation(async (sql: any) =>
    String(sql).includes('FROM gw_credentials') ? { rows: [{ service_account_key: 'enc', admin_email: 'admin@example.test', domain: 'example.test' }] } : { rows: [], rowCount: 1 });
  decode.mockReset().mockReturnValue({ client_email: 'helios@example.iam.gserviceaccount.com', private_key: 'k', project_id: 'example-project' });
});

describe('classifyGrantError', () => {
  it("reads Google's unauthorized_client as not granted", () => {
    expect(classifyGrantError(refused())).toMatchObject({ granted: false });
  });

  it('reads anything else as unknown, never as granted or refused', () => {
    expect(classifyGrantError(new Error('ETIMEDOUT'))).toMatchObject({ granted: null, error: 'ETIMEDOUT' });
    expect(classifyGrantError({ response: { data: { error: 'invalid_grant', error_description: 'Invalid JWT' } } })).toMatchObject({ granted: null });
  });
});

describe('classifyApiError', () => {
  it('reads SERVICE_DISABLED as turned off', () => {
    expect(classifyApiError(serviceDisabled('groupssettings.googleapis.com'))).toMatchObject({ enabled: false });
  });

  it('reads any other answer from the API as on', () => {
    expect(classifyApiError({ response: { status: 404, data: { error: { code: 404, message: 'Resource Not Found: groupUniqueId' } } } })).toEqual({ enabled: true, error: null });
    expect(classifyApiError({ response: { status: 403, data: { error: { code: 403, message: 'Not Authorized to access this resource/api' } } } })).toEqual({ enabled: true, error: null });
  });

  it('never reads a token refusal, a scope refusal or a network failure as on', () => {
    expect(classifyApiError(refused())).toMatchObject({ enabled: null });
    // Google answers a wrong-scope token before it looks at the API (seen live).
    expect(classifyApiError({ response: { status: 403, data: { error: {
      code: 403, status: 'PERMISSION_DENIED', message: 'Request had insufficient authentication scopes.',
      errors: [{ reason: 'insufficientPermissions' }],
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }],
    } } } })).toMatchObject({ enabled: null });
    expect(classifyApiError(new Error('ETIMEDOUT'))).toMatchObject({ enabled: null, error: 'ETIMEDOUT' });
  });
});

describe('buildPermissionStatus', () => {
  it('is "not checked" before any check, never "granted"', () => {
    const s = buildPermissionStatus(PERMISSION_FEATURES, []);
    expect(s.checked_at).toBeNull();
    expect(new Set(s.features.map((f) => f.status))).toEqual(new Set(['not_checked']));
  });

  it('turns a feature on only when every scope it needs was granted', () => {
    const grants = DELEGATION_SCOPES.map((s) => grant(s, s !== `${G}drive.readonly`));
    const s = buildPermissionStatus(PERMISSION_FEATURES, grants, allApisOn());
    const drive = s.features.find((f) => f.id === 'drive')!;
    expect(drive).toMatchObject({ status: 'missing', missing: [`${G}drive.readonly`] });
    expect(s.features.filter((f) => f.status !== 'granted').map((f) => f.id)).toEqual(['drive']);
    expect(s.missing).toEqual([`${G}drive.readonly`]);
  });

  it('keeps an unanswered scope as unknown', () => {
    const grants = DELEGATION_SCOPES.map((s) => grant(s, s === `${G}ediscovery` ? null : true));
    expect(buildPermissionStatus(PERMISSION_FEATURES, grants, allApisOn()).features.find((f) => f.id === 'vault')!.status).toBe('unknown');
  });

  it('reads a granted feature whose API is off as off, with one link that turns the API on', () => {
    const grants = DELEGATION_SCOPES.map((s) => grant(s, true));
    const apis = GOOGLE_API_LIST.map((a) => apiState(a.id, a.id !== GOOGLE_APIS.groupsSettings.id));
    const s = buildPermissionStatus(PERMISSION_FEATURES, grants, apis, 'example-project');
    expect(s.features.find((f) => f.id === 'group_settings')).toMatchObject({ status: 'api_off', missing: [], api: { name: 'Groups Settings API', enabled: false, checked: true } });
    expect(s.features.filter((f) => f.status !== 'granted').map((f) => f.id)).toEqual(['group_settings']);
    expect(s.apis_off).toEqual([GOOGLE_APIS.groupsSettings]);
    expect(s.enable_apis_link).toBe('https://console.cloud.google.com/flows/enableapi?apiid=groupssettings.googleapis.com&project=example-project');
  });

  it('lists an API once even when several features need it', () => {
    const grants = DELEGATION_SCOPES.map((s) => grant(s, true));
    const apis = GOOGLE_API_LIST.map((a) => apiState(a.id, a.id !== GOOGLE_APIS.admin.id));
    const s = buildPermissionStatus(PERMISSION_FEATURES, grants, apis, null);
    expect(s.apis_off).toEqual([GOOGLE_APIS.admin]);
    expect(s.features.filter((f) => f.status === 'api_off').length).toBeGreaterThan(1);
    expect(s.enable_apis_link).toBe('https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com');
  });

  it('never reads a feature as on before its API was checked, or when the API check could not tell', () => {
    const grants = DELEGATION_SCOPES.map((s) => grant(s, true));
    expect(buildPermissionStatus(PERMISSION_FEATURES, grants).features.find((f) => f.id === 'core')!.status).toBe('not_checked');
    const apis = GOOGLE_API_LIST.map((a) => apiState(a.id, a.id === GOOGLE_APIS.vault.id ? null : true));
    expect(buildPermissionStatus(PERMISSION_FEATURES, grants, apis).features.find((f) => f.id === 'vault')!.status).toBe('unknown');
    expect(buildPermissionStatus(PERMISSION_FEATURES, grants, apis).enable_apis_link).toBeNull();
  });

  it('reports the oldest check time', () => {
    const grants = [grant(`${G}ediscovery`, true), { ...grant(`${G}drive`, true), checkedAt: '2026-11-30T00:00:00.000Z' }];
    expect(buildPermissionStatus(PERMISSION_FEATURES, grants).checked_at).toBe('2026-11-30T00:00:00.000Z');
  });
});

describe('GoogleScopeGrantsService', () => {
  it('asks Google for each scope on its own and stores every answer', async () => {
    const asked: string[][] = [];
    const svc = new GoogleScopeGrantsService(async (_c, subject, scope) => {
      expect(subject).toBe('admin@example.test');
      asked.push([scope]);
      if (scope === `${G}ediscovery`) throw refused();
    }, okApis);
    const s = await svc.check('org-1', NOW);
    expect(asked).toEqual(DELEGATION_SCOPES.map((x) => [x]));
    const inserts = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO google_scope_grants'));
    expect(inserts).toHaveLength(DELEGATION_SCOPES.length);
    expect(inserts.find(([, p]) => (p as any[])[1] === `${G}ediscovery`)![1]).toEqual(['org-1', `${G}ediscovery`, false, expect.stringContaining('unauthorized_client'), NOW]);
    expect(s!.features.find((f) => f.id === 'vault')!.status).toBe('missing');
    expect(s!.features.find((f) => f.id === 'core')!.status).toBe('granted');
  });

  it('a network failure leaves the scope unknown and never throws', async () => {
    const svc = new GoogleScopeGrantsService(async (_c, _s, scope) => { if (scope === REQUIRED_SCOPES[0]) throw new Error('ECONNRESET'); }, okApis);
    const s = await svc.check('org-1', NOW);
    expect(s!.features.find((f) => f.id === 'core')!.status).toBe('unknown');
  });

  it('returns null when Google Workspace is not connected', async () => {
    query.mockResolvedValue({ rows: [] });
    const probe = jest.fn<(...a: any[]) => Promise<void>>();
    expect(await new GoogleScopeGrantsService(probe as any).check('org-1', NOW)).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('checks at most once a day on the scheduler', async () => {
    const probe = jest.fn<(...a: any[]) => Promise<void>>().mockResolvedValue(undefined);
    const svc = new GoogleScopeGrantsService(probe as any, okApis);
    expect(await svc.checkIfDue('org-1', NOW)).not.toBeNull();
    expect(await svc.checkIfDue('org-1', new Date(NOW.getTime() + 23 * 3600_000))).toBeNull();
    expect(await svc.checkIfDue('org-1', new Date(NOW.getTime() + 25 * 3600_000))).not.toBeNull();
  });

  it('checks each API once, with a granted permission, and stores the answer', async () => {
    const calls: Array<[string, string]> = [];
    const svc = new GoogleScopeGrantsService(async (): Promise<void> => undefined, async (_c, subject, scope, url) => {
      expect(subject).toBe('admin@example.test');
      calls.push([scope, url]);
      if (url.includes('/groups/v1/groups/')) throw serviceDisabled('groupssettings.googleapis.com');
    });
    const s = await svc.check('org-1', NOW);
    expect(calls).toHaveLength(GOOGLE_API_LIST.length);
    expect(calls.find(([, u]) => u.includes('licensing'))![1]).toContain('customerId=example.test');
    const inserts = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO google_api_status'));
    expect(inserts.map(([, p]) => (p as any[])[1])).toEqual(GOOGLE_API_LIST.map((a) => a.id));
    expect(inserts.find(([, p]) => (p as any[])[1] === 'groupssettings.googleapis.com')![1]).toEqual(['org-1', 'groupssettings.googleapis.com', false, expect.stringContaining('has not been used'), NOW]);
    expect(s!.features.find((f) => f.id === 'group_settings')!.status).toBe('api_off');
    expect(s!.features.find((f) => f.id === 'core')!.status).toBe('granted');
    expect(s!.enable_apis_link).toBe('https://console.cloud.google.com/flows/enableapi?apiid=groupssettings.googleapis.com&project=example-project');
  });

  it('does not call an API whose permission was refused, and leaves it unknown', async () => {
    const apiProbe = jest.fn<(...a: any[]) => Promise<void>>().mockResolvedValue(undefined);
    const svc = new GoogleScopeGrantsService(async (_c, _s, scope) => { if (scope === `${G}ediscovery`) throw refused(); }, apiProbe as any);
    const s = await svc.check('org-1', NOW);
    expect(apiProbe.mock.calls.some((c) => String(c[3]).includes('vault'))).toBe(false);
    expect(s!.features.find((f) => f.id === 'vault')).toMatchObject({ status: 'missing', api: { enabled: null, checked: true } });
  });

  it('loads the stored answers as features', async () => {
    query.mockImplementation(async (sql: any) => {
      const q = String(sql);
      if (q.includes('FROM google_scope_grants')) return { rows: [{ scope: `${G}ediscovery`, granted: false, error: 'unauthorized_client', checked_at: NOW }] };
      if (q.includes('FROM google_api_status')) return { rows: [{ api: 'groupssettings.googleapis.com', enabled: false, error: 'disabled', checked_at: NOW }] };
      if (q.includes('FROM gw_credentials')) return { rows: [{ service_account_key: 'enc' }] };
      return { rows: [] };
    });
    const s = await new GoogleScopeGrantsService().load('org-1');
    expect(s.features.find((f) => f.id === 'vault')).toMatchObject({ status: 'missing', missing: [`${G}ediscovery`] });
    expect(s.features.find((f) => f.id === 'group_settings')!.status).toBe('api_off');
    expect(s.features.find((f) => f.id === 'core')!.status).toBe('not_checked');
    expect(s.project_id).toBe('example-project');
  });
});

describe('API checks', () => {
  it('every API in the catalogue has a check, using a permission of a feature that needs that API', () => {
    for (const api of GOOGLE_API_LIST) {
      const spec = API_PROBES[api.id];
      expect([api.id, !!spec]).toEqual([api.id, true]);
      const scopes = PERMISSION_FEATURES.filter((f) => f.api.id === api.id).flatMap((f) => f.scopes.map((x) => x.scope));
      expect([api.id, scopes.includes(spec.scope)]).toEqual([api.id, true]);
      expect(spec.url({ domain: 'example.test', adminEmail: 'admin@example.test' })).toMatch(/^https:\/\//);
    }
    expect(Object.keys(API_PROBES).sort()).toEqual(GOOGLE_API_LIST.map((a) => a.id).sort());
  });
});

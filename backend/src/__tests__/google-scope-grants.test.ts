/**
 * The permission check: one token exchange per scope tells which features
 * Google granted. A feature is on only when every scope it needs was granted;
 * an unanswered check is never read as granted.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const decode = jest.fn<(v: unknown) => any>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({ decodeServiceAccountKey: decode }));

const { GoogleScopeGrantsService } = await import('../services/google-scope-grants.service.js');
const { buildPermissionStatus, classifyGrantError } = await import('../lib/google-permissions.js');
const { PERMISSION_FEATURES, DELEGATION_SCOPES, REQUIRED_SCOPES } = await import('../config/google-scopes.js');

const NOW = new Date('2026-12-01T12:00:00Z');
const G = 'https://www.googleapis.com/auth/';
const refused = () => Object.assign(new Error('unauthorized_client'), {
  response: { data: { error: 'unauthorized_client', error_description: 'Client is unauthorized to retrieve access tokens using this method, or client not authorized for any of the scopes requested.' } },
});
const grant = (scope: string, granted: boolean | null) => ({ scope, granted, error: null as string | null, checkedAt: NOW.toISOString() });

beforeEach(() => {
  query.mockReset().mockImplementation(async (sql: any) =>
    String(sql).includes('FROM gw_credentials') ? { rows: [{ service_account_key: 'enc', admin_email: 'admin@example.test' }] } : { rows: [], rowCount: 1 });
  decode.mockReset().mockReturnValue({ client_email: 'helios@example.iam.gserviceaccount.com', private_key: 'k' });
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

describe('buildPermissionStatus', () => {
  it('is "not checked" before any check, never "granted"', () => {
    const s = buildPermissionStatus(PERMISSION_FEATURES, []);
    expect(s.checkedAt).toBeNull();
    expect(new Set(s.features.map((f) => f.status))).toEqual(new Set(['not_checked']));
  });

  it('turns a feature on only when every scope it needs was granted', () => {
    const grants = DELEGATION_SCOPES.map((s) => grant(s, s !== `${G}drive.readonly`));
    const s = buildPermissionStatus(PERMISSION_FEATURES, grants);
    const drive = s.features.find((f) => f.id === 'drive')!;
    expect(drive).toMatchObject({ status: 'missing', missing: [`${G}drive.readonly`] });
    expect(s.features.filter((f) => f.status !== 'granted').map((f) => f.id)).toEqual(['drive']);
    expect(s.missing).toEqual([`${G}drive.readonly`]);
  });

  it('keeps an unanswered scope as unknown', () => {
    const grants = DELEGATION_SCOPES.map((s) => grant(s, s === `${G}ediscovery` ? null : true));
    expect(buildPermissionStatus(PERMISSION_FEATURES, grants).features.find((f) => f.id === 'vault')!.status).toBe('unknown');
  });

  it('reports the oldest check time', () => {
    const grants = [grant(`${G}ediscovery`, true), { ...grant(`${G}drive`, true), checkedAt: '2026-11-30T00:00:00.000Z' }];
    expect(buildPermissionStatus(PERMISSION_FEATURES, grants).checkedAt).toBe('2026-11-30T00:00:00.000Z');
  });
});

describe('GoogleScopeGrantsService', () => {
  it('asks Google for each scope on its own and stores every answer', async () => {
    const asked: string[][] = [];
    const svc = new GoogleScopeGrantsService(async (_c, subject, scope) => {
      expect(subject).toBe('admin@example.test');
      asked.push([scope]);
      if (scope === `${G}ediscovery`) throw refused();
    });
    const s = await svc.check('org-1', NOW);
    expect(asked).toEqual(DELEGATION_SCOPES.map((x) => [x]));
    const inserts = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO google_scope_grants'));
    expect(inserts).toHaveLength(DELEGATION_SCOPES.length);
    expect(inserts.find(([, p]) => (p as any[])[1] === `${G}ediscovery`)![1]).toEqual(['org-1', `${G}ediscovery`, false, expect.stringContaining('unauthorized_client'), NOW]);
    expect(s!.features.find((f) => f.id === 'vault')!.status).toBe('missing');
    expect(s!.features.find((f) => f.id === 'core')!.status).toBe('granted');
  });

  it('a network failure leaves the scope unknown and never throws', async () => {
    const svc = new GoogleScopeGrantsService(async (_c, _s, scope) => { if (scope === REQUIRED_SCOPES[0]) throw new Error('ECONNRESET'); });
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
    const svc = new GoogleScopeGrantsService(probe as any);
    expect(await svc.checkIfDue('org-1', NOW)).not.toBeNull();
    expect(await svc.checkIfDue('org-1', new Date(NOW.getTime() + 23 * 3600_000))).toBeNull();
    expect(await svc.checkIfDue('org-1', new Date(NOW.getTime() + 25 * 3600_000))).not.toBeNull();
  });

  it('loads the stored answers as features', async () => {
    query.mockResolvedValue({ rows: [{ scope: `${G}ediscovery`, granted: false, error: 'unauthorized_client', checked_at: NOW }] });
    const s = await new GoogleScopeGrantsService().load('org-1');
    expect(s.features.find((f) => f.id === 'vault')).toMatchObject({ status: 'missing', missing: [`${G}ediscovery`] });
    expect(s.features.find((f) => f.id === 'core')!.status).toBe('not_checked');
  });
});

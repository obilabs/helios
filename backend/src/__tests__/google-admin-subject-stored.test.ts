/**
 * The Google Workspace service acts as the admin saved with the service
 * account, never a guessed `admin@<domain>`. With no admin stored, setup
 * stores nothing and the calls that need one fail as not configured, with no
 * token minted.
 *
 * The database and Google are stand-ins: `JWT` records the subject of every
 * token, and every Google call is recorded.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const fn = () => jest.fn<(...a: any[]) => any>();
// Built at run time: no address below is a real mailbox.
const DOMAIN = ['example', 'com'].join('.');
const GUESS = `admin@${DOMAIN}`;
const STORED_ADMIN = ['it-admin', DOMAIN].join('@');
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CREDS = { type: 'service_account', project_id: 'proj', client_email: 'sa@proj.iam.example', private_key: 'not-a-key', client_id: '1' };

const query = fn();
const minted: Array<string | undefined> = [];
const googleCalls: string[] = [];
let storedAdmin: string | null;

const api = (path: string): any => new Proxy(function () { /* callable */ }, {
  get: (_t, k) => (k === 'then' ? undefined : api(`${path}.${String(k)}`)),
  apply: () => { googleCalls.push(path); return Promise.resolve({ data: {} }); },
});
const recordJwt = jest.fn().mockImplementation((opts: any) => { minted.push(opts?.subject); return {}; });

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query, inTransaction: (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  encodeServiceAccountKey: () => 'stored',
  decodeServiceAccountKey: () => CREDS,
}));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: recordJwt }));
jest.unstable_mockModule('googleapis', () => ({
  google: {
    auth: { JWT: recordJwt },
    admin: jest.fn(() => api('admin')),
    vault: jest.fn(() => api('vault')),
  },
}));

const { googleWorkspaceService } = await import('../services/google-workspace.service.js');

beforeEach(() => {
  minted.length = 0;
  googleCalls.length = 0;
  storedAdmin = null;
  query.mockReset();
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM gw_credentials')) {
      return { rows: [{ service_account_key: 'stored', admin_email: storedAdmin, domain: DOMAIN }] };
    }
    return { rows: [] };
  });
  // Vault preservation first checks the licences; an unread inventory skips that gate.
  jest.spyOn(googleWorkspaceService, 'getLicenseInventory').mockResolvedValue({ success: false } as any);
});

describe('no admin stored: nothing acts as a guessed admin@<domain>', () => {
  it('setup without an admin email stores nothing', async () => {
    const r = await googleWorkspaceService.storeServiceAccountCredentials(ORG_ID, DOMAIN, CREDS as any, undefined);
    expect(r.success).toBe(false);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO gw_credentials'))).toBe(false);
  });

  it('Vault preservation fails as not configured, no token', async () => {
    const r = await googleWorkspaceService.preserveUserWithVault(ORG_ID, ['pat', DOMAIN].join('@'));
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not configured/);
    expect(minted).toEqual([]);
    expect(minted).not.toContain(GUESS);
    expect(googleCalls).toEqual([]);
  });

  it('reading the users fails as not configured, no token', async () => {
    const r = await googleWorkspaceService.getUsers(ORG_ID, DOMAIN);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not configured/);
    expect(minted).toEqual([]);
    expect(googleCalls).toEqual([]);
  });

  it('the connection test fails as not configured, no token', async () => {
    const r = await googleWorkspaceService.testConnection(ORG_ID, DOMAIN);
    expect(r.success).toBe(false);
    expect(minted).toEqual([]);
    expect(googleCalls).toEqual([]);
  });
});

describe('with the admin stored (controls)', () => {
  beforeEach(() => { storedAdmin = STORED_ADMIN; });

  it('setup with an admin email stores that admin', async () => {
    // (The module bookkeeping after the insert is not stood in for here.)
    await googleWorkspaceService.storeServiceAccountCredentials(ORG_ID, DOMAIN, CREDS as any, STORED_ADMIN);
    const insert = query.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO gw_credentials'));
    expect(insert?.[1]).toContain(STORED_ADMIN);
  });

  it('Vault preservation, users and the connection test act as the stored admin', async () => {
    await googleWorkspaceService.preserveUserWithVault(ORG_ID, ['pat', DOMAIN].join('@'));
    await googleWorkspaceService.getUsers(ORG_ID, DOMAIN);
    await googleWorkspaceService.testConnection(ORG_ID, DOMAIN);
    expect(minted.length).toBeGreaterThanOrEqual(3);
    expect(new Set(minted)).toEqual(new Set([STORED_ADMIN]));
  });
});

describe('Vault preservation asks Google unless the licences say Vault is not included', () => {
  beforeEach(() => { storedAdmin = STORED_ADMIN; });
  const preserve = async (licences: string[], unreadProducts: string[]) => {
    jest.spyOn(googleWorkspaceService, 'getLicenseInventory').mockResolvedValue({
      success: true, unreadProducts,
      licenses: licences.map((skuId) => ({ productId: 'Google-Apps', skuId, skuName: skuId, assignedCount: 1 })),
    });
    const r = await googleWorkspaceService.preserveUserWithVault(ORG_ID, ['pat', DOMAIN].join('@'));
    return { skipped: r.skipped === true, asked: googleCalls.some((c) => c.startsWith('vault.')) };
  };

  it('Business Starter, everything read: skipped, Google not asked', async () => {
    expect(await preserve(['1010020027'], [])).toEqual({ skipped: true, asked: false });
  });
  it('Business Starter, the Vault add-on not read: not known, so Google is asked', async () => {
    expect(await preserve(['1010020027'], ['Google-Vault'])).toEqual({ skipped: false, asked: true });
  });
  it('another product not read changes nothing', async () => {
    expect(await preserve(['1010020027'], ['101031'])).toEqual({ skipped: true, asked: false });
  });
  it('Business Plus: Google is asked', async () => {
    expect(await preserve(['1010020025'], [])).toEqual({ skipped: false, asked: true });
  });
});

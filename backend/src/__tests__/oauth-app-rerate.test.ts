/**
 * An app's access level comes from every permission people currently grant it,
 * not from whichever person's grant was synced last, and the permissions listed
 * for the app are the same ones the level was worked out from.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { OAuthTokenSyncService } = await import('../services/oauth-token-sync.service.js');

const SIGN_IN = ['openid', 'https://www.googleapis.com/auth/userinfo.email'];
const MAIL = 'https://mail.google.com/';

function appsQuery(rows: any[]) {
  query.mockImplementation(async (sql: any) =>
    String(sql).includes('FROM connected_apps a') ? { rows } : { rows: [] },
  );
}

function updates() {
  return query.mock.calls
    .filter(([sql]) => String(sql).includes('UPDATE connected_apps SET risk_level'))
    .map(([, params]) => params as any[]);
}

describe('rerateApps', () => {
  beforeEach(() => query.mockReset());

  it('rates from the union of everyone’s grants and lists that union', async () => {
    appsQuery([
      // One person granted sign-in only, another full mail: the union is high,
      // and the listed permissions must include the mail permission.
      { client_id: 'mailer', risk_level: 'low', stored_scopes: SIGN_IN, granted_scopes: [...SIGN_IN, MAIL] },
    ]);
    const changed = await new OAuthTokenSyncService().rerateApps('org-1');
    expect(changed).toBe(1);
    expect(updates()).toEqual([['org-1', 'mailer', 'high', [...SIGN_IN, MAIL]]]);
  });

  it('writes nothing when the level and the list already agree', async () => {
    appsQuery([
      { client_id: 'signin-app', risk_level: 'low', stored_scopes: [...SIGN_IN].reverse(), granted_scopes: SIGN_IN },
    ]);
    expect(await new OAuthTokenSyncService().rerateApps('org-1')).toBe(0);
    expect(updates()).toEqual([]);
  });

  it('re-rates an app rated by name before', async () => {
    appsQuery([{ client_id: 'renamed', risk_level: 'high', stored_scopes: SIGN_IN, granted_scopes: SIGN_IN }]);
    await new OAuthTokenSyncService().rerateApps('org-1');
    expect(updates()).toEqual([['org-1', 'renamed', 'low', SIGN_IN]]);
  });

  it('uses the stored list for an app nobody holds any more', async () => {
    appsQuery([{ client_id: 'gone', risk_level: 'low', stored_scopes: [MAIL], granted_scopes: null }]);
    await new OAuthTokenSyncService().rerateApps('org-1');
    expect(updates()).toEqual([['org-1', 'gone', 'high', [MAIL]]]);
  });

  it('marks an app with no permissions at all as not classified', async () => {
    appsQuery([{ client_id: 'empty', risk_level: 'low', stored_scopes: null, granted_scopes: null }]);
    await new OAuthTokenSyncService().rerateApps('org-1');
    expect(updates()).toEqual([['org-1', 'empty', 'unknown', []]]);
  });
});

describe('token sync', () => {
  beforeEach(() => query.mockReset());

  it('no longer overwrites an app’s level with the last person’s grant', async () => {
    const s = new OAuthTokenSyncService();
    jest.spyOn(s as any, 'getAdminClient').mockResolvedValue({
      admin: { tokens: { list: async () => ({ data: { items: [{ clientId: 'app-1', displayText: 'App', scopes: SIGN_IN }] } }) } },
      domain: 'corp.test',
    } as never);
    query.mockResolvedValue({ rows: [] });
    await s.syncUserTokens('org-1', 'pat@corp.test');
    const upsert = query.mock.calls.map(([sql]) => String(sql)).find((sql) => sql.includes('INSERT INTO connected_apps'))!;
    const onConflict = upsert.slice(upsert.indexOf('ON CONFLICT'));
    expect(onConflict).not.toMatch(/risk_level\s*=/);
  });

  it('finishes the sync and counts an error when re-rating fails', async () => {
    const s = new OAuthTokenSyncService();
    jest.spyOn(s, 'rerateApps').mockRejectedValue(new Error('db down'));
    query.mockImplementation(async (sql: any) =>
      String(sql).includes('COUNT(*)') ? { rows: [{ count: '0' }] } : { rows: [] },
    );
    const result = await s.syncAllTokens('org-1');
    expect(result).toMatchObject({ success: true, errors: 1 });
  });
});

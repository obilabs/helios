/**
 * An app's access level comes from every permission people currently grant it,
 * not from whichever person's grant was synced last.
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

function updates() {
  return query.mock.calls
    .filter(([sql]) => String(sql).includes('UPDATE oauth_apps SET risk_level'))
    .map(([, params]) => params as any[]);
}

describe('rerateApps', () => {
  beforeEach(() => query.mockReset());

  it('rates from the union of everyone’s permissions and updates only changed apps', async () => {
    query.mockImplementation(async (sql: any) => {
      if (String(sql).includes('FROM oauth_apps a')) {
        return {
          rows: [
            // One person granted sign-in only, another full mail: the union is high.
            { client_id: 'mailer', risk_level: 'low', scopes: [...SIGN_IN, MAIL] },
            // Already correct: no write.
            { client_id: 'signin-app', risk_level: 'low', scopes: SIGN_IN },
            // Was rated by name; sign-in only is low.
            { client_id: 'renamed', risk_level: 'high', scopes: SIGN_IN },
          ],
        };
      }
      return { rows: [] };
    });

    const changed = await new OAuthTokenSyncService().rerateApps('org-1');

    expect(changed).toBe(2);
    expect(updates()).toEqual([
      ['org-1', 'mailer', 'high'],
      ['org-1', 'renamed', 'low'],
    ]);
  });

  it('marks an app with no known permissions as not classified', async () => {
    query.mockImplementation(async (sql: any) =>
      String(sql).includes('FROM oauth_apps a')
        ? { rows: [{ client_id: 'empty', risk_level: 'low', scopes: null }] }
        : { rows: [] },
    );
    await new OAuthTokenSyncService().rerateApps('org-1');
    expect(updates()).toEqual([['org-1', 'empty', 'unknown']]);
  });

  it('reads permissions from current grants, falling back to the stored list', async () => {
    query.mockResolvedValue({ rows: [] });
    await new OAuthTokenSyncService().rerateApps('org-1');
    const [sql, params] = query.mock.calls[0];
    expect(String(sql)).toMatch(/user_oauth_tokens/);
    expect(String(sql)).toMatch(/COALESCE\(/);
    expect(params).toEqual(['org-1']);
  });
});

/**
 * A revoke that succeeded at Google is reported as revoked even when Helios's
 * own copy cannot be updated afterwards; a revoke Google refused is a failure.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { OAuthTokenSyncService } = await import('../services/oauth-token-sync.service.js');

const tokensDelete = jest.fn<(args: any) => Promise<any>>();

function service() {
  const s = new OAuthTokenSyncService();
  jest.spyOn(s as any, 'getAdminClient').mockResolvedValue({ admin: { tokens: { delete: tokensDelete } }, domain: 'corp.test' } as never);
  return s;
}

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
  tokensDelete.mockReset().mockResolvedValue({});
});

describe('revokeToken', () => {
  it('succeeds when Google and the local copy both update', async () => {
    expect(await service().revokeToken('org-1', 'pat@corp.test', 'app-1')).toEqual({ success: true });
  });

  it('is a failure when Google refuses, and the local copy is untouched', async () => {
    tokensDelete.mockRejectedValueOnce(new Error('denied'));
    expect(await service().revokeToken('org-1', 'pat@corp.test', 'app-1')).toEqual({ success: false, error: 'denied' });
    expect(query).not.toHaveBeenCalled();
  });

  it('is still revoked when only the local copy fails to update', async () => {
    query.mockRejectedValueOnce(new Error('db down'));
    expect(await service().revokeToken('org-1', 'pat@corp.test', 'app-1')).toEqual({ success: true, cleanupError: 'db down' });
  });
});

describe('revokeAppFromAll', () => {
  it('counts a person revoked at Google as revoked, and lists the clean-up failure', async () => {
    const s = service();
    query.mockImplementation(async (sql: any) => {
      if (String(sql).includes('SELECT user_email')) return { rows: [{ user_email: 'pat@corp.test' }] };
      if (String(sql).includes('DELETE FROM user_oauth_tokens')) throw new Error('db down');
      return { rows: [] };
    });
    const result = await s.revokeAppFromAll('org-1', 'app-1');
    expect(result).toMatchObject({ success: true, revokedCount: 1, failedCount: 0, cleanupErrors: ['pat@corp.test: db down'] });
  });

  it('is a failure with no one revoked when the people cannot be listed', async () => {
    query.mockRejectedValueOnce(new Error('db down'));
    const result = await service().revokeAppFromAll('org-1', 'app-1');
    expect(result).toMatchObject({ success: false, revokedCount: 0, failedCount: 0, errors: ['db down'] });
  });
});

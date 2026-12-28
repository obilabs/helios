/**
 * The Microsoft 365 connection test reads one user and one group to prove
 * access. It used to report those as a user and group count (always 0 or 1).
 */
import { jest, describe, it, expect } from '@jest/globals';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn(async () => ({ rows: [] })) } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { microsoftGraphService } = await import('../services/microsoft-graph.service.js');

describe('Microsoft testConnection', () => {
  it('reports the organization and no count from a sample', async () => {
    const answers: Record<string, any> = {
      '/organization': { value: [{ id: 't', displayName: 'Example Ltd' }] },
      '/users': { value: [{ id: 'u1' }] },
      '/groups': { value: [{ id: 'g1' }] },
    };
    const paths: string[] = [];
    const client = {
      api: (path: string) => {
        paths.push(path);
        const req: any = { select: () => req, top: () => req, get: async () => answers[path] };
        return req;
      },
    };
    jest.spyOn(microsoftGraphService as any, 'createClient').mockReturnValue(client);

    const r = await microsoftGraphService.testConnection({ microsoftTenantId: 't', clientId: 'c', clientSecret: 's' });

    expect(r.success).toBe(true);
    expect(paths).toEqual(['/organization', '/users', '/groups']);
    expect(r.details).toEqual({ microsoft_tenant_id: 't', display_name: 'Example Ltd' });
  });
});

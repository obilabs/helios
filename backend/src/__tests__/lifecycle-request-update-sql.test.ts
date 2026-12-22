/**
 * lifecycleRequestService.updateRequest names only allow-listed columns in
 * its SQL, and refuses any other key before it queries.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(sql: string, values?: any[]) => Promise<any>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({ lifecycleLogService: {} }));
jest.unstable_mockModule('../services/lifecycle-notification.service.js', () => ({ LifecycleNotificationService: class {} }));

const { lifecycleRequestService } = await import('../services/lifecycle-request.service.js');

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [{ id: 'r1' }] });
});

describe('updateRequest', () => {
  it('sets the known fields it was given', async () => {
    await lifecycleRequestService.updateRequest('r1', 'org-1', { job_title_name: 'Engineer', metadata: { a: 1 } });
    const [sql, values] = query.mock.calls[0];
    expect(String(sql)).toMatch(/SET job_title_name = \$1, metadata = \$2, updated_at = NOW\(\)/);
    expect(values).toEqual(['Engineer', '{"a":1}', 'r1', 'org-1']);
  });

  it.each([
    [{ status: 'approved' }],
    [{ organization_id: 'org-2', job_title_name: 'x' }],
    [{ 'job_title_name = job_title_name, status': 'x' }],
  ])('refuses %j without querying', async (body) => {
    await expect(lifecycleRequestService.updateRequest('r1', 'org-1', body as any)).rejects.toThrow(/updatable field/);
    expect(query).not.toHaveBeenCalled();
  });
});

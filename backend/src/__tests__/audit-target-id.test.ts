/**
 * A Google id passed as the audit target is kept, not allowed to fail the write.
 *
 * On a real tenant (2026-12-01) every group created from a scenario logged
 * "Audit write failed": the route passed Google's group id (short hex) into
 * target_id, a uuid column, so the creation went unrecorded.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { securityAudit, normaliseAuditTarget } = await import('../services/security-audit.service.js');

const UUID = '3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b';

describe('normaliseAuditTarget', () => {
  it('keeps a uuid as the target id', () => {
    expect(normaliseAuditTarget(UUID, 'a@example.com')).toEqual({ targetId: UUID, targetIdentifier: 'a@example.com' });
  });
  it('moves a Google id into the identifier, next to the email', () => {
    expect(normaliseAuditTarget('03j2qqm33c5fl2k', 'sales@example.com')).toEqual({
      targetId: null,
      targetIdentifier: 'sales@example.com (03j2qqm33c5fl2k)',
    });
  });
  it('uses the Google id as the identifier when there is no other', () => {
    expect(normaliseAuditTarget('03j2qqm33c5fl2k', null)).toEqual({ targetId: null, targetIdentifier: '03j2qqm33c5fl2k' });
  });
  it('leaves an absent target absent', () => {
    expect(normaliseAuditTarget(undefined, undefined)).toEqual({ targetId: null, targetIdentifier: null });
  });
});

describe('insert', () => {
  beforeEach(() => query.mockReset().mockResolvedValue({ rows: [{ id: 'row-1' }] }));

  it('writes a Google group id into target_identifier, never target_id', async () => {
    const id = await securityAudit.log({
      action: 'group.create', organizationId: 'org-1', outcome: 'success',
      targetType: 'group', targetId: '03j2qqm33c5fl2k', targetIdentifier: 'sales@example.com',
    } as any);
    expect(id).toBe('row-1');
    const params = query.mock.calls[0][1] as unknown[];
    expect(params[8]).toBeNull(); // target_id
    expect(params[9]).toBe('sales@example.com (03j2qqm33c5fl2k)'); // target_identifier
  });
});

/**
 * Small rules of the audit log's request handling: the request middleware's
 * target is the last id in the path (never the body), rows for requests
 * nobody signed in for are capped, and the list's filters are refused with a
 * reason when they are not single strings or dates.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const warn = jest.fn();
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() },
}));

const { pathTargetId, allowUnauthenticatedRow, resetUnauthenticatedCap, UNAUTHENTICATED_CAP } =
  await import('../middleware/audit.middleware.js');
const { auditLogFilterError } = await import('../lib/audit-log-filters.js');

const A = '11111111-2222-4333-8444-555555555555';
const B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('the request middleware target', () => {
  it('is the last id in the path', () => {
    expect(pathTargetId(`/api/v1/organization/access-groups/${A}/members/${B}`)).toBe(B);
    expect(pathTargetId(`/api/v1/organization/users/${A.toUpperCase()}/restore`)).toBe(A);
  });

  it('is none when the path has no id, whatever the body says', () => {
    expect(pathTargetId('/api/v1/organization/settings')).toBeNull();
  });
});

describe('rows for requests nobody signed in for', () => {
  beforeEach(() => {
    resetUnauthenticatedCap();
    warn.mockReset();
  });

  it('are capped per address, per minute', () => {
    const t = 1_000_000;
    for (let i = 0; i < UNAUTHENTICATED_CAP.perAddress; i++) expect(allowUnauthenticatedRow('198.51.100.1', t)).toBe(true);
    expect(allowUnauthenticatedRow('198.51.100.1', t)).toBe(false);
    expect(allowUnauthenticatedRow('198.51.100.2', t)).toBe(true);
    // A new minute starts again, and the skipped rows are reported.
    expect(allowUnauthenticatedRow('198.51.100.1', t + UNAUTHENTICATED_CAP.windowMs)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('capped'), { skipped: 1 });
  });

  it('are capped in all, across addresses', () => {
    const t = 5_000_000;
    let allowed = 0;
    for (let i = 0; i < UNAUTHENTICATED_CAP.total + 50; i++) {
      if (allowUnauthenticatedRow(`10.0.${Math.floor(i / 250)}.${i % 250}`, t)) allowed++;
    }
    expect(allowed).toBe(UNAUTHENTICATED_CAP.total);
  });
});

describe('audit list filters', () => {
  it('accepts single strings and dates', () => {
    expect(auditLogFilterError({ action: 'person.update', startDate: '2026-12-01', review: 'open' })).toBeNull();
  });

  it('refuses a repeated or structured parameter, a bad date and an unknown review word', () => {
    expect(auditLogFilterError({ action: ['a', 'b'] })).toMatch(/action/);
    expect(auditLogFilterError({ search: { $ne: 1 } })).toMatch(/search/);
    expect(auditLogFilterError({ endDate: 'yesterday' })).toMatch(/endDate/);
    expect(auditLogFilterError({ review: 'all' })).toMatch(/review/);
  });
});

/**
 * Seat totals from Google's customer usage report: which day is asked for, whose
 * date is kept, and what counts as "no total". Google's client is stood in for.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const get = jest.fn<(p: { date: string; parameters: string }) => Promise<any>>();
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: async () => ({ rows: [{ service_account_key: 'k', admin_email: 'admin@example.com', domain: 'example.com' }] }) },
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ client_email: 'sa@example.com', private_key: 'k' }), encodeServiceAccountKey: jest.fn(),
}));
jest.unstable_mockModule('googleapis', () => ({ google: { admin: () => ({ customerUsageReports: { get } }), options: (): void => undefined } }));

const { pacificDate, newestReportDates, notYetAvailableAfter, seatTotalsFrom } = await import('../lib/google-usage-report.js');
const { googleWorkspaceService } = await import('../services/google-workspace.service.js');

const NOW = new Date('2026-12-23T20:00:00Z');
const reportFor = (date: string, params: Record<string, string>) => ({
  data: { usageReports: [{ date, parameters: Object.entries(params).map(([k, intValue]) => ({ name: `accounts:${k}`, intValue })) }] },
});
const bad = (code: number, message: string) => Object.assign(new Error(message), { code });
const totals = () => googleWorkspaceService.getLicenseSeatTotals('org-1', NOW);
const asked = () => get.mock.calls.map(([p]) => p.date);

beforeEach(() => get.mockReset());

describe('dates', () => {
  it("counts days as Google does, in Pacific time", () => {
    expect(pacificDate(new Date('2026-12-23T07:59:00Z'))).toBe('2026-12-22');
    expect(pacificDate(new Date('2026-12-23T08:01:00Z'))).toBe('2026-12-23');
  });
  it('asks from two days back to seven, across a month end', () => {
    expect(newestReportDates('2027-01-03')).toEqual(['2027-01-01', '2026-12-31', '2026-12-30', '2026-12-29', '2026-12-28', '2026-12-27']);
  });
  it('reads the newest day out of a refusal that names it', () => {
    expect(notYetAvailableAfter(bad(400, 'Data for dates later than 2026-12-18 is not yet available.'))).toBe('2026-12-18');
    expect(notYetAvailableAfter(bad(400, 'Bad request'))).toBeNull();
  });
});

describe('the report', () => {
  it("is null without a date or without account data, and keeps only Google's integers", () => {
    expect(seatTotalsFrom({})).toBeNull();
    expect(seatTotalsFrom(reportFor('', { num_users: '3' }).data)).toBeNull();
    expect(seatTotalsFrom(reportFor('2026-12-19', { vault_total_licenses: '3' }).data)).toBeNull();
    const parsed = seatTotalsFrom(reportFor('2026-12-19', { num_users: '3', vault_total_licenses: '-1', gsuite_basic_total_licenses: '0' }).data);
    expect([...parsed!.values]).toEqual([['num_users', 3], ['gsuite_basic_total_licenses', 0]]);
  });

  it("keeps the report's own date, not the day asked for or today", async () => {
    get.mockResolvedValueOnce(reportFor('2026-12-20', { num_users: '9', gsuite_enterprise_total_licenses: '50' }));
    expect(await totals()).toEqual({ success: true, reportedOn: '2026-12-20', totals: [{ productId: 'Google-Apps', skuId: '1010020020', seats: 50 }] });
    expect(asked()).toEqual(['2026-12-21']);
  });

  it('steps back past days with no account data, and past a day Google says is too new', async () => {
    get.mockResolvedValueOnce({ data: { warnings: [] } }).mockResolvedValueOnce(reportFor('2026-12-20', { num_users: '9' }));
    expect((await totals()).reportedOn).toBe('2026-12-20');
    expect(asked()).toEqual(['2026-12-21', '2026-12-20']);

    get.mockReset().mockRejectedValueOnce(bad(400, 'Data for dates later than 2026-12-18 is not yet available.'))
      .mockResolvedValueOnce(reportFor('2026-12-18', { num_users: '9' }));
    expect((await totals()).reportedOn).toBe('2026-12-18');
    expect(asked()).toEqual(['2026-12-21', '2026-12-18']);
  });

  it('gives up after a week with no date and no totals', async () => {
    get.mockResolvedValue({ data: {} });
    expect(await totals()).toEqual({ success: true, reportedOn: null, totals: [] });
    expect(get).toHaveBeenCalledTimes(6);
  });

  it('a refusal is a refusal, at the first day', async () => {
    get.mockRejectedValue(bad(403, 'Not Authorized'));
    expect(await totals()).toMatchObject({ success: false, refusal: 'refused', reportedOn: null, totals: [] });
    expect(get).toHaveBeenCalledTimes(1);
  });
});

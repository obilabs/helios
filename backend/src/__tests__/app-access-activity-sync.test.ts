/**
 * The app access pull: reads Google's app access events into
 * app_access_events and records what it covered in app_access_pull_state.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const fetchReportActivities = jest.fn<(...args: any[]) => Promise<any>>();
const getOrgUnitTree = jest.fn<(...args: any[]) => Promise<any>>();
const listPolicies = jest.fn<(...args: any[]) => Promise<any>>();
const warn = jest.fn();
const isEnabled = jest.fn<(key: string) => Promise<boolean>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() } }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: { fetchReportActivities, getOrgUnitTree, listPolicies } }));
jest.unstable_mockModule('../services/feature-flags.service.js', () => ({ featureFlagsService: { isEnabled } }));

const { AppAccessActivitySyncService, computeAppAccessWindow, APP_ACCESS_FIRST_PULL_MS, APP_ACCESS_REREAD_MS } =
  await import('../services/app-access-activity-sync.service.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const F = JSON.parse(readFileSync(join(HERE, 'fixtures', 'google-app-access-events.json'), 'utf8'));
const NOW = new Date('2026-11-30T12:00:00Z');

function stateRow(row: any | null) {
  query.mockImplementation(async (sql: any) => {
    const s = String(sql);
    if (s.includes('FROM app_access_pull_state')) return { rows: row ? [row] : [] };
    if (s.includes('INSERT INTO app_access_events')) return { rowCount: 1, rows: [] };
    return { rows: [], rowCount: 0 };
  });
}
const calls = (text: string) => query.mock.calls.filter(([sql]) => String(sql).includes(text));

beforeEach(() => {
  query.mockReset();
  fetchReportActivities.mockReset().mockImplementation(async (_org: string, app: string, ev: string) => {
    const item = app === 'token' ? (ev === 'request' ? F.request : F.deny) : ev === 'CHANGE_APP_ACCESS' ? F.changeAppAccess : F.changeUnconfigured;
    return { success: true, items: [item], truncated: false };
  });
  listPolicies.mockReset().mockResolvedValue({ success: true, policies: [], truncated: false });
  warn.mockReset();
  isEnabled.mockReset().mockResolvedValue(true);
});

describe('computeAppAccessWindow', () => {
  it('reads Google’s full reach the first time', () => {
    expect(computeAppAccessWindow(null, NOW)).toEqual({ startTime: new Date(NOW.getTime() - APP_ACCESS_FIRST_PULL_MS), endTime: NOW });
  });

  it('re-reads a fixed span afterwards, because token events can arrive hours late', () => {
    const w = computeAppAccessWindow('2026-11-30T11:00:00Z', NOW);
    expect(w.startTime).toEqual(new Date(NOW.getTime() - APP_ACCESS_REREAD_MS));
  });

  it('reaches back past a gap longer than the re-read span', () => {
    const w = computeAppAccessWindow('2026-11-18T12:00:00Z', NOW);
    expect(w.startTime).toEqual(new Date('2026-11-18T10:00:00Z'));
  });

  it('never asks for more than Google keeps', () => {
    const w = computeAppAccessWindow('2026-01-01T00:00:00Z', NOW);
    expect(w.startTime).toEqual(new Date(NOW.getTime() - APP_ACCESS_FIRST_PULL_MS));
  });
});

describe('pull', () => {
  it('reads the four event types and stores each row once', async () => {
    stateRow(null);
    const r = await new AppAccessActivitySyncService().pull('org-1', NOW);
    expect(r).toMatchObject({ success: true, fetched: 4 });
    expect(fetchReportActivities.mock.calls.map(([, app, ev]) => `${app}/${ev}`).sort()).toEqual(
      ['admin/CHANGE_APP_ACCESS', 'admin/CHANGE_UNCONFIGURED_APPS_ACCESS', 'token/deny', 'token/request']);
    const inserts = calls('INSERT INTO app_access_events');
    expect(inserts).toHaveLength(4);
    for (const [sql] of inserts) expect(String(sql)).toMatch(/ON CONFLICT \(organization_id, google_event_key\) DO NOTHING/);
  });

  it('records a successful pull and how far back it reaches', async () => {
    stateRow(null);
    await new AppAccessActivitySyncService().pull('org-1', NOW);
    const [, params] = calls('INSERT INTO app_access_pull_state').at(-1)!;
    expect(params).toEqual(['org-1', NOW, NOW, null, new Date(NOW.getTime() - APP_ACCESS_FIRST_PULL_MS), false]);
  });

  it('keeps the earlier reach when a later pull covers less', async () => {
    stateRow({ last_success_at: '2026-11-30T11:00:00Z', covered_from: '2026-06-03T11:00:00Z' });
    await new AppAccessActivitySyncService().pull('org-1', NOW);
    const [sql] = calls('INSERT INTO app_access_pull_state').at(-1)!;
    expect(String(sql)).toMatch(/LEAST\(app_access_pull_state\.covered_from, EXCLUDED\.covered_from\)/);
  });

  it('records a failure without a success time, warns once about a missing permission, and never throws', async () => {
    stateRow(null);
    fetchReportActivities.mockResolvedValue({ success: false, items: [], truncated: false, error: 'unauthorized_client' });
    const svc = new AppAccessActivitySyncService();
    const r1 = await svc.pull('org-1', NOW);
    await svc.pull('org-1', new Date(NOW.getTime() + 1));
    expect(r1).toMatchObject({ success: false, error: 'unauthorized_client' });
    expect(warn).toHaveBeenCalledTimes(1);
    const [sql, params] = calls('INSERT INTO app_access_pull_state').at(-1)!;
    expect(String(sql)).not.toMatch(/last_success_at = EXCLUDED/);
    expect(params).toEqual(['org-1', expect.any(Date), 'unauthorized_client']);
  });

  it('marks the pull truncated and records coverage only from the oldest event read', async () => {
    stateRow(null);
    fetchReportActivities.mockResolvedValue({ success: true, items: [F.request], truncated: true });
    await new AppAccessActivitySyncService().pull('org-1', NOW);
    const [, params] = calls('INSERT INTO app_access_pull_state').at(-1)!;
    expect(params[5]).toBe(true);
    expect(params[4]).toEqual(new Date(F.request.id.time));
  });

  it('skips quietly when Google is not connected', async () => {
    stateRow(null);
    fetchReportActivities.mockResolvedValue({ success: false, items: [], truncated: false, error: 'No credentials found' });
    const r = await new AppAccessActivitySyncService().pull('org-1', NOW);
    expect(r.success).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('pullIfEnabledAndDue', () => {
  it('reads nothing while the app register is switched off', async () => {
    stateRow(null);
    isEnabled.mockResolvedValue(false);
    expect(await new AppAccessActivitySyncService().pullIfEnabledAndDue('org-1', NOW)).toBeNull();
    expect(fetchReportActivities).not.toHaveBeenCalled();
  });

  it('reads when it is on', async () => {
    stateRow(null);
    expect(await new AppAccessActivitySyncService().pullIfEnabledAndDue('org-1', NOW)).not.toBeNull();
    expect(isEnabled).toHaveBeenCalledWith('security.app_register');
  });
});

describe('pullIfDue', () => {
  it('runs at most once an hour', async () => {
    stateRow(null);
    const svc = new AppAccessActivitySyncService();
    await svc.pullIfDue('org-1', NOW);
    expect(await svc.pullIfDue('org-1', new Date(NOW.getTime() + 30 * 60 * 1000))).toBeNull();
    expect(await svc.pullIfDue('org-1', new Date(NOW.getTime() + 61 * 60 * 1000))).not.toBeNull();
  });
});

describe('loadOrgUnitTree', () => {
  it('asks Google again when a named org unit is missing from the cached tree', async () => {
    getOrgUnitTree.mockReset()
      .mockResolvedValueOnce({ success: true, rootName: 'Example Org', childNames: ['Sales'] })
      .mockResolvedValueOnce({ success: true, rootName: 'Example Org', childNames: ['Sales', 'Contractors'] });
    const svc = new AppAccessActivitySyncService();
    expect(await svc.loadOrgUnitTree('org-1', 1000)).toMatchObject({ rootName: 'Example Org', childNames: ['Sales'] });
    expect(await svc.loadOrgUnitTree('org-1', 2000, ['Sales', 'Example Org'])).toMatchObject({ rootName: 'Example Org', childNames: ['Sales'] });
    expect(getOrgUnitTree).toHaveBeenCalledTimes(1);
    expect((await svc.loadOrgUnitTree('org-1', 3000, ['Contractors']))?.childNames).toEqual(['Sales', 'Contractors']);
    expect(getOrgUnitTree).toHaveBeenCalledTimes(2);
  });

  it('returns null when Google cannot be asked', async () => {
    getOrgUnitTree.mockReset().mockResolvedValue({ success: false, rootName: null, childNames: [], error: 'denied' });
    expect(await new AppAccessActivitySyncService().loadOrgUnitTree('org-1')).toBeNull();
  });
});

describe('reading the unconfigured-apps setting (Policy API)', () => {
  const policyCalls = () => calls('app_access_policy_state');

  it('reads the setting after the events and keeps the answer', async () => {
    stateRow(null);
    const policies = [{ policyQuery: { orgUnit: 'orgUnits/03root', sortOrder: 1 }, setting: { type: 'settings/api_controls.unconfigured_third_party_apps', value: { accessLevel: 'BLOCK_ALL' } } }];
    listPolicies.mockResolvedValue({ success: true, policies, truncated: false });
    const r = await new AppAccessActivitySyncService().pull('org-1', NOW);
    expect(r.policy).toEqual({ success: true, count: 1 });
    expect(listPolicies).toHaveBeenCalledWith('org-1', expect.stringContaining('unconfigured_third_party_apps'));
    const [sql, params] = policyCalls().at(-1)!;
    expect(String(sql)).toMatch(/last_success_at = EXCLUDED\.last_success_at/);
    expect(params).toEqual(['org-1', NOW, JSON.stringify(policies), false]);
  });

  it('a missing optional scope does not stop the event pull, warns once, and keeps the last good answer', async () => {
    stateRow(null);
    listPolicies.mockResolvedValue({ success: false, policies: [], truncated: false, error: 'unauthorized_client', errorKind: 'scope_missing' });
    const svc = new AppAccessActivitySyncService();
    const r = await svc.pull('org-1', NOW);
    await svc.pull('org-1', new Date(NOW.getTime() + 1));
    expect(r).toMatchObject({ success: true, fetched: 4, policy: { success: false, error_kind: 'scope_missing' } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('cloud-identity.policies.readonly');
    const [sql, params] = policyCalls().at(-1)!;
    expect(String(sql)).not.toMatch(/last_success_at|policies =/);
    expect(params).toEqual(['org-1', expect.any(Date), 'unauthorized_client', 'scope_missing']);
  });

  it('still reads the setting when the event pull fails', async () => {
    stateRow(null);
    fetchReportActivities.mockResolvedValue({ success: false, items: [], truncated: false, error: 'boom' });
    const r = await new AppAccessActivitySyncService().pull('org-1', NOW);
    expect(r).toMatchObject({ success: false, policy: { success: true } });
    expect(listPolicies).toHaveBeenCalledTimes(1);
  });

  it('is quiet when Google is not connected, and never throws', async () => {
    stateRow(null);
    fetchReportActivities.mockResolvedValue({ success: false, items: [], truncated: false, error: 'No credentials found' });
    listPolicies.mockResolvedValue({ success: false, policies: [], truncated: false, error: 'No credentials found', errorKind: 'not_connected' });
    await new AppAccessActivitySyncService().pull('org-1', NOW);
    expect(warn).not.toHaveBeenCalled();
    listPolicies.mockRejectedValue(new Error('network'));
    const r = await new AppAccessActivitySyncService().readPolicy('org-1', NOW);
    expect(r).toMatchObject({ success: false, error_kind: 'error', error: 'network' });
  });

  it('loads the stored state for the register', async () => {
    query.mockResolvedValueOnce({ rows: [{ last_attempt_at: NOW, last_success_at: NOW, last_error: null, last_error_kind: null, policies: [], truncated: false }] });
    expect(await new AppAccessActivitySyncService().loadPolicyState('org-1')).toEqual({
      lastAttemptAt: NOW.toISOString(), lastSuccessAt: NOW.toISOString(), lastError: null, lastErrorKind: null, policies: [], truncated: false,
    });
    query.mockResolvedValueOnce({ rows: [] });
    expect(await new AppAccessActivitySyncService().loadPolicyState('org-1')).toMatchObject({ lastAttemptAt: null, policies: null });
  });
});

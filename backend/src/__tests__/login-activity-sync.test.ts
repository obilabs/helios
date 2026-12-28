/**
 * Login activity is pulled by the backend (scheduler, start-up, connect step and
 * the refresh icon), never by opening the dashboard. One service does the pull;
 * these tests pin its window, its hourly limit, and that a failed pull never
 * fails the directory sync.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const syncLoginActivity = jest.fn<(...args: any[]) => Promise<any>>();
const enrichLoginActivity = jest.fn<(...args: any[]) => Promise<any>>();
const log = {
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
};

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: log }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { syncLoginActivity, getUsers: jest.fn() },
}));
jest.unstable_mockModule('../services/geoip.service.js', () => ({
  geoipService: { enrichLoginActivity },
}));
// The scheduler's other collaborators: not exercised here.
jest.unstable_mockModule('../services/cache.service.js', () => ({
  cacheService: { invalidateDirectory: jest.fn() },
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({ decodeServiceAccountKey: jest.fn() }));
jest.unstable_mockModule('../services/oauth-token-sync.service.js', () => ({
  OAuthTokenSyncService: class { syncAllTokens = jest.fn(); },
}));
jest.unstable_mockModule('../lib/sync-settings.js', () => ({
  loadSyncSettings: jest.fn(async () => ({ needs_saving: false, field_ownership: {} })), syncSettingsNeedSaving: async () => false,
  SyncSettingsNeedSavingError: class extends Error {}, SYNC_SETTINGS_NEED_SAVING_CODE: 'sync_settings_need_saving',
}));
jest.unstable_mockModule('../services/microsoft-sync.service.js', () => ({
  microsoftSyncService: { syncAll: jest.fn() },
}));
jest.unstable_mockModule('../services/field-drift.service.js', () => ({
  fieldDriftService: { reconcileUser: jest.fn() },
}));

const {
  computeLoginPullWindow,
  LoginActivitySyncService,
  loginActivitySync,
  LOGIN_PULL_OVERLAP_MS,
  LOGIN_PULL_MAX_WINDOW_MS,
  LOCATION_BATCH,
  LOGIN_UNREAD_MAX_AGE_MS,
  mergeUnread,
} = await import('../services/login-activity-sync.service.js');
const { SyncSchedulerService } = await import('../services/sync-scheduler.service.js');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-06-15T12:00:00.000Z');

/** The newest stored login event, as the MAX(login_timestamp) query returns it. */
const newestStored = (value: string | null) => ({ rows: [{ newest: value }] });

beforeEach(() => {
  query.mockReset();
  query.mockResolvedValue({ rows: [] });
  syncLoginActivity.mockReset();
  enrichLoginActivity.mockReset();
  Object.values(log).forEach((fn) => fn.mockReset());
  syncLoginActivity.mockResolvedValue({ success: true, fetched: 0, stored: 0, errors: 0 });
  enrichLoginActivity.mockResolvedValue({ updated: 0, errors: 0 });
});

describe('the pull window', () => {
  it('the first pull, with nothing stored, asks for the last 7 days', () => {
    const w = computeLoginPullWindow(null, NOW);
    expect(w.endTime).toEqual(NOW);
    expect(NOW.getTime() - w.startTime.getTime()).toBe(7 * DAY);
  });

  it('a later pull starts at the newest stored event minus the 2-hour overlap', () => {
    const newest = new Date(NOW.getTime() - 5 * HOUR);
    const w = computeLoginPullWindow(newest, NOW);
    expect(LOGIN_PULL_OVERLAP_MS).toBe(2 * HOUR);
    expect(w.startTime).toEqual(new Date(newest.getTime() - 2 * HOUR));
    expect(w.endTime).toEqual(NOW);
  });

  it('never covers more than 7 days, however old the newest stored event is', () => {
    const newest = new Date(NOW.getTime() - 30 * DAY);
    const w = computeLoginPullWindow(newest, NOW);
    expect(w.endTime.getTime() - w.startTime.getTime()).toBe(LOGIN_PULL_MAX_WINDOW_MS);
    expect(LOGIN_PULL_MAX_WINDOW_MS).toBe(7 * DAY);
  });

  it('a stored event dated after now still gives a forward window', () => {
    const w = computeLoginPullWindow(new Date(NOW.getTime() + 3 * HOUR), NOW);
    expect(w.startTime.getTime()).toBeLessThan(w.endTime.getTime());
  });
});

describe('pull', () => {
  it('asks Google for 7 days when nothing is stored', async () => {
    query.mockResolvedValueOnce(newestStored(null));
    const svc = new LoginActivitySyncService();
    await svc.pull('org-1', NOW);
    const [orgId, window] = syncLoginActivity.mock.calls[0] as any[];
    expect(orgId).toBe('org-1');
    expect(NOW.getTime() - window.startTime.getTime()).toBe(7 * DAY);
    expect(window.endTime).toEqual(NOW);
  });

  it('asks Google from the newest stored event minus the overlap', async () => {
    query.mockResolvedValueOnce(newestStored('2026-06-15T09:30:00.000Z'));
    const svc = new LoginActivitySyncService();
    await svc.pull('org-1', NOW);
    const [, window] = syncLoginActivity.mock.calls[0] as any[];
    expect(window.startTime.toISOString()).toBe('2026-06-15T07:30:00.000Z');
  });

  it('reads only this organization\'s Google events for the newest timestamp', async () => {
    query.mockResolvedValueOnce(newestStored(null));
    await new LoginActivitySyncService().pull('org-1', NOW);
    expect(String(query.mock.calls[0][0])).toMatch(/MAX\(login_timestamp\)/);
    expect(String(query.mock.calls[0][0])).toMatch(/source = 'google'/);
    expect(query.mock.calls[0][1]).toEqual(['org-1']);
  });

  it('adds locations to stored logins that have none, including older ones', async () => {
    query.mockResolvedValueOnce(newestStored(null));
    syncLoginActivity.mockResolvedValueOnce({ success: true, fetched: 9, stored: 4, errors: 0 });
    enrichLoginActivity.mockResolvedValueOnce({ updated: 3, errors: 1 });
    const r = await new LoginActivitySyncService().pull('org-1', NOW);
    expect(enrichLoginActivity).toHaveBeenCalledWith('org-1', LOCATION_BATCH);
    expect(r).toMatchObject({ success: true, fetched: 9, stored: 4, geoEnriched: 3, errors: 1 });
  });

  it('fills in locations even when no new logins were stored (a database that arrived later)', async () => {
    query.mockResolvedValueOnce(newestStored('2026-06-15T09:30:00.000Z'));
    syncLoginActivity.mockResolvedValueOnce({ success: true, fetched: 0, stored: 0, errors: 0 });
    await new LoginActivitySyncService().pull('org-1', NOW);
    expect(enrichLoginActivity).toHaveBeenCalledWith('org-1', LOCATION_BATCH);
  });

  it('overlapping callers share one pull instead of racing on inserts', async () => {
    query.mockResolvedValue(newestStored(null));
    const svc = new LoginActivitySyncService();
    await Promise.all([svc.pull('org-1', NOW), svc.pull('org-1', NOW)]);
    expect(syncLoginActivity).toHaveBeenCalledTimes(1);
  });

  it('a failure resolves with the reason and a warning, never throws', async () => {
    query.mockRejectedValueOnce(new Error('database unavailable'));
    const r = await new LoginActivitySyncService().pull('org-1', NOW);
    expect(r.success).toBe(false);
    expect(r.error).toBe('database unavailable');
    expect(log.warn).toHaveBeenCalledWith('Login activity pull failed', expect.objectContaining({ reason: 'database unavailable' }));
  });

  it('a missing Reports scope is warned about once per backend start, not every run', async () => {
    query.mockResolvedValue(newestStored(null));
    syncLoginActivity.mockResolvedValue({ success: false, fetched: 0, stored: 0, errors: 1, error: 'unauthorized_client: Client is unauthorized' });
    const svc = new LoginActivitySyncService();
    await svc.pull('org-1', NOW);
    await svc.pull('org-1', new Date(NOW.getTime() + 2 * HOUR));
    await svc.pull('org-1', new Date(NOW.getTime() + 4 * HOUR));
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(String(log.warn.mock.calls[0][0])).toMatch(/admin\.reports\.audit\.readonly/);
  });

  it('an organization without Google connected is skipped quietly', async () => {
    query.mockResolvedValue(newestStored(null));
    syncLoginActivity.mockResolvedValue({ success: false, fetched: 0, stored: 0, errors: 1, error: 'No credentials found' });
    await new LoginActivitySyncService().pull('org-1', NOW);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('at most once an hour', () => {
  it('skips a pull when one ran less than an hour ago', async () => {
    query.mockResolvedValue(newestStored(null));
    const svc = new LoginActivitySyncService();
    await svc.pullIfDue('org-1', NOW);
    const skipped = await svc.pullIfDue('org-1', new Date(NOW.getTime() + 59 * 60 * 1000));
    expect(skipped).toBeNull();
    expect(syncLoginActivity).toHaveBeenCalledTimes(1);
  });

  it('runs a pull when the last one was more than an hour ago', async () => {
    query.mockResolvedValue(newestStored(null));
    const svc = new LoginActivitySyncService();
    await svc.pullIfDue('org-1', NOW);
    const ran = await svc.pullIfDue('org-1', new Date(NOW.getTime() + 61 * 60 * 1000));
    expect(ran).not.toBeNull();
    expect(syncLoginActivity).toHaveBeenCalledTimes(2);
  });

  it('the hourly limit is per organization', async () => {
    query.mockResolvedValue(newestStored(null));
    const svc = new LoginActivitySyncService();
    await svc.pullIfDue('org-1', NOW);
    await svc.pullIfDue('org-2', NOW);
    expect(syncLoginActivity).toHaveBeenCalledTimes(2);
  });
});

describe('the scheduled sync', () => {
  const tick = (s: InstanceType<typeof SyncSchedulerService>, orgId: string) =>
    (s as any).runScheduledSync(orgId) as Promise<void>;

  it('starts a login pull on each tick', async () => {
    const scheduler = new SyncSchedulerService();
    const directory = jest.spyOn(scheduler, 'syncOrganizationData').mockResolvedValue(undefined);
    const pull = jest.spyOn(loginActivitySync, 'pullIfDue').mockResolvedValue(null);
    query.mockResolvedValue({ rows: [] });
    await tick(scheduler, 'org-1');
    expect(directory).toHaveBeenCalledWith('org-1');
    expect(pull).toHaveBeenCalledWith('org-1');
    pull.mockRestore();
  });

  it('a failed login pull does not fail the directory sync', async () => {
    const scheduler = new SyncSchedulerService();
    const directory = jest.spyOn(scheduler, 'syncOrganizationData').mockResolvedValue(undefined);
    const pull = jest.spyOn(loginActivitySync, 'pullIfDue').mockRejectedValue(new Error('Reports API unavailable'));
    query.mockResolvedValue({ rows: [] });
    await expect(tick(scheduler, 'org-1')).resolves.toBeUndefined();
    await expect(scheduler.pullLoginActivity('org-1')).resolves.toBeNull();
    expect(directory).toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith('Login activity pull failed', expect.objectContaining({ reason: 'Reports API unavailable' }));
    pull.mockRestore();
  });

  it('a hanging login pull does not hold up the tick', async () => {
    const scheduler = new SyncSchedulerService();
    jest.spyOn(scheduler, 'syncOrganizationData').mockResolvedValue(undefined);
    const pull = jest.spyOn(loginActivitySync, 'pullIfDue').mockReturnValue(new Promise(() => {}));
    query.mockResolvedValue({ rows: [] });
    await expect(tick(scheduler, 'org-1')).resolves.toBeUndefined();
    pull.mockRestore();
  });
});

/**
 * A pull stopped at the page limit has not read the oldest part of its window
 * (Google returns newest first). That part is kept and read by the next pull,
 * so it is not lost when the next window starts at the newest stored event.
 */
describe('the part a pull did not read', () => {
  const UNREAD_FROM = '2026-06-10T00:00:00.000Z';
  const UNREAD_TO = '2026-06-12T08:00:00.000Z';

  /** Answers the newest-event query and the pull-state query. */
  const database = (newest: string | null, unread: { from: string; to: string } | null) => {
    query.mockImplementation(async (sql: string) => {
      if (/MAX\(login_timestamp\)/.test(sql)) return newestStored(newest);
      if (/FROM login_activity_pull_state/.test(sql)) {
        return { rows: unread ? [{ unread_from: unread.from, unread_to: unread.to }] : [] };
      }
      return { rows: [] };
    });
  };
  const stateWrites = () => query.mock.calls.filter(([sql]) => /INSERT INTO login_activity_pull_state/.test(String(sql)));

  it('a pull stopped short keeps the part it did not read', async () => {
    database(null, null);
    syncLoginActivity.mockResolvedValueOnce({
      success: true, fetched: 20000, stored: 20000, errors: 0,
      truncated: true, coveredFrom: new Date(UNREAD_TO),
    });

    const r = await new LoginActivitySyncService().pull('org-1', NOW);

    const [, window] = syncLoginActivity.mock.calls[0] as any[];
    expect(r.unread).toEqual({ from: window.startTime, to: new Date(UNREAD_TO) });
    expect(stateWrites()).toHaveLength(1);
    expect(stateWrites()[0][1]).toEqual(['org-1', window.startTime, new Date(UNREAD_TO)]);
  });

  it('the next pull reads that part after its own window, then clears it', async () => {
    database('2026-06-15T11:00:00.000Z', { from: UNREAD_FROM, to: UNREAD_TO });
    syncLoginActivity
      .mockResolvedValueOnce({ success: true, fetched: 5, stored: 5, errors: 0, truncated: false })
      .mockResolvedValueOnce({ success: true, fetched: 700, stored: 700, errors: 0, truncated: false });

    const r = await new LoginActivitySyncService().pull('org-1', NOW);

    expect(syncLoginActivity).toHaveBeenCalledTimes(2);
    expect(syncLoginActivity.mock.calls[1][1]).toEqual({ startTime: new Date(UNREAD_FROM), endTime: new Date(UNREAD_TO) });
    expect(r).toMatchObject({ success: true, fetched: 705, stored: 705, unread: null });
    expect(stateWrites()[0][1]).toEqual(['org-1', null, null]);
  });

  it('a part read only in part keeps what is still unread', async () => {
    database('2026-06-15T11:00:00.000Z', { from: UNREAD_FROM, to: UNREAD_TO });
    const stillFrom = new Date('2026-06-11T00:00:00.000Z');
    syncLoginActivity
      .mockResolvedValueOnce({ success: true, fetched: 5, stored: 5, errors: 0, truncated: false })
      .mockResolvedValueOnce({ success: true, fetched: 20000, stored: 20000, errors: 0, truncated: true, coveredFrom: stillFrom });

    const r = await new LoginActivitySyncService().pull('org-1', NOW);

    expect(r.unread).toEqual({ from: new Date(UNREAD_FROM), to: stillFrom });
    expect(stateWrites()[0][1]).toEqual(['org-1', new Date(UNREAD_FROM), stillFrom]);
  });

  it('a failed read of that part keeps it for the next pull', async () => {
    database('2026-06-15T11:00:00.000Z', { from: UNREAD_FROM, to: UNREAD_TO });
    syncLoginActivity
      .mockResolvedValueOnce({ success: true, fetched: 5, stored: 5, errors: 0, truncated: false })
      .mockResolvedValueOnce({ success: false, fetched: 0, stored: 0, errors: 1, error: 'Backend Error' });

    const r = await new LoginActivitySyncService().pull('org-1', NOW);

    expect(r.success).toBe(true);
    expect(r.unread).toEqual({ from: new Date(UNREAD_FROM), to: new Date(UNREAD_TO) });
    expect(stateWrites()[0][1]).toEqual(['org-1', new Date(UNREAD_FROM), new Date(UNREAD_TO)]);
  });

  it('a failed pull of the window leaves the kept part alone', async () => {
    database('2026-06-15T11:00:00.000Z', { from: UNREAD_FROM, to: UNREAD_TO });
    syncLoginActivity.mockResolvedValueOnce({ success: false, fetched: 0, stored: 0, errors: 1, error: 'Backend Error' });

    const r = await new LoginActivitySyncService().pull('org-1', NOW);

    expect(r.success).toBe(false);
    expect(syncLoginActivity).toHaveBeenCalledTimes(1);
    expect(stateWrites()).toHaveLength(0);
  });

  it('a part older than Google keeps is read from the oldest point Google still has', async () => {
    const tooOld = new Date(NOW.getTime() - LOGIN_UNREAD_MAX_AGE_MS - 10 * DAY).toISOString();
    const to = new Date(NOW.getTime() - LOGIN_UNREAD_MAX_AGE_MS + DAY).toISOString();
    database('2026-06-15T11:00:00.000Z', { from: tooOld, to });
    syncLoginActivity.mockResolvedValue({ success: true, fetched: 0, stored: 0, errors: 0, truncated: false });

    await new LoginActivitySyncService().pull('org-1', NOW);

    expect(syncLoginActivity.mock.calls[1][1]).toEqual({
      startTime: new Date(NOW.getTime() - LOGIN_UNREAD_MAX_AGE_MS),
      endTime: new Date(to),
    });
  });

  it('two unread parts are kept as one span covering both', () => {
    const a = { from: new Date('2026-06-01T00:00:00Z'), to: new Date('2026-06-02T00:00:00Z') };
    const b = { from: new Date('2026-06-05T00:00:00Z'), to: new Date('2026-06-06T00:00:00Z') };
    expect(mergeUnread(a, b)).toEqual({ from: a.from, to: b.to });
    expect(mergeUnread(null, b)).toBe(b);
    expect(mergeUnread(a, null)).toBe(a);
  });

  it('a pull with nothing unread, before or after, writes no state', async () => {
    database('2026-06-15T11:00:00.000Z', null);
    await new LoginActivitySyncService().pull('org-1', NOW);
    expect(stateWrites()).toHaveLength(0);
  });
});

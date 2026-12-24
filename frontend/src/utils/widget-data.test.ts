import { describe, it, expect } from 'vitest';
import { WIDGET_REGISTRY, getEnabledWidgets } from '../config/widgets';
import { getWidgetData, type OrganizationStats } from './widget-data';
import type { GoogleLicenseCard } from '../lib/licenseText';
import { formatDateOnly } from './dateOnly';

const LICENSES: GoogleLicenseCard = {
  used: 4, total: 10, seat_count_reported_on: '2026-12-19', sku_name: 'Google Workspace Enterprise Plus', seats_assigned: 4, admin_limit: null,
  sync: { status: 'completed', last_synced_at: '2026-12-22T09:30:00.000Z', error: null },
};

const stats = (microsoftConnected: boolean): OrganizationStats => ({
  google: {
    connected: true, totalUsers: 6, suspendedUsers: 2, adminUsers: 1, lastSync: new Date().toISOString(),
    licenses: LICENSES, recentlyDeleted: 5, inactive30d: 3,
  },
  microsoft: { connected: microsoftConnected, totalUsers: 2, disabledUsers: 0, adminUsers: 1, lastSync: null, licenses: null },
  helios: { totalUsers: 2, guestUsers: 0 },
  security: {
    twoFactor: { total: 6, enrolled: 4, notEnrolled: 2, percentage: 67 },
    oauthApps: { totalApps: 1, totalGrants: 1, topApps: [] },
  },
  sync: { errors: [] },
  lifecycle: { scheduledActions: 1, pendingOffboarding: 0 },
});

describe('dashboard cards', () => {
  it('draws every card that can be chosen (none shows nothing)', () => {
    // Five cards used to be listed in Customize Dashboard with no drawing code.
    const blank = WIDGET_REGISTRY.filter((w) => getWidgetData(w.id, stats(true)) === null).map((w) => w.id);
    expect(blank).toEqual([]);
  });

  it('turns on the cards that need action by default', () => {
    const on = getEnabledWidgets().map((w) => w.id);
    for (const id of [
      'google-recently-deleted', 'google-inactive-users', 'system-sync-errors',
      'system-pending-offboarding', 'system-scheduled-actions', 'security-2fa-adoption',
    ]) {
      expect(on).toContain(id);
    }
    for (const id of ['google-last-sync', 'system-sync-status', 'helios-total-users', 'helios-guests']) {
      expect(on).not.toContain(id);
    }
  });

  it('shows Microsoft 365 cards only once Microsoft 365 is connected', () => {
    expect(getWidgetData('microsoft-total-users', stats(false))).toBeNull();
    expect(getWidgetData('microsoft-total-users', stats(true))).not.toBeNull();
  });

  it('leads the 2FA card with the number of people without 2FA', () => {
    expect(getWidgetData('security-2fa-adoption', stats(false))?.label).toBe('2 of 6 without 2FA');
  });

  it('says a count is unavailable instead of showing zero', () => {
    const s = stats(false);
    s.google!.inactive30d = null;
    s.sync = { errors: null };
    expect(getWidgetData('google-inactive-users', s)?.value).toBe('N/A');
    expect(getWidgetData('system-sync-errors', s)?.value).toBe('N/A');
  });

  it('names the platform and error when a sync failed', () => {
    const s = stats(false);
    s.sync = { errors: [{ platform: 'google', error: 'Not authorized', at: null }] };
    const card = getWidgetData('system-sync-errors', s);
    expect(card?.value).toBe(1);
    expect(card?.state).toBe('error');
    expect(card?.footer).toBe('Google Workspace: Not authorized');
  });
});

describe('the Google licence card', () => {
  const show = (licenses: Partial<GoogleLicenseCard> | null) => {
    const s = stats(true);
    s.google.licenses = licenses && { ...LICENSES, ...licenses };
    return getWidgetData('google-licenses', s)!;
  };

  it("shows Google's total with the report's date", () => {
    expect(show({})).toMatchObject({
      value: '40%', label: '4 / 10 · Google Workspace Enterprise Plus', footer: `Seats as of ${formatDateOnly('2026-12-19')}`, state: 'default',
    });
  });

  it('without a total: the assignments, and that Google reports none', () => {
    const card = show({ total: null, seat_count_reported_on: null });
    expect(card).toMatchObject({ value: 4, label: 'assigned · Google Workspace Enterprise Plus', footer: 'Seat total not reported by Google' });
    expect(JSON.stringify(card)).not.toContain('N/A');
  });

  it('an entered limit is named as one, never as the total, and still warns', () => {
    const limit = { total: null, seat_count_reported_on: null, sku_name: null, admin_limit: 5 };
    expect(show({ ...limit, used: 4, seats_assigned: 4 })).toMatchObject({
      value: 4, label: 'assigned', footer: 'Seat total not reported by Google · Limit entered in Settings: 5', state: 'default',
    });
    expect(show({ ...limit, used: 6, seats_assigned: 6 }).state).toBe('error');
  });

  it('a usage report Helios could not read is not told as "not reported by Google"', () => {
    const reason = 'Google refused its usage report, so seat totals are not shown.';
    const sync = { ...LICENSES.sync, status: 'partial' as const, error: reason };
    expect(show({ total: null, seat_count_reported_on: null, sync })).toMatchObject({ value: 4, footer: reason, state: 'warning' });
    // With a total, both are said.
    expect(show({ sync })).toMatchObject({ footer: `Seats as of ${formatDateOnly('2026-12-19')} · ${reason}`, state: 'warning' });
  });

  it('before the first sync, and after a failed one, it says so', () => {
    const none = { used: null, total: null, seats_assigned: null, sku_name: null, seat_count_reported_on: null };
    expect(show({ ...none, sync: { status: 'never', last_synced_at: null, error: null } })).toMatchObject({ value: '—', label: 'licenses not synced yet' });
    expect(show({ ...none, sync: { status: 'failed', last_synced_at: null, error: 'Google did not answer.' } }))
      .toMatchObject({ value: '—', label: 'last license sync failed', footer: 'Google did not answer.', state: 'warning' });
    expect(show({ sync: { ...LICENSES.sync, status: 'failed', error: 'x' } }).footer).toContain('Last sync failed');
  });
});

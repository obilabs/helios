/**
 * The Users page's Advanced Filters, applied to the list the table shows.
 *
 * The panel collected these choices and nothing read them, so choosing a
 * department or a role left every row in place. The list is already in the
 * browser (it is not paged on the server), so the filter is applied here.
 */
import type { FilterOptions } from '../components/FilterPanel';

export interface FilterableUser {
  role: string;
  department?: string;
  createdAt?: string;
  last_sign_in_at?: string;
  googleWorkspaceId?: string;
  microsoft365Id?: string;
}

const DAY = 24 * 60 * 60 * 1000;

function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Monday 00:00 of the week `now` is in. */
function startOfWeek(now: number): number {
  const d = new Date(startOfDay(now));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function startOfMonth(now: number): number {
  const d = new Date(startOfDay(now));
  d.setDate(1);
  return d.getTime();
}

function time(value: string | undefined): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

function since(period: 'today' | 'week' | 'month', now: number): number {
  if (period === 'today') return startOfDay(now);
  if (period === 'week') return startOfWeek(now);
  return startOfMonth(now);
}

export function hasAdvancedFilters(filters: FilterOptions): boolean {
  return Object.values(filters).some((v) => v !== undefined && v !== '' && v !== 'all');
}

export function applyAdvancedFilters<T extends FilterableUser>(users: T[], filters: FilterOptions, now: number = Date.now()): T[] {
  if (!hasAdvancedFilters(filters)) return users;

  return users.filter((user) => {
    if (filters.department && user.department !== filters.department) return false;
    if (filters.role && user.role !== filters.role) return false;

    if (filters.integrationStatus === 'synced' && !user.googleWorkspaceId && !user.microsoft365Id) return false;
    if (filters.integrationStatus === 'local' && (user.googleWorkspaceId || user.microsoft365Id)) return false;

    if (filters.dateCreated && filters.dateCreated !== 'custom') {
      const created = time(user.createdAt);
      if (created === null) return false;
      const from = filters.dateCreated === 'recently' ? now - 7 * DAY : since(filters.dateCreated, now);
      if (created < from) return false;
    }

    if (filters.last_sign_in_at) {
      const login = time(user.last_sign_in_at);
      if (filters.last_sign_in_at === 'never') {
        if (login !== null) return false;
      } else if (filters.last_sign_in_at === 'inactive') {
        // Signed in at some point, but not in the last 30 days.
        if (login === null || login > now - 30 * DAY) return false;
      } else if (login === null || login < since(filters.last_sign_in_at, now)) {
        return false;
      }
    }

    return true;
  });
}

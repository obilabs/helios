import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { deletionDefaultOf, loadSyncSettings } from '../../lib/organizationSettings';
import { changeUserStatus, loadUserCount, type StatusChange } from '../../lib/userActions';
import { deletePerson, loadGoogleOnlyAccounts, loadNotices, loadPeople, type PersonView } from '../../lib/people';
import { peopleTabQuery, type PeopleTab } from '../../lib/peopleTabs';

// Types
export interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  isActive: boolean;
  platforms: string[];
  last_sign_in_at?: string;
  job_title_name?: string;
  department?: string;
  organizationalUnit?: string;
  location?: string;
  reports_to_id?: string;
  employeeId?: string;
  employment_type_name?: string;
  cost_center_name?: string;
  startDate?: string;
  endDate?: string;
  mobile_phone?: string;
  work_phone?: string;
  googleWorkspaceId?: string;
  microsoft365Id?: string;
  createdAt?: string;
  updatedAt?: string;
  status?: string;
  source?: string;
  /** Staff or contact. */
  personType?: 'staff' | 'contact';
  /** One of the person's Google Workspace or Microsoft 365 accounts is a guest account. */
  hasGuestAccount?: boolean;
  googleWorkspaceIsGuestAccount?: boolean;
  microsoft365IsGuestAccount?: boolean;
  /** What the account is for: person, shared_mailbox, service, resource. */
  accountPurpose?: string;
  company?: string;
  /** Changes to this new Google account are paused until this time (this browser's clock). */
  googleSetupUntil?: number;
}

export interface UserFilters {
  /** The Users tab: staff, guests (contacts with a guest account) or the other contacts. */
  tab: PeopleTab;
  status?: string;
  platform?: string;
  /** Account purpose; omitted means every purpose. */
  purpose?: string;
  search?: string;
  department?: string;
}

export interface StatusCounts {
  all: number;
  active: number;
  pending: number;
  suspended: number;
  expired: number;
  deleted: number;
}

// Query keys factory for consistent cache management
export const userKeys = {
  all: ['users'] as const,
  lists: () => [...userKeys.all, 'list'] as const,
  list: (filters: UserFilters) => [...userKeys.lists(), filters] as const,
  counts: () => [...userKeys.all, 'counts'] as const,
  count: (tab: PeopleTab) => [...userKeys.counts(), tab] as const,
  statusCounts: (tab: PeopleTab) => [...userKeys.all, 'statusCounts', tab] as const,
  details: () => [...userKeys.all, 'detail'] as const,
  detail: (id: string) => [...userKeys.details(), id] as const,
  departments: () => [...userKeys.all, 'departments'] as const,
};

/** A person of the list in the screens' model. */
function toUser(p: PersonView): User {
  return {
    id: p.id,
    email: p.email,
    firstName: p.firstName || p.email.split('@')[0] || '',
    lastName: p.lastName,
    role: p.role,
    isActive: p.isActive,
    platforms: p.platforms,
    last_sign_in_at: p.last_sign_in_at,
    job_title_name: p.job_title_name,
    department: p.department,
    organizationalUnit: p.organizationalUnit,
    location: p.location,
    reports_to_id: p.reports_to_id,
    employeeId: p.employeeId,
    employment_type_name: p.employment_type_name,
    cost_center_name: p.cost_center_name,
    startDate: p.startDate,
    endDate: p.endDate,
    mobile_phone: p.mobile_phone,
    work_phone: p.work_phone,
    googleWorkspaceId: p.googleWorkspaceId,
    microsoft365Id: p.microsoft365Id,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    status: normalizeUserStatus(p),
    source: p.source,
    personType: p.personType,
    hasGuestAccount: p.hasGuestAccount,
    googleWorkspaceIsGuestAccount: p.googleWorkspaceIsGuestAccount,
    microsoft365IsGuestAccount: p.microsoft365IsGuestAccount,
    accountPurpose: p.accountPurpose,
    company: p.company,
    googleSetupUntil: p.googleSetupUntil,
  };
}

// Fetch users with filters
async function fetchUsers(filters: UserFilters): Promise<User[]> {
  const params = new URLSearchParams(peopleTabQuery(filters.tab));
  const status = filters.status && filters.status !== 'all' ? filters.status : 'all';
  const platform = filters.platform && filters.platform !== 'all' ? filters.platform : 'all';

  if (status !== 'all') params.append('status', status);
  if (platform !== 'all') params.append('platform', platform);
  if (filters.purpose && filters.purpose !== 'all') {
    params.append('purpose', filters.purpose);
  }

  // Staff on the All tab also lists Google accounts no person holds yet.
  const withGoogleOnly = filters.tab === 'staff' && status === 'all' && (platform === 'all' || platform === 'google_workspace');
  const [people, googleOnly] = await Promise.all([
    loadPeople(params),
    withGoogleOnly ? loadGoogleOnlyAccounts() : Promise.resolve([]),
  ]);
  return [...people, ...googleOnly].map(toUser);
}

// Fetch all users for status counts (includes deleted)
/**
 * The one definition of a user's list status, shared by the row badge and the
 * tab counts. They used to disagree: the counts treated 'invited' as Staged, while
 * the row preferred a Google-derived status, so an invited person was counted
 * under Staged but badged "Active" before a sync and "Suspended" after one. The
 * Google account of an invitee IS suspended, by design, until they accept; that is
 * how the invite works, not an admin suspension, so it must not read as one.
 */
export const STAGED_STATUSES: readonly string[] = ['invited', 'staged', 'pending'];

export function normalizeUserStatus(user: any): string {
  const stored = user.userStatus || user.user_status;
  if (stored && STAGED_STATUSES.includes(stored)) return 'staged';
  const status = user.status || stored || (user.isActive === false ? 'inactive' : 'active');
  return STAGED_STATUSES.includes(status) ? 'staged' : status;
}

async function fetchAllUsersForCounts(tab: PeopleTab): Promise<{ users: User[]; statusCounts: StatusCounts; departments: string[] }> {
  const params = new URLSearchParams({
    ...peopleTabQuery(tab),
    include_deleted: 'true',
  });
  const withGoogleOnly = tab === 'staff';
  const [people, googleOnly] = await Promise.all([
    loadPeople(params),
    withGoogleOnly ? loadGoogleOnlyAccounts() : Promise.resolve([]),
  ]);
  const users = [...people, ...googleOnly].map(toUser);

  // Helper to normalize status (handle null/undefined and different naming conventions)
  const getStatus = (user: any): string => normalizeUserStatus(user);

  // Calculate status counts
  const statusCounts: StatusCounts = {
    all: users.filter((u: any) => getStatus(u) !== 'deleted').length,
    active: users.filter((u: any) => getStatus(u) === 'active').length,
    pending: users.filter((u: any) => getStatus(u) === 'staged').length,
    suspended: users.filter((u: any) => getStatus(u) === 'suspended').length,
    expired: users.filter((u: any) => getStatus(u) === 'expired').length,
    deleted: users.filter((u: any) => getStatus(u) === 'deleted').length,
  };

  // Extract unique departments
  const departments = [...new Set(
    users
      .map((u: any) => u.department)
      .filter((d: any) => d && typeof d === 'string' && d.trim() !== '')
  )].sort() as string[];

  return { users, statusCounts, departments };
}

// Fetch the count of one Users tab
function fetchUserCount(tab: PeopleTab): Promise<number> {
  return loadUserCount(tab);
}

// Update user status
async function updateUserStatus(userId: string, status: string): Promise<StatusChange> {
  return changeUserStatus(userId, status);
}

// Delete user
export type GoogleDeleteAction = 'keep' | 'suspend' | 'delete';

export interface DeleteUserResult {
  message?: string;
  /** What Helios did in Google; null when the person has no Google account. */
  google: { action: GoogleDeleteAction; ok: boolean } | null;
  /** What the delete left for the admin (a snapshot not taken). */
  notices: string[];
}

async function deleteUser(userId: string, googleAction?: GoogleDeleteAction): Promise<DeleteUserResult> {
  // A Google refusal is an error and changes nothing; otherwise Google did what was asked.
  await deletePerson(userId, googleAction ? { google_action: googleAction } : {});
  const notices = (await loadNotices(userId, 'delete')).map((n) => n.message);
  return { google: googleAction ? { action: googleAction, ok: true } : null, notices };
}

// ============ HOOKS ============

/**
 * Fetch users with filters
 */
export function useUsers(filters: UserFilters) {
  return useQuery({
    queryKey: userKeys.list(filters),
    queryFn: () => fetchUsers(filters),
    // Keep previous data while fetching new
    placeholderData: (previousData) => previousData,
  });
}

/**
 * Fetch status counts and departments for a user type
 */
export function useUserStatusCounts(tab: PeopleTab) {
  return useQuery({
    queryKey: userKeys.statusCounts(tab),
    queryFn: () => fetchAllUsersForCounts(tab),
    // Refresh less frequently since this is aggregate data
    staleTime: 30 * 1000, // 30 seconds
  });
}

/**
 * Fetch user counts by type (for tab badges)
 */
export function useUserCounts() {
  const queryClient = useQueryClient();

  const staffCount = useQuery({
    queryKey: userKeys.count('staff'),
    queryFn: () => fetchUserCount('staff'),
  });

  const guestCount = useQuery({
    queryKey: userKeys.count('guests'),
    queryFn: () => fetchUserCount('guests'),
  });

  const contactCount = useQuery({
    queryKey: userKeys.count('contacts'),
    queryFn: () => fetchUserCount('contacts'),
  });

  return {
    staff: staffCount.data ?? 0,
    guests: guestCount.data ?? 0,
    contacts: contactCount.data ?? 0,
    isLoading: staffCount.isLoading || guestCount.isLoading || contactCount.isLoading,
    refetch: () => {
      queryClient.invalidateQueries({ queryKey: userKeys.counts() });
    },
  };
}

/**
 * Update user status mutation
 */
export function useUpdateUserStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ userId, status }: { userId: string; status: string }) =>
      updateUserStatus(userId, status),
    onSuccess: () => {
      // Invalidate all user queries to refresh data
      queryClient.invalidateQueries({ queryKey: userKeys.all });
    },
  });
}

/**
 * Delete user mutation
 */
export function useDeleteUser() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ userId, googleAction }: { userId: string; googleAction?: GoogleDeleteAction }) =>
      deleteUser(userId, googleAction),
    onSuccess: () => {
      // Invalidate all user queries to refresh data
      queryClient.invalidateQueries({ queryKey: userKeys.all });
    },
  });
}

/**
 * Bulk status update mutation
 */
export function useBulkUpdateStatus() {
  const queryClient = useQueryClient();

  return useMutation({
    // One request per person, each reported: a refusal for one says nothing about the others.
    mutationFn: async ({ users, status }: { users: Array<{ id: string; email: string }>; status: string }): Promise<BulkStatusOutcome[]> => {
      const settled = await Promise.allSettled(users.map(u => updateUserStatus(u.id, status)));
      return settled.map((r, i) => r.status === 'fulfilled'
        ? { email: users[i].email, ok: true, change: r.value }
        : { email: users[i].email, ok: false, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: userKeys.all });
    },
  });
}

/**
 * Bulk delete mutation
 */
export function useBulkDelete() {
  const queryClient = useQueryClient();

  return useMutation({
    // One request per person, each reported: a refusal in Google leaves that
    // person untouched in Helios, and the others still go ahead.
    mutationFn: async ({ users, googleAction }: { users: Array<{ id: string; email: string }>; googleAction: GoogleDeleteAction }): Promise<BulkDeleteOutcome[]> => {
      const settled = await Promise.allSettled(users.map(u => deleteUser(u.id, googleAction)));
      return settled.map((r, i) => r.status === 'fulfilled'
        ? { email: users[i].email, ok: true, google: r.value.google }
        : { email: users[i].email, ok: false, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: userKeys.all });
    },
  });
}

export type BulkStatusOutcome =
  | { email: string; ok: true; change: StatusChange }
  | { email: string; ok: false; error: string };

export type BulkDeleteOutcome =
  | { email: string; ok: true; google: DeleteUserResult['google'] }
  | { email: string; ok: false; error: string };

/**
 * The organisation's deletion default (Settings > Advanced), preselected in every
 * delete dialog. 'keep' until the server has named one.
 */
export function useDeletionDefault(): GoogleDeleteAction {
  const { data } = useQuery({
    queryKey: ['sync-settings', 'deletionDefault'],
    queryFn: async (): Promise<GoogleDeleteAction> => {
      return deletionDefaultOf(await loadSyncSettings().catch(() => null));
    },
    staleTime: 60_000,
  });
  return data ?? 'keep';
}

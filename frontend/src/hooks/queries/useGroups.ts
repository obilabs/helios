/**
 * TanStack Query hooks for Groups data
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError, api, authFetch, messageOf } from '../../config/api';
import { GROUPS_BASE, loadGroups } from '../../lib/groupLists';
import { errorText } from '../../lib/errorText';
import { createGoogleGroup, syncGoogleGroups } from '../../lib/googleWorkspaceApi';
import { createMicrosoftGroup as createMicrosoftGroupRequest, listMicrosoftGroups } from '../../lib/microsoftApi';

export interface Group {
  id: string;
  name: string;
  description: string;
  email: string;
  memberCount: number;
  platform: string;
  type: string;
  createdAt: string;
}

export interface GroupFilters {
  platform?: string;
  search?: string;
}

interface CreateGroupData {
  /** Required by POST /google-workspace/groups. */
  organizationId?: string;
  email: string;
  name: string;
  description?: string;
}

const GROUPS_KEY = 'groups';

// Fetch all groups
async function fetchGroups(): Promise<Group[]> {
  let rows;
  try {
    rows = await loadGroups();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      throw new Error('Session expired. Please log in again.');
    }
    throw new Error(messageOf(err, 'Failed to load groups'));
  }

  // Core's groups with Helios's fields (lib/groupLists).
  const groups: Group[] = rows.map((group) => ({
    id: group.id,
    name: group.name,
    description: group.description || '',
    email: group.email ?? '',
    memberCount: group.member_count,
    platform: group.platform,
    type: group.group_type || (group.metadata?.adminCreated ? 'Admin' : 'User'),
    createdAt: group.created_at,
  }));

  // Also merge Microsoft 365 groups (a separate table/id-space). Best-effort:
  // /microsoft/groups returns [] when M365 isn't configured, so this is safe to
  // always call. These carry platform:'microsoft_365' so the row badge + the
  // GroupSlideOut route their operations to the /microsoft endpoints. Every
  // page is read, so a tenant with more groups than one page lists them all.
  try {
    for (const g of await listMicrosoftGroups()) {
      const isUnified = Array.isArray(g.group_types) && g.group_types.includes('Unified');
      groups.push({
        id: g.id,
        name: g.display_name,
        description: g.description || '',
        email: g.mail || '',
        memberCount: parseInt(String(g.member_count ?? '')) || 0,
        platform: 'microsoft_365',
        type: isUnified ? 'Microsoft 365' : 'Security',
        createdAt: g.last_sync_at || new Date().toISOString(),
      });
    }
  } catch {
    // M365 is optional — ignore fetch failures.
  }

  return groups;
}

// Create a new group
async function createGroup(data: CreateGroupData): Promise<Group> {
  return createGoogleGroup<Group>(data as unknown as Record<string, unknown>);
}

// Sync groups from Google Workspace
async function syncGroups(organizationId: string): Promise<void> {
  await syncGoogleGroups(organizationId);
}

// Delete a group
async function deleteGroup(groupId: string): Promise<void> {
  const response = await authFetch(`/api/v1/google-workspace/groups/${groupId}`, {
    method: 'DELETE',
  });

  const result = await response.json();

  if (!result.success) {
    throw new Error(errorText(result.error, 'Failed to delete group'));
  }
}

/**
 * Hook to fetch groups with TanStack Query
 */
export function useGroups(filters?: GroupFilters) {
  return useQuery({
    queryKey: [GROUPS_KEY, filters],
    queryFn: fetchGroups,
    select: (data) => {
      if (!filters) return data;

      return data.filter(group => {
        const matchesPlatform = !filters.platform || filters.platform === 'all' || group.platform === filters.platform;
        const matchesSearch = !filters.search ||
          group.name.toLowerCase().includes(filters.search.toLowerCase()) ||
          group.description.toLowerCase().includes(filters.search.toLowerCase()) ||
          group.email.toLowerCase().includes(filters.search.toLowerCase());
        return matchesPlatform && matchesSearch;
      });
    },
    staleTime: 2 * 60 * 1000, // 2 minutes
  });
}

/**
 * Hook to create a new group
 */
export function useCreateGroup() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: createGroup,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [GROUPS_KEY] });
    },
  });
}

/**
 * Hook to sync groups from Google Workspace
 */
export function useSyncGroups() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: syncGroups,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [GROUPS_KEY] });
    },
  });
}

/**
 * Hook to delete a group
 */
export function useDeleteGroup() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: deleteGroup,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [GROUPS_KEY] });
    },
  });
}

// ---------------------------------------------------------------------------
// Helios-only group create. The group lives in Helios alone (platform
// 'manual'): no email address, nothing is created in Google or Microsoft 365.
// Its membership can be set by rules on the group's Rules tab.
// ---------------------------------------------------------------------------

interface CreateHeliosGroupData {
  name: string;
  description?: string;
}

async function createHeliosGroup(data: CreateHeliosGroupData): Promise<{ id: string }> {
  // Core's group (groups.create).
  const group = await api<{ id: string }>(GROUPS_BASE, {
    method: 'POST',
    json: { name: data.name, description: data.description || null },
  });
  if (!group?.id) throw new Error('Failed to create group');
  return group;
}

/**
 * Hook to create a Helios-only group (rule-based membership).
 */
export function useCreateHeliosGroup() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: createHeliosGroup,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [GROUPS_KEY] });
    },
  });
}

// ---------------------------------------------------------------------------
// Microsoft 365 group create (the slideout calls lib/microsoftApi for
// update/delete/member ops).
// ---------------------------------------------------------------------------

interface CreateMicrosoftGroupData {
  displayName: string;
  description?: string;
  mailNickname?: string;
  securityEnabled?: boolean;
  mailEnabled?: boolean;
}

/**
 * A refusal throws with the reason for people: a group kind Microsoft cannot
 * manage (`group_not_manageable`), Microsoft 365 not connected
 * (`not_configured`) or a missing name (`validation_failed`).
 */
function createMicrosoftGroup(data: CreateMicrosoftGroupData): Promise<Record<string, unknown>> {
  return createMicrosoftGroupRequest({ ...data });
}

/**
 * Hook to create a Microsoft 365 group.
 */
export function useCreateMicrosoftGroup() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: createMicrosoftGroup,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [GROUPS_KEY] });
    },
  });
}

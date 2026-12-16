/**
 * Groups as the screens use them.
 *
 * The Groups routes serve @obilabs/core's items: a group (groups.list / get),
 * its members (groups.members.list) and its rules (groups.rules.list), paged
 * with `next_cursor`. Helios's own fields are on `/details` beside them: where
 * a group comes from and its link, and each member's address and Google role.
 * These loaders read every page and join the two by id.
 */
import type { Group, GroupMember, GroupRule } from '@obilabs/core';
import { api, apiAll } from '../config/api';
import { GROUPS_LIST_PATH } from '../config/apiPaths';

export const GROUPS_BASE = GROUPS_LIST_PATH;
const FULL = '?limit=500';

interface GroupDetails {
  id: string;
  group_type: string;
  external_url: string | null;
  is_public: boolean;
  allow_external_members: boolean;
  metadata: Record<string, unknown>;
  synced_at: string | null;
  created_by: string | null;
}

/** A group with Helios's fields. */
export type GroupRow = Group & Omit<GroupDetails, 'id'> & {
  /** external_source, or 'manual' for a group kept in Helios. */
  platform: string;
};

/** A member as the group screens show it. */
export interface GroupMemberRow {
  id: string;
  user_id: string;
  email: string;
  first_name: string;
  last_name: string;
  /** Role in a Google group: owner, manager or member. */
  role: string;
  /** How they are a member: assigned, dynamic or synced. */
  membership_source: string;
  joined_at: string;
}

function withDetails(g: Group, d: GroupDetails | undefined): GroupRow {
  return {
    ...g,
    group_type: d?.group_type ?? 'helios',
    external_url: d?.external_url ?? null,
    is_public: d?.is_public ?? false,
    allow_external_members: d?.allow_external_members ?? false,
    metadata: d?.metadata ?? {},
    synced_at: d?.synced_at ?? null,
    created_by: d?.created_by ?? null,
    platform: g.external_source || 'manual',
  };
}

/** Every group (all pages), with Helios's fields. */
export async function loadGroups(): Promise<GroupRow[]> {
  const [groups, details] = await Promise.all([
    apiAll<Group>(`${GROUPS_BASE}${FULL}`),
    api<GroupDetails[]>(`${GROUPS_BASE}/details`),
  ]);
  const byId = new Map((details ?? []).map((d) => [d.id, d]));
  return groups.map((g) => withDetails(g, byId.get(g.id)));
}

/** id, name and address of every group, for a picker. */
export async function listGroupNames(): Promise<Array<{ id: string; name: string; email: string | null; external_source: string | null }>> {
  const groups = await apiAll<Group>(`${GROUPS_BASE}${FULL}`);
  return groups.map((g) => ({ id: g.id, name: g.name, email: g.email, external_source: g.external_source }));
}

/** One group with Helios's fields. */
export async function loadGroup(id: string): Promise<GroupRow> {
  const [group, details] = await Promise.all([
    api<Group>(`${GROUPS_BASE}/${id}`),
    api<GroupDetails[]>(`${GROUPS_BASE}/details`),
  ]);
  return withDetails(group, (details ?? []).find((d) => d.id === id));
}

/** A group's members (all pages), with their address and Google role. */
export async function loadGroupMembers(id: string): Promise<GroupMemberRow[]> {
  const [members, details] = await Promise.all([
    apiAll<GroupMember>(`${GROUPS_BASE}/${id}/members${FULL}`),
    api<Array<{ person_id: string; email: string | null; role: string }>>(`${GROUPS_BASE}/${id}/members/details`),
  ]);
  const byPerson = new Map((details ?? []).map((d) => [d.person_id, d]));
  return members.map((m) => {
    const [first, ...rest] = m.person_name.split(' ');
    const extra = byPerson.get(m.person_id);
    return {
      id: m.id,
      user_id: m.person_id,
      email: extra?.email ?? '',
      first_name: first ?? '',
      last_name: rest.join(' '),
      role: extra?.role ?? 'member',
      membership_source: m.membership_source,
      joined_at: m.created_at,
    };
  });
}

/** A group's rules (all pages), in their order. */
export function loadGroupRules(id: string): Promise<GroupRule[]> {
  return apiAll<GroupRule>(`${GROUPS_BASE}/${id}/rules${FULL}`);
}

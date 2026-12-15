/**
 * Helios's built-in roles and what each holds. No database import, so tests
 * and pure modules can read it.
 *
 * The roles themselves are core's (owner, admin, technician, reader, member,
 * and recovery, which holds nothing); core creates them with the
 * organization. Their permissions are set by the product, here, and written
 * to core's role_permissions by lib/role-store.ts at setup and at every
 * start-up. Permission names come from @obilabs/core's Helios list; Helios
 * never defines one.
 *
 * - owner, admin: admin:full (every permission).
 * - technician: the reads, plus profile edits, group membership and
 *   lifecycle tasks. None of the sensitive actions (core's
 *   SENSITIVE_PERMISSIONS: someone else's password, mailbox, data, licences
 *   or identity, and offboarding), no account suspension, no bulk work, no
 *   settings, no proxies: those stay with admin:full.
 * - reader: the reads named in READER_PERMISSIONS (not the audit log, API
 *   keys, settings or anyone's mail).
 * - member: the self-service pages and the AI assistant.
 */
import type { HeliosPermission } from '@obilabs/core';

export type BuiltInRoleName = 'owner' | 'admin' | 'technician' | 'reader' | 'member';

export interface BuiltInRole {
  name: BuiltInRoleName;
  description: string;
  permissions: readonly HeliosPermission[];
}

/**
 * The reads a reader (and a technician) holds, named one by one. A read that
 * a later @obilabs/core adds is not granted by upgrading: it must be added
 * here, or to READS_NOT_FOR_READERS, and a test fails until it is
 * (roles-reader-list.test.ts).
 */
export const READER_PERMISSIONS: readonly HeliosPermission[] = [
  'organization:read',
  'people:read',
  'accounts:read',
  'companies:read',
  'departments:read',
  'job_titles:read',
  'employment_types:read',
  'cost_centers:read',
  'locations:read',
  'groups:read',
  'roles:read',
  'sync:read',
  'training:read',
  'signatures:read',
  'lifecycle:read',
  'security:read',
  'platform_licenses:read',
];

/**
 * Reads that are not part of "the reads": the audit log, API keys and
 * settings (administrators), the MTP pairing's own read (an API key scope,
 * never a person's), and another person's mail (a sensitive action).
 */
export const READS_NOT_FOR_READERS: readonly HeliosPermission[] = [
  'audit:read',
  'api_keys:read',
  'settings:read',
  'mtp:read',
  'mail_messages:read',
];

export const BUILT_IN_ROLES: readonly BuiltInRole[] = [
  {
    name: 'owner',
    description: 'Owns the organization. Full access; grants any role, including owner.',
    permissions: ['admin:full'],
  },
  {
    name: 'admin',
    description: 'Full access to Helios. Grants roles other than owner.',
    permissions: ['admin:full'],
  },
  {
    name: 'technician',
    description:
      'Day-to-day work: reads everything a reader does, edits profiles, manages group membership and works lifecycle tasks. ' +
      'Passwords, mailboxes, data transfers, licences, offboarding, suspensions and bulk changes stay with administrators.',
    permissions: [...READER_PERMISSIONS, 'people:write', 'groups:write', 'lifecycle:write', 'ai:write'],
  },
  {
    name: 'reader',
    description: 'Reads people, groups, lists, signatures, lifecycle and security; changes nothing.',
    permissions: READER_PERMISSIONS,
  },
  {
    name: 'member',
    description: 'A person using Helios for themselves: their own profile, the people directory and the AI assistant.',
    permissions: ['ai:write'],
  },
];

/** The roles an administrator may give someone from the people screens, lowest first. */
export const GRANTABLE_BUILT_IN_ROLES: readonly BuiltInRoleName[] = ['member', 'reader', 'technician', 'admin', 'owner'];

export function builtInRole(name: string): BuiltInRole | undefined {
  return BUILT_IN_ROLES.find((r) => r.name === name);
}

/**
 * The reads a reader and a technician hold are a list Helios names, not
 * "every read core has". Every Helios read in @obilabs/core is either on the
 * reader list or on the list of reads kept from readers, so a read added by
 * a core upgrade fails here until someone decides who gets it.
 */
import { describe, it, expect } from '@jest/globals';
import { permissionList } from '@obilabs/core';
import { READER_PERMISSIONS, READS_NOT_FOR_READERS, builtInRole } from '../lib/roles.js';

describe('the reader\'s reads', () => {
  const coreReads = permissionList('helios').filter((p) => p.endsWith(':read'));

  it('every core read is decided: on the reader list or kept from readers', () => {
    const decided = new Set<string>([...READER_PERMISSIONS, ...READS_NOT_FOR_READERS]);
    expect(coreReads.filter((p) => !decided.has(p))).toEqual([]);
  });

  it('no read is on both lists, and every name on them exists in core', () => {
    expect(READER_PERMISSIONS.filter((p) => READS_NOT_FOR_READERS.includes(p))).toEqual([]);
    expect([...READER_PERMISSIONS, ...READS_NOT_FOR_READERS].filter((p) => !coreReads.includes(p))).toEqual([]);
  });

  it('a reader and a technician hold none of the reads kept from readers', () => {
    for (const role of ['reader', 'technician']) {
      const held = builtInRole(role)!.permissions;
      expect([role, held.filter((p) => READS_NOT_FOR_READERS.includes(p))]).toEqual([role, []]);
    }
  });

  it('the reader list is exactly the one chosen (a change here is a decision)', () => {
    expect([...READER_PERMISSIONS].sort()).toEqual([
      'accounts:read', 'companies:read', 'cost_centers:read', 'departments:read', 'employment_types:read',
      'groups:read', 'job_titles:read', 'lifecycle:read', 'locations:read', 'organization:read',
      'people:read', 'platform_licenses:read', 'roles:read', 'security:read', 'signatures:read',
      'sync:read', 'training:read',
    ]);
  });
});

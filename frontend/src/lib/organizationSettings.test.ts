import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCoreReply } from '@obilabs/core';
import {
  deletionDefaultOf, loadAdmins, loadDelegations, loadLicenseLimits, loadOrganization, loadSyncSettings,
} from './organizationSettings';

/**
 * The screens that read the organization and settings routes, against replies
 * in @obilabs/core's shapes (backend db/organization-on-core.db.test.ts). The
 * organization item is checked with core's parseCoreReply first.
 */

function stub(body: unknown, status = 200) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify(body), { status });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const T = '2026-12-01T10:00:00.000Z';
const organization = {
  id: '00000000-0000-4000-8000-000000000001', name: 'Example Ltd', domain: 'example.test',
  website_url: null, logo_url: null, email: null, phone: null, location_id: null, location_name: null,
  timezone: 'UTC', setup_completed_at: T, created_at: T, updated_at: T,
};

describe('organization and settings reads', () => {
  it('reads core\'s organization item', async () => {
    const reply = { data: organization };
    parseCoreReply('organization.get', reply);
    const calls = stub(reply);
    await expect(loadOrganization()).resolves.toEqual(organization);
    expect(calls).toEqual(['/api/v1/organization/current']);
  });

  it('reads sync settings and their deletion default', async () => {
    stub({ data: { interval_seconds: 900, auto_sync_enabled: true, deletion_default: 'suspend' } });
    const settings = await loadSyncSettings();
    expect(deletionDefaultOf(settings)).toBe('suspend');
    expect(deletionDefaultOf({ deletion_default: 'delete' })).toBe('delete');
    // Nothing answered: nothing assumed.
    expect(deletionDefaultOf({ deletion_default: null })).toBe('keep');
    expect(deletionDefaultOf(null)).toBe('keep');
    expect(deletionDefaultOf({ deletion_default: 'archive' as never })).toBe('keep');
  });

  it('reads licence limits, delegations and administrators from { data }', async () => {
    stub({ data: { google: 25, microsoft: null } });
    await expect(loadLicenseLimits()).resolves.toEqual({ google: 25, microsoft: null });
    stub({ data: { delegations: [{ mailbox: 'a@example.test', delegates: [] }], mailboxes_checked: 3, errors: [] } });
    await expect(loadDelegations()).resolves.toMatchObject({ mailboxes_checked: 3 });
    stub({ data: [{ id: organization.id, email: 'a@example.test' }] });
    await expect(loadAdmins()).resolves.toHaveLength(1);
  });

  it('a core error reply throws with its message', async () => {
    stub({ error: { code: 'internal_error', message: 'Failed to list delegations' } }, 500);
    await expect(loadDelegations()).rejects.toMatchObject({ status: 500, code: 'internal_error', message: 'Failed to list delegations' });
  });

  it('a permission refusal (legacy body, kept as it was) throws with its message', async () => {
    stub({ success: false, error: 'Missing permission', requiredPermission: 'roles:read' }, 403);
    await expect(loadAdmins()).rejects.toMatchObject({ status: 403, message: 'Missing permission' });
  });
});

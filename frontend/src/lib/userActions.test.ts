import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../config/api';
import {
  assignGoogleLicense, changeUserRole, changeUserStatus, loadEmailSettings, loadGoogleLicenses,
  loadUserActivity, loadUserCount, loadUserGroups, loadUserStats, reassignReports, removeGoogleLicense,
  saveEmailSettings, sendPasswordReset,
} from './userActions';

/**
 * The screens that call the /organization/users routes Helios serves itself
 * (count, stats, role, status, reset link, activity, groups, email settings,
 * Google licence, reassigning reports), against replies in @obilabs/core's
 * shapes (backend db/organization-users-on-core.db.test.ts).
 */

type Reply = { body: unknown; status?: number };

function stub(...replies: Reply[]) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  let i = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body as string | undefined });
    const r = replies[Math.min(i++, replies.length - 1)];
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const ID = '10000000-0000-4000-8000-000000000001';
const BASE = '/api/v1/organization/users';

describe('reads', () => {
  it('count and stats come from { data }', async () => {
    const calls = stub({ body: { data: { count: 7 } } });
    await expect(loadUserCount('guests')).resolves.toBe(7);
    expect(calls[0].url).toBe(`${BASE}/count?person_type=contact&has_guest_account=true`);

    stub({ body: { data: { total: 3, by_role: { owner: 1 } } } });
    await expect(loadUserStats()).resolves.toEqual({ total: 3, by_role: { owner: 1 } });
  });

  it('a count the server refuses is 0, except a lapsed session', async () => {
    stub({ body: { error: { code: 'internal_error', message: 'Failed to count users' } }, status: 500 });
    await expect(loadUserCount('staff')).resolves.toBe(0);
    stub({ body: { error: { code: 'unauthorized', message: 'Sign in to continue.' } }, status: 401 });
    await expect(loadUserCount('staff')).rejects.toThrow('Session expired. Please log in again.');
  });

  it('groups follow next_cursor to the end; activity reads one page', async () => {
    const calls = stub(
      { body: { data: [{ id: 'g1' }], next_cursor: 'c2' } },
      { body: { data: [{ id: 'g2' }], next_cursor: null } },
    );
    await expect(loadUserGroups(ID)).resolves.toEqual([{ id: 'g1' }, { id: 'g2' }]);
    expect(calls.map((c) => c.url)).toEqual([`${BASE}/${ID}/groups`, `${BASE}/${ID}/groups?cursor=c2`]);

    const act = stub({ body: { data: [{ id: 'e1' }], next_cursor: 'more' } });
    await expect(loadUserActivity(ID)).resolves.toEqual([{ id: 'e1' }]);
    expect(act[0].url).toBe(`${BASE}/${ID}/activity?limit=50`);
  });

  it('email settings and Google licences come from { data }', async () => {
    stub({ body: { data: { person_id: ID, forwarding: null, delegates: [{ email: 'a@x.test' }] } } });
    await expect(loadEmailSettings(ID)).resolves.toMatchObject({ delegates: [{ email: 'a@x.test' }] });

    stub({ body: { data: { email: 'p@x.test', licenses: [{ product_id: 'Google-Apps', sku_id: '1', sku_name: 'S' }] } } });
    await expect(loadGoogleLicenses(ID)).resolves.toEqual([{ product_id: 'Google-Apps', sku_id: '1', sku_name: 'S' }]);
  });
});

describe('changes', () => {
  it('role, licence and reassigning send the body and read { data }', async () => {
    const calls = stub({ body: { data: { id: ID, role: 'reader' } } });
    await changeUserRole(ID, 'reader');
    expect(calls[0]).toMatchObject({ url: `${BASE}/${ID}/role`, method: 'PUT', body: JSON.stringify({ role: 'reader' }) });

    const lic = stub({ body: { data: { action: 'unchanged' } } });
    await expect(assignGoogleLicense(ID, '1010020020')).resolves.toMatchObject({ action: 'unchanged' });
    expect(lic[0]).toMatchObject({ method: 'PUT', body: JSON.stringify({ sku_id: '1010020020' }) });

    const del = stub({ body: { data: { action: 'removed' } } });
    await removeGoogleLicense(ID, { product_id: 'Google-Apps', sku_id: 'a b' });
    expect(del[0]).toMatchObject({ url: `${BASE}/${ID}/google-license?sku_id=a%20b&product_id=Google-Apps`, method: 'DELETE' });

    stub({ body: { data: { total_reports: 2, reassigned_count: 2, results: [], message: 'Done' } } });
    await expect(reassignReports(ID, { mode: 'all_to_one', target_manager_id: ID })).resolves.toMatchObject({ reassigned_count: 2 });
  });

  it('email settings return the per-part results', async () => {
    stub({ body: { data: { person_id: ID, email: 'p@x.test', results: { delegates_added: [{ email: 'd@x.test', success: false, error: 'No' }] } } } });
    await expect(saveEmailSettings(ID, { add_delegates: ['d@x.test'] })).resolves.toEqual({
      delegates_added: [{ email: 'd@x.test', success: false, error: 'No' }],
    });
  });

  it('a reset link answers sent or queued, each with its message', async () => {
    stub({ body: { data: { email_state: 'queued', message: 'Not sent yet' } }, status: 202 });
    await expect(sendPasswordReset(ID)).resolves.toEqual({ email_state: 'queued', message: 'Not sent yet' });
  });

  it('a status refusal carries its code; a guard refusal its words', async () => {
    const calls = stub({ body: { error: { code: 'account_blocked', message: 'This account is blocked.' } }, status: 409 });
    const blocked = await changeUserStatus(ID, 'active').catch((e) => e);
    expect(blocked).toBeInstanceOf(ApiError);
    expect([blocked.status, blocked.code, blocked.message]).toEqual([409, 'account_blocked', 'This account is blocked.']);
    expect(calls[0]).toMatchObject({ method: 'PATCH', body: JSON.stringify({ status: 'active' }) });

    const again = stub({ body: { data: { person_id: ID, status: 'active', is_active: true } } });
    await changeUserStatus(ID, 'active', { unblock: true });
    expect(again[0].body).toBe(JSON.stringify({ status: 'active', unblock: true }));

    stub({ body: { success: false, error: 'Only an administrator can unblock an account' }, status: 403 });
    await expect(changeUserStatus(ID, 'active', { unblock: true })).rejects.toThrow('Only an administrator can unblock an account');
  });
});

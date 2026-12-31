import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { UserTable } from './UserTable';
import { fakeApi, ok, page, refuse, renderPage, type FakeCall } from '../test/renderPage';

/**
 * The Users tabs ask the API by person type: Staff (person_type=staff), Guests
 * (contacts with a guest account) and Contacts (contacts without one). The
 * Guests tab says which vendor reports the guest account and shows no expiry
 * (no vendor field Helios reads gives one).
 */
const USERS = 'GET /api/v1/organization/users';
const DETAILS = 'GET /api/v1/organization/users/details';
const T = '2026-12-01T10:00:00.000Z';
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const item = (n: number, personType: 'staff' | 'contact') => ({
  id: ID(n), person_type: personType, company_id: null, company_name: personType === 'contact' ? 'Acme' : null,
  first_name: `Pat${n}`, last_name: 'Lee', preferred_name: null, pronouns: null, email: `pat${n}@example.com`,
  work_phone: null, mobile_phone: null, photo_url: null, job_title_id: null, job_title_name: null,
  department_id: null, department_name: null, location_id: null, location_name: null,
  employment_type_id: null, employment_type_name: null, cost_center_id: null, cost_center_name: null,
  reports_to_id: null, reports_to_name: null, employee_id: null, start_date: null, end_date: null,
  created_at: T, updated_at: T, deleted_at: null,
});

const details = (n: number, extra: Record<string, unknown> = {}) => ({
  id: ID(n), status: 'active', is_active: true, role: null, role_names: [], has_guest_account: false,
  is_external_admin: false, account_purpose: 'person', account_status: null, platforms: ['local'], source: 'local',
  google_workspace_id: null, google_workspace_state: null, google_workspace_sync_status: null, google_workspace_last_sync: null,
  google_workspace_is_guest_account: null, microsoft_365_id: null, microsoft_365_upn: null, microsoft_365_sync_status: null,
  microsoft_365_last_sync: null, microsoft_365_is_guest_account: null, last_sign_in_at: null,
  google: null, google_setup_remaining_ms: null, ...extra,
});

/** Answers each list call with the people its query selects. */
function people(rows: Array<{ n: number; personType: 'staff' | 'contact'; guest: boolean; extra?: Record<string, unknown> }>) {
  const select = (call: FakeCall) => {
    const q = new URL(call.url, 'http://localhost').searchParams;
    return rows.filter((r) => (!q.get('person_type') || q.get('person_type') === r.personType)
      && (!q.has('has_guest_account') || (q.get('has_guest_account') === 'true') === r.guest));
  };
  return {
    [USERS]: (call: FakeCall) => page(select(call).map((r) => item(r.n, r.personType))),
    [DETAILS]: (call: FakeCall) => page(select(call).map((r) => details(r.n, { has_guest_account: r.guest, ...r.extra }))),
    'GET /api/v1/organization/users/google-only': page([]),
    'GET /api/v1/organization/sync-settings': ok({ deletion_default: 'delete' }),
  };
}

const ROWS = [
  { n: 1, personType: 'staff' as const, guest: false },
  { n: 2, personType: 'contact' as const, guest: true, extra: { microsoft_365_id: 'm-2', microsoft_365_is_guest_account: true } },
  { n: 3, personType: 'contact' as const, guest: false },
];

describe('Users tabs', () => {
  it('Guests: contacts with a guest account, with the vendor that reports it and no Expires column', async () => {
    const api = fakeApi(people(ROWS));
    renderPage(<UserTable organizationId="org-1" tab="guests" />, { permissions: ['admin:full'] });

    expect(await screen.findByText('pat2@example.com')).toBeInTheDocument();
    expect(screen.queryByText('pat1@example.com')).not.toBeInTheDocument();
    expect(screen.queryByText('pat3@example.com')).not.toBeInTheDocument();
    expect(screen.getByText('Guest account')).toBeInTheDocument();
    expect(screen.getByText('Microsoft 365')).toBeInTheDocument();
    expect(screen.queryByText('Expires')).not.toBeInTheDocument();
    expect(screen.queryByText('No expiry')).not.toBeInTheDocument();
    const listCalls = api.calls.filter((c) => c.key === USERS).map((c) => c.url);
    expect(listCalls.every((u) => u.includes('person_type=contact') && u.includes('has_guest_account=true'))).toBe(true);
  });

  it('Contacts: contacts with no guest account', async () => {
    fakeApi(people(ROWS));
    renderPage(<UserTable organizationId="org-1" tab="contacts" />, { permissions: ['admin:full'] });
    expect(await screen.findByText('pat3@example.com')).toBeInTheDocument();
    expect(screen.queryByText('pat2@example.com')).not.toBeInTheDocument();
    expect(screen.getAllByText('Acme').length).toBeGreaterThan(0);
  });

  it('Staff: person_type=staff only', async () => {
    const api = fakeApi(people(ROWS));
    renderPage(<UserTable organizationId="org-1" tab="staff" />, { permissions: ['admin:full'] });
    expect(await screen.findByText('pat1@example.com')).toBeInTheDocument();
    expect(screen.queryByText('pat2@example.com')).not.toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === USERS).every((c) => c.url.includes('person_type=staff'))).toBe(true);
  });
});

describe('making people active from the list', () => {
  const change = (n: number, cancelled: string[], planned: string[] = []) => ok({ person_id: ID(n), status: 'active', is_active: true, reassigned: null, platforms: [], cancelled_offboardings: cancelled, offboarding_cancelled: cancelled.length > 0, planned_offboardings: planned.map((day) => ({ id: day, scheduled_for: `${day}T12:00:00.000Z` })) });
  const AWAY = [1, 2].map((n) => ({ n, personType: 'staff' as const, guest: false, extra: { status: 'suspended', is_active: false } }));

  it.each([
    ['none of them', [], [], null],
    ['one of them', ['a1'], [], /^2 people are active again\. The offboarding that was under way for 1 of them was cancelled\.$/],
    ['nobody, and that both have one planned', [], ['2031-02-01', '2031-01-05'], /^2 people are active again\. An offboarding of 2 of them is still planned, the first for .*2031.*\. If they are to stay, cancel it under Scheduled Actions\.$/],
  ])('says that it stopped the offboarding of %s', async (_who, cancelled, planned, said) => {
    const api = fakeApi({ ...people(AWAY),
      [`PATCH /api/v1/organization/users/${ID(1)}/status`]: change(1, cancelled, planned.slice(0, 1)), [`PATCH /api/v1/organization/users/${ID(2)}/status`]: change(2, [], planned.slice(1)) });
    const { user } = renderPage(<UserTable organizationId="org-1" tab="staff" />, { permissions: ['admin:full'] });
    await screen.findByText('pat1@example.com');
    await user.click(screen.getAllByRole('checkbox')[0]);
    await user.click(await screen.findByRole('button', { name: /^Activate/ }));
    const buttons = await screen.findAllByRole('button', { name: /^Activate/ });
    await user.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.calls.filter((c) => c.method === 'PATCH')).toHaveLength(2));
    if (said) expect(await screen.findByText(said)).toBeInTheDocument();
    else expect(screen.queryByText(/was cancelled|still planned/)).toBeNull();
  });
});

describe('changing several people when one is refused', () => {
  const people2 = (status: string) => people([1, 2].map((n) => ({ n, personType: 'staff' as const, guest: false, extra: { status, is_active: status === 'active' } })));
  it.each([
    ['Activate', 'suspended', 'One person is active again. The offboarding that was under way for this person was cancelled.'],
    ['Suspend', 'active', 'One person is suspended.'],
  ])('%s: says who was, and who was not and why; the list is read again', async (button, status, said) => {
    const api = fakeApi({ ...people2(status),
      [`PATCH /api/v1/organization/users/${ID(1)}/status`]: ok({ person_id: ID(1), status, is_active: true, reassigned: null, platforms: [], cancelled_offboardings: ['a1'], offboarding_cancelled: true, planned_offboardings: [] }),
      [`PATCH /api/v1/organization/users/${ID(2)}/status`]: refuse(502, 'upstream_error', 'Google said no.') });
    const { user } = renderPage(<UserTable organizationId="org-1" tab="staff" />, { permissions: ['admin:full'] });
    await screen.findByText('pat1@example.com');
    await user.click(screen.getAllByRole('checkbox')[0]);
    await user.click(await screen.findByRole('button', { name: new RegExp(`^${button}`) }));
    const reads = () => api.calls.filter((c) => c.key === USERS).length;
    const before = reads();
    const buttons = await screen.findAllByRole('button', { name: new RegExp(`^${button}`) });
    await user.click(buttons[buttons.length - 1]);
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Some people were not changed' })).toBeInTheDocument();
    expect(screen.getByText(/Google said no\./).textContent).toBe('pat2@example.com: Google said no.');
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });
});

describe('restoring a deleted person from the list', () => {
  it('says that an offboarding of theirs is still planned, when, and where to cancel it', async () => {
    const said = 'An offboarding of this person is still planned for 2031-01-01 09:00 UTC. If they are to stay, cancel it under Scheduled Actions.';
    fakeApi({ ...people([{ n: 1, personType: 'staff', guest: false, extra: { status: 'deleted', is_active: false } }]),
      [`PATCH /api/v1/organization/users/${ID(1)}/restore`]: ok(item(1, 'staff')),
      [`GET /api/v1/organization/users/${ID(1)}/details`]: ok(details(1, { notices: [{ action: 'restore', code: 'offboarding_planned', message: said, created_at: T }] })) });
    const { user } = renderPage(<UserTable organizationId="org-1" tab="staff" statusFilter="deleted" />, { permissions: ['admin:full'] });
    await screen.findByText('pat1@example.com');
    await user.click(document.querySelector('.btn-ellipsis') as HTMLElement);
    await user.click(await screen.findByRole('button', { name: 'Restore user...' }));
    await user.click(await screen.findByRole('button', { name: 'Restore' }));
    expect(await screen.findByText(said)).toBeInTheDocument();
  });
});

describe('deleting from the list', () => {
  const GOOGLE = [{ n: 1, personType: 'staff' as const, guest: false, extra: { google_workspace_id: 'g-1', platforms: ['google_workspace'] } }];
  const NEEDS_SAVING = { interval_seconds: null, auto_sync_enabled: null, deletion_default: null, field_ownership: null, needs_saving: true };
  it.each([
    ['keeping the Google account while the sync settings need saving again', NEEDS_SAVING, /^Leave the Google account active/],
    ['the saved default otherwise', { deletion_default: 'suspend', needs_saving: false }, /^Suspend in Google/],
  ])('preselects %s, for one person and for several', async (_what, settings, chosen) => {
    fakeApi({ ...people(GOOGLE), 'GET /api/v1/organization/sync-settings': ok(settings) });
    const { user } = renderPage(<UserTable organizationId="org-1" tab="staff" />, { permissions: ['admin:full'] });
    await screen.findByText('pat1@example.com');
    await user.click(document.querySelector('.btn-ellipsis') as HTMLElement);
    await user.click(await screen.findByRole('button', { name: 'Delete...' }));
    expect(await screen.findByRole('radio', { name: chosen })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    const boxes = screen.getAllByRole('checkbox');
    await user.click(boxes[boxes.length - 1]);
    await user.click(await screen.findByRole('button', { name: /^Delete/ }));
    expect(await screen.findByRole('radio', { name: chosen })).toBeChecked();
  });
});

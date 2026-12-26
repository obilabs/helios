import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCoreReply, type CoreEndpoint } from '@obilabs/core';
import {
  createPerson,
  createPersonWithOutcome,
  deletePerson,
  isPartiallyApplied,
  loadNotices,
  loadGoogleOnlyAccounts,
  loadPeople,
  loadPerson,
  restorePerson,
  toPersonView,
  updatePerson,
  type PersonDetails,
} from './people';

/**
 * The screens' people, against replies in @obilabs/core's shapes. Every item
 * and list reply below is first checked with core's parseCoreReply, so the
 * fixtures are the shapes the backend serves (backend people-on-core.db.test.ts).
 */

type Reply = { status?: number; body?: unknown };
type Route = { endpoint?: CoreEndpoint; reply: Reply };

function stubRoutes(routes: Record<string, Route | Route[]>) {
  const calls: Array<{ call: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ call: `${method} ${url}`, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const entry = routes[`${method} ${url}`] ?? routes[url];
    const route = Array.isArray(entry) ? entry.shift() : entry;
    if (!route) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 });
    if (route.endpoint) parseCoreReply(route.endpoint, route.reply.body);
    return new Response(route.reply.body === undefined ? null : JSON.stringify(route.reply.body), { status: route.reply.status ?? 200 });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const T = '2026-12-01T10:00:00.000Z';
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USERS = '/api/v1/organization/users';

const person = (n: number, extra: Record<string, unknown> = {}) => ({
  id: ID(n), person_type: 'staff', company_id: null, company_name: null,
  first_name: `Ann${n}`, last_name: 'Lee', preferred_name: null, pronouns: null,
  email: `ann${n}@example.test`, work_phone: null, mobile_phone: '555-0100', photo_url: null,
  job_title_id: ID(900), job_title_name: 'Engineer', department_id: ID(901), department_name: 'Platform',
  location_id: null, location_name: null, employment_type_id: null, employment_type_name: null,
  cost_center_id: null, cost_center_name: null, reports_to_id: n === 2 ? ID(1) : null, reports_to_name: n === 2 ? 'Ann1 Lee' : null,
  is_vip: false, is_primary_contact: false, is_technical_contact: false, is_billing_contact: false,
  tags: [], employee_id: null, start_date: '2026-01-05', end_date: null, notes: null, custom_fields: {},
  external_source: null, external_id: null, last_synced_at: null, account_id: ID(500 + n),
  created_at: T, updated_at: T, deleted_at: null, deleted_by: null, deleted_reason: null, restored_at: null, restored_by: null,
  ...extra,
});

const details = (n: number, extra: Partial<PersonDetails> = {}): PersonDetails => ({
  id: ID(n), status: 'active', is_active: true, role: 'user', role_names: ['Member'],
  has_guest_account: false, is_external_admin: false, account_purpose: 'person', account_status: 'active',
  platforms: ['local', 'google_workspace'], source: 'helios',
  google_workspace_id: `g-${n}`, google_workspace_state: 'active', google_workspace_sync_status: 'synced', google_workspace_last_sync: T,
  google_workspace_is_guest_account: false,
  microsoft_365_id: null, microsoft_365_upn: null, microsoft_365_sync_status: null, microsoft_365_last_sync: null,
  microsoft_365_is_guest_account: null,
  last_sign_in_at: T,
  bio: null, timezone: 'UTC', preferred_language: null, work_phone_extension: null, professional_designations: null,
  organizational_unit: '/Staff', org_unit_path: '/Staff', github_username: null, slack_user_id: null,
  jumpcloud_user_id: null, associate_id: null,
  google: { google_id: `g-${n}`, department: 'Platform', org_unit_path: '/Staff', job_title_name: 'Engineer', last_sign_in_at: T, is_suspended: n === 2 },
  google_setup_remaining_ms: n === 1 ? 60_000 : null,
  ...extra,
});

describe('loadPeople', () => {
  it('reads every page of people and of their details, and joins them by id', async () => {
    const calls = stubRoutes({
      [`${USERS}?person_type=staff&limit=500`]: { endpoint: 'people.list', reply: { body: { data: [person(1)], next_cursor: 'c2' } } },
      [`${USERS}?person_type=staff&limit=500&cursor=c2`]: { endpoint: 'people.list', reply: { body: { data: [person(2)], next_cursor: null } } },
      [`${USERS}/details?person_type=staff&limit=500`]: { reply: { body: { data: [details(2), details(1)], next_cursor: null } } },
    });
    const before = Date.now();
    const people = await loadPeople('person_type=staff');
    expect(calls.map((c) => c.call)).toEqual(expect.arrayContaining([
      `GET ${USERS}?person_type=staff&limit=500`,
      `GET ${USERS}?person_type=staff&limit=500&cursor=c2`,
      `GET ${USERS}/details?person_type=staff&limit=500`,
    ]));
    expect(people.map((p) => p.id)).toEqual([ID(1), ID(2)]);
    expect(people[0]).toMatchObject({
      email: 'ann1@example.test', firstName: 'Ann1', lastName: 'Lee', role: 'user', isActive: true,
      job_title_name: 'Engineer', department: 'Platform', mobile_phone: '555-0100', startDate: '2026-01-05',
      googleWorkspaceId: 'g-1', organizationalUnit: '/Staff', platforms: ['local', 'google_workspace'],
      last_sign_in_at: T, userStatus: 'active', status: undefined,
    });
    expect(people[0].googleSetupUntil).toBeGreaterThanOrEqual(before + 60_000);
    // Manager by id and name; Google's suspension shows as the status.
    expect(people[1]).toMatchObject({ reports_to_id: ID(1), reports_to_name: 'Ann1 Lee', status: 'suspended', googleSetupUntil: undefined });
  });

  it('Google accounts no person holds come from their own list', async () => {
    stubRoutes({
      [`${USERS}/google-only?limit=500`]: { reply: { body: { data: [{
        id: 'gw-1', google_id: 'g-9', email: 'shared@example.test', first_name: null, last_name: null, display_name: null,
        is_admin: false, is_suspended: true, org_unit_path: '/', department: null, job_title_name: null, last_sign_in_at: null, created_at: T,
      }], next_cursor: null } } },
    });
    const [g] = await loadGoogleOnlyAccounts();
    expect(g).toMatchObject({ id: 'gw-1', firstName: 'shared', status: 'suspended', platforms: ['google_workspace'], googleOnly: true });
  });
});

describe('one person', () => {
  it('reads core\'s item and the details, with the alternate address', async () => {
    stubRoutes({
      [`${USERS}/${ID(1)}`]: { endpoint: 'people.get', reply: { body: { data: person(1) } } },
      [`${USERS}/${ID(1)}/details`]: { reply: { body: { data: details(1, { alternate_email: 'ann@home.test' }) } } },
    });
    expect(await loadPerson(ID(1))).toMatchObject({ id: ID(1), alternateEmail: 'ann@home.test', role: 'user' });
  });

  it('person type comes from core\'s item; the guest account facts from the details', () => {
    const guest = toPersonView(
      person(4, { person_type: 'contact', company_name: 'Acme' }) as any,
      details(4, { has_guest_account: true, google_workspace_id: null, google_workspace_is_guest_account: null,
        microsoft_365_id: 'm-4', microsoft_365_is_guest_account: true }),
    );
    expect(guest.personType).toBe('contact');
    expect(guest.hasGuestAccount).toBe(true);
    expect(guest.microsoft365IsGuestAccount).toBe(true);
    expect(guest.googleWorkspaceIsGuestAccount).toBeUndefined();
    expect(guest.company).toBe('Acme');

    // Staff through a member Google account, with a guest Microsoft account beside it.
    const mixed = toPersonView(person(5) as any, details(5, { has_guest_account: true,
      microsoft_365_id: 'm-5', microsoft_365_is_guest_account: true }));
    expect(mixed.personType).toBe('staff');
    expect(mixed.googleWorkspaceIsGuestAccount).toBe(false);
    expect(mixed.microsoft365IsGuestAccount).toBe(true);
  });

  it('without details, a person is read from core\'s item alone', () => {
    const view = toPersonView(person(3, { deleted_at: T }) as any);
    expect(view).toMatchObject({ id: ID(3), isActive: false, role: 'user', platforms: ['local'], deletedAt: T });
  });
});

describe('writes', () => {
  it('create: 201 is created, 202 is created with the setup email still queued', async () => {
    stubRoutes({
      [`POST ${USERS}`]: [
        { endpoint: 'people.create', reply: { status: 201, body: { data: person(4) } } },
        { endpoint: 'people.create', reply: { status: 202, body: { data: person(5) } } },
      ],
    });
    expect(await createPerson({ email: 'a@example.test' })).toMatchObject({ person: { id: ID(4) }, setupEmailQueued: false });
    expect(await createPerson({ email: 'b@example.test' })).toMatchObject({ person: { id: ID(5) }, setupEmailQueued: true });
  });

  it('create: a partial create is a warning naming the person, a refusal throws', async () => {
    const partial = { error: { code: 'partially_applied', message: 'c@example.test was created, but the Google licence was not assigned.', details: { person_id: ID(6), failed_steps: ['google_licence'] } } };
    stubRoutes({
      [`POST ${USERS}`]: [
        { reply: { status: 502, body: partial } },
        { reply: { status: 409, body: { error: { code: 'conflict', message: 'User with this email already exists' } } } },
        // The legacy role refusal body is kept as it was.
        { reply: { status: 400, body: { success: false, error: 'An administrator cannot be created directly.' } } },
      ],
    });
    expect(await createPersonWithOutcome({ email: 'c@example.test', first_name: 'C', last_name: 'D' })).toEqual({
      kind: 'partial', message: partial.error.message, personId: ID(6),
    });
    await expect(createPersonWithOutcome({ email: 'c@example.test' })).rejects.toMatchObject({ status: 409, code: 'conflict' });
    await expect(createPersonWithOutcome({ email: 'x@example.test', role: 'admin' })).rejects.toMatchObject({ status: 400, message: 'An administrator cannot be created directly.' });
  });

  it('create: says when the setup email is still in the queue', async () => {
    stubRoutes({ [`POST ${USERS}`]: { endpoint: 'people.create', reply: { status: 202, body: { data: person(7) } } } });
    const outcome = await createPersonWithOutcome({ email: 'e@example.test', first_name: 'E', last_name: 'F', password_setup_method: 'email_link' });
    expect(outcome.kind).toBe('queued');
    expect(outcome.message).toMatch(/NOT been sent yet/);
  });

  it('update, delete and restore answer core\'s item; a platform refusal on update is partially_applied', async () => {
    const calls = stubRoutes({
      [`PUT ${USERS}/${ID(1)}`]: [
        { endpoint: 'people.update', reply: { body: { data: person(1) } } },
        { reply: { status: 502, body: { error: { code: 'partially_applied', message: 'Saved in Helios, but Google Workspace refused the change.', details: { person_id: ID(1), warnings: ['Google Workspace refused the change'] } } } } },
      ],
      [`DELETE ${USERS}/${ID(1)}`]: { endpoint: 'people.delete', reply: { body: { data: person(1, { deleted_at: T }) } } },
      [`PATCH ${USERS}/${ID(1)}/restore`]: { endpoint: 'people.restore', reply: { body: { data: person(1, { restored_at: T }) } } },
    });
    expect((await updatePerson(ID(1), { first_name: 'Ann1' })).id).toBe(ID(1));
    const err = await updatePerson(ID(1), { first_name: 'Ann1' }).catch((e) => e);
    expect(isPartiallyApplied(err)).toEqual({ personId: ID(1), message: 'Saved in Helios, but Google Workspace refused the change.' });
    expect((await deletePerson(ID(1), { google_action: 'suspend' })).deleted_at).toBe(T);
    expect((await restorePerson(ID(1))).restored_at).toBe(T);
    expect(calls.find((c) => c.call.startsWith('DELETE'))?.body).toEqual({ google_action: 'suspend' });
    expect(isPartiallyApplied(new Error('x'))).toBeNull();
  });

  it('create: the first-password hint is shown only when the server says one was kept', async () => {
    const body = { email: 'g@example.test', first_name: 'G', last_name: 'H', password_setup_method: 'email_link', create_in_google: true };
    const hint = { action: 'create', code: 'initial_password_available', message: 'Their first Google password can be revealed once under Show initial password in their panel.', created_at: T };
    stubRoutes({
      [`POST ${USERS}`]: [
        { endpoint: 'people.create', reply: { status: 201, body: { data: person(8) } } },
        { endpoint: 'people.create', reply: { status: 201, body: { data: person(9) } } },
      ],
      [`${USERS}/${ID(8)}/details`]: { reply: { body: { data: details(8, { notices: [hint] as any }) } } },
      // Storing the first password failed: the server notes nothing.
      [`${USERS}/${ID(9)}/details`]: { reply: { body: { data: details(9, { notices: [] }) } } },
    });
    expect((await createPersonWithOutcome(body)).message).toContain(hint.message);
    expect((await createPersonWithOutcome(body)).message).not.toMatch(/Show initial password/);
  });

  it('restore and delete notes are read from the person\'s details, by kind', async () => {
    stubRoutes({
      [`${USERS}/${ID(1)}/details`]: { reply: { body: { data: details(1, { notices: [
        { action: 'restore', code: 'restored_helios_only', message: 'ann1@example.test is restored in Helios.', created_at: T },
      ] as any }) } } },
    });
    expect((await loadNotices(ID(1), 'restore')).map((n) => n.code)).toEqual(['restored_helios_only']);
    expect(await loadNotices(ID(1), 'delete')).toEqual([]);
    // A details read that fails gives no notes; the write itself already succeeded.
    expect(await loadNotices(ID(2), 'restore')).toEqual([]);
  });
});

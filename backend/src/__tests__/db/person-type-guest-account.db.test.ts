/**
 * Staff, contacts and guest accounts, against a real database (CI "Seed
 * Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that
 * database.
 *
 * Whether an account is a guest is the vendor's fact, stored on the platform
 * account (`platform_accounts.is_guest_account`). A person has a guest account
 * when any live account of theirs is one (`person_directory.has_guest_account`).
 * After a sync writes the fact, the person is filed by their live accounts:
 * any non-guest account makes them staff; guest accounts only make them a
 * contact. Everything that means "staff" reads core's `person_type`.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `guests-${tag}.example`;

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  googleSignInActive: () => false,
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        if (!id) return null;
        return { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } };
      },
    },
  },
}));

const { db } = await import('../../database/connection.js');
const { linkDirectoryAccount, disconnectPlatform, MICROSOFT_DISCONNECTED } = await import('../../lib/directory-link.js');
const { isMicrosoftGuest } = await import('../../lib/microsoft-classification.js');
const { isGoogleGuest } = await import('../../lib/google-classification.js');

type Row = Record<string, any>;

run('person type and guest accounts (real database)', () => {
  let app: Express;
  let owner = '';
  const BASE = '/api/v1/organization';

  /** One directory sync of one account, the way the Microsoft and Google syncs call it. */
  async function syncMicrosoft(id: string, email: string, user: Record<string, unknown>) {
    return linkDirectoryAccount({
      organizationId: org, source: 'microsoft_365', externalId: id, email, platformEmail: email,
      createFields: { first_name: email.split('@')[0], last_name: 'Test' },
      isGuestAccount: isMicrosoftGuest(user as any),
    });
  }
  async function syncGoogle(id: string, email: string, user: Record<string, unknown>) {
    return linkDirectoryAccount({
      organizationId: org, source: 'google_workspace', externalId: id, email,
      createFields: { first_name: email.split('@')[0], last_name: 'Test' },
      platformState: 'active',
      isGuestAccount: isGoogleGuest(user as any),
    });
  }
  const MS_GUEST = { userType: 'Guest' }; // vocabulary-allow: Microsoft Graph's own field
  const MS_MEMBER = { userType: 'Member' }; // vocabulary-allow: Microsoft Graph's own field
  const G_GUEST = { isGuestUser: true };
  const G_MEMBER = { isGuestUser: false };

  async function directory(id: string): Promise<Row> {
    const r = await db.query(
      `SELECT person_type, has_guest_account, google_workspace_is_guest_account, microsoft_365_is_guest_account
         FROM person_directory WHERE id = $1`,
      [id],
    );
    return r.rows[0];
  }
  async function call(path: string) {
    return request(app).get(`${BASE}${path}`).set({ Cookie: `session=${owner}` });
  }
  const ids = (body: any): string[] => (body.data as Row[]).map((r) => String(r.id));

  const people = { msGuest: '', gGuest: '', mixed: '', flips: '', removed: '' };

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner, createAccount } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Guest test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    owner = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Owner', 'Test', $3)`,
      [owner, org, `owner@${domain}`],
    );
    await createAccount({ personId: owner, organizationId: org, email: `owner@${domain}`, status: 'active' });
    await bootstrapOwner(owner, org);

    people.msGuest = (await syncMicrosoft(`m-guest-${tag}`, `ms.guest@partner-${tag}.example`, MS_GUEST)).personId!;
    people.gGuest = (await syncGoogle(`g-guest-${tag}`, `g.guest@partner-${tag}.example`, G_GUEST)).personId!;
    // Staff through a member Google account; the same person is a guest in Microsoft 365.
    people.mixed = (await syncGoogle(`g-mixed-${tag}`, `mixed@${domain}`, G_MEMBER)).personId!;
    await syncMicrosoft(`m-mixed-${tag}`, `mixed@${domain}`, MS_GUEST);
    people.flips = (await syncMicrosoft(`m-flips-${tag}`, `flips@partner-${tag}.example`, MS_GUEST)).personId!;
    people.removed = (await syncMicrosoft(`m-removed-${tag}`, `removed@${domain}`, MS_GUEST)).personId!;
    // A guest-only person with a Helios account (an outside administrator).
    await createAccount({ personId: people.msGuest, organizationId: org, email: `ms.guest@partner-${tag}.example`, status: 'active' });

    const { default: router } = (await import('../../routes/organization.routes.js')) as { default: Router };
    app = express();
    app.use(express.json());
    app.use(BASE, router);
  });

  afterAll(async () => {
    await db.close();
  });

  it('a Microsoft 365 guest becomes a contact with a guest account', async () => {
    expect(await directory(people.msGuest)).toEqual({
      person_type: 'contact', has_guest_account: true,
      google_workspace_is_guest_account: null, microsoft_365_is_guest_account: true,
    });
  });

  it('a Google Workspace guest becomes a contact with a guest account', async () => {
    expect(await directory(people.gGuest)).toEqual({
      person_type: 'contact', has_guest_account: true,
      google_workspace_is_guest_account: true, microsoft_365_is_guest_account: null,
    });
  });

  it('a Google member who is a Microsoft 365 guest stays staff, and the guest account shows', async () => {
    expect(await directory(people.mixed)).toEqual({
      person_type: 'staff', has_guest_account: true,
      google_workspace_is_guest_account: false, microsoft_365_is_guest_account: true,
    });
  });

  it('the fact clears on the next sync, and the person is filed again', async () => {
    await syncMicrosoft(`m-flips-${tag}`, `flips@partner-${tag}.example`, MS_MEMBER);
    expect(await directory(people.flips)).toMatchObject({
      person_type: 'staff', has_guest_account: false, microsoft_365_is_guest_account: false,
    });
    await syncMicrosoft(`m-flips-${tag}`, `flips@partner-${tag}.example`, MS_GUEST);
    expect(await directory(people.flips)).toMatchObject({ person_type: 'contact', has_guest_account: true });
  });

  it('an account written without the fact leaves it as it was', async () => {
    await linkDirectoryAccount({ organizationId: org, source: 'microsoft_365', externalId: `m-guest-${tag}`, email: `ms.guest@partner-${tag}.example` });
    expect(await directory(people.msGuest)).toMatchObject({ person_type: 'contact', microsoft_365_is_guest_account: true });
  });

  it('removing the account removes the fact with it', async () => {
    await db.query(`DELETE FROM platform_accounts WHERE person_id = $1 AND source = 'microsoft_365'`, [people.removed]);
    expect(await directory(people.removed)).toMatchObject({ has_guest_account: false, microsoft_365_is_guest_account: null });
  });

  it('disconnecting Microsoft 365 takes the Microsoft guest fact away from people who stay', async () => {
    // The mixed person stays (they have a Google account); their Microsoft account goes.
    await disconnectPlatform(org, 'microsoft_365', owner, MICROSOFT_DISCONNECTED);
    expect(await directory(people.mixed)).toEqual({
      person_type: 'staff', has_guest_account: false,
      google_workspace_is_guest_account: false, microsoft_365_is_guest_account: null,
    });
    // Put Microsoft back for the tests below.
    await syncMicrosoft(`m-mixed-${tag}`, `mixed@${domain}`, MS_GUEST);
    await syncMicrosoft(`m-guest-${tag}`, `ms.guest@partner-${tag}.example`, MS_GUEST);
    expect(await directory(people.msGuest)).toMatchObject({ person_type: 'contact', has_guest_account: true });
  });

  it('a person whose only accounts are guest accounts does not pass as an employee at sign-in', async () => {
    const { requestAccess } = await import('../../lib/session-gate.js');
    const account = await db.query(`SELECT id FROM accounts WHERE person_id = $1`, [people.msGuest]);
    const access = await requestAccess(account.rows[0].id, Date.now() + 10 * 60_000);
    expect(access.isEmployee).toBe(false);
    const ownerAccount = await db.query(`SELECT id FROM accounts WHERE person_id = $1`, [owner]);
    expect((await requestAccess(ownerAccount.rows[0].id, Date.now() + 10 * 60_000)).isEmployee).toBe(true);
  });

  it('each staff filter leaves a guest-only person out', async () => {
    const { peopleService } = await import('../../services/people.service.js');
    const guestIds = [people.msGuest, people.gGuest];
    const listed = (await peopleService.listPeople({ organizationId: org, limit: 100, offset: 0 })).people.map((p) => p.id);
    expect(listed).toEqual(expect.arrayContaining([owner, people.mixed]));
    for (const g of guestIds) expect(listed).not.toContain(g);

    const searched = (await peopleService.searchPeople(org, 'guest', { limit: 100 })).map((p) => p.id);
    for (const g of guestIds) expect(searched).not.toContain(g);

    const count = await call('/users/count?person_type=staff');
    expect(count.status).toBe(200);
    const staff = await call('/users?person_type=staff&limit=200');
    expect(ids(staff.body)).toEqual(expect.arrayContaining([owner, people.mixed]));
    for (const g of guestIds) expect(ids(staff.body)).not.toContain(g);
    expect(count.body.data.count).toBe(ids(staff.body).length);

    const org_chart = await db.query(`SELECT id FROM org_chart_members WHERE organization_id = $1`, [org]);
    for (const g of guestIds) expect(org_chart.rows.map((r: Row) => r.id)).not.toContain(g);
  });

  it('the Guests and Contacts lists split the contacts on has_guest_account', async () => {
    const guests = await call('/users?person_type=contact&has_guest_account=true&limit=200');
    expect(guests.status).toBe(200);
    expect(ids(guests.body)).toEqual(expect.arrayContaining([people.msGuest, people.gGuest]));
    expect(ids(guests.body)).not.toContain(people.mixed);
    const contacts = await call('/users?person_type=contact&has_guest_account=false&limit=200');
    for (const g of [people.msGuest, people.gGuest]) expect(ids(contacts.body)).not.toContain(g);
    const refused = await call('/users?person_type=guest');
    expect(refused.status).toBe(400);
  });

  it('the retired parameter names are refused, not ignored', async () => {
    for (const path of [
      '/users?userType=contact', // vocabulary-allow: the retired parameter name
      '/users?guestOnly=true',
      '/users/count?userType=guest', // vocabulary-allow: the retired parameter name
    ]) {
      const res = await call(path);
      expect([path, res.status]).toEqual([path, 400]);
    }
  });

  it('a shared-mailbox account does not file a contact as staff', async () => {
    const tag = randomUUID().slice(0, 8);
    const linked = await linkDirectoryAccount({
      organizationId: org, source: 'google_workspace', externalId: `g-shared-${tag}`,
      email: `shared-${tag}@obilabs.test`, accountPurpose: 'shared_mailbox',
      createFields: { first_name: 'Shared', last_name: 'Mailbox', person_type: 'contact' },
      platformState: 'active',
    });
    // The next sync reports the account as an ordinary member and gives no purpose.
    await linkDirectoryAccount({
      organizationId: org, source: 'google_workspace', externalId: `g-shared-${tag}`,
      email: `shared-${tag}@obilabs.test`, platformState: 'active', isGuestAccount: false,
    });
    expect((await directory(linked.personId)).person_type).toBe('contact');
  });

  it('a group rule on person_type or on has_guest_account matches; an unknown field is an error', async () => {
    const match = async (field: string, value: string): Promise<string[]> => {
      const r = await db.query('SELECT helios_group_rule_matches($1, $2, $3, $4, $5, $6) AS ids',
        [org, field, 'equals', value, false, false]);
      return (r.rows[0].ids ?? []).map(String);
    };
    const contacts = await match('person_type', 'contact');
    expect(contacts).toEqual(expect.arrayContaining([people.msGuest, people.gGuest]));
    expect(contacts).not.toContain(people.mixed);
    const withGuest = await match('has_guest_account', 'true');
    expect(withGuest).toEqual(expect.arrayContaining([people.msGuest, people.gGuest, people.mixed]));
    expect(withGuest).not.toContain(owner);
    await expect(match('user_type', 'guest')).rejects.toThrow(); // vocabulary-allow: the retired field must be refused
  });

  it('a saved automation rule on the retired fact is an error; the new facts evaluate', async () => {
    const { rulesEngineService, UnknownRuleFactError } = await import('../../services/rules-engine.service.js');
    const saved = async (conditions: object): Promise<string> => (await db.query(
      `INSERT INTO automation_rules (organization_id, name, rule_type, conditions)
       VALUES ($1, $2, 'dynamic_group', $3::jsonb) RETURNING id`,
      [org, `rule ${randomUUID()}`, JSON.stringify(conditions)],
    )).rows[0].id;
    const facts = await rulesEngineService.buildUserFacts(org, people.msGuest);
    expect(facts).toMatchObject({ personType: 'contact', hasGuestAccount: true });

    const old = await saved({ all: [{ fact: 'userType', operator: 'equal', value: 'guest' }] }); // vocabulary-allow: the retired fact must be refused
    await expect(rulesEngineService.evaluateRule(org, old, facts)).rejects.toBeInstanceOf(UnknownRuleFactError);

    const current = await saved({ all: [
      { fact: 'personType', operator: 'equal', value: 'contact' },
      { fact: 'hasGuestAccount', operator: 'equal', value: true },
    ] });
    expect((await rulesEngineService.evaluateRule(org, current, facts)).matched).toBe(true);
    const staffFacts = await rulesEngineService.buildUserFacts(org, owner);
    expect((await rulesEngineService.evaluateRule(org, current, staffFacts)).matched).toBe(false);
  });
});

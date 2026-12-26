/**
 * The person someone reports to is `reports_to_id` in every write body, reply
 * and filter (the shared vocabulary), with `reports_to_name` beside it where a
 * reply shows the name. Before, it had a different name depending on the route
 * (listed in OLD_NAMES), and so did the user_requests column. The old names
 * are refused with 400: an ignored manager would leave a person without one
 * (PUT .../manager would even clear it), and an ignored filter would list
 * every request.
 *
 * Against a real database (CI "Seed Schema Contract" job); skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database. Each field is followed from
 * the request to the stored row and back out of a reply. A scheduled
 * onboarding is followed from the stored settings to the person it creates.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `reportsto-${tag}.example`;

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
// No mail leaves the test.
jest.unstable_mockModule('../../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'queued', queueId: 'q-1', reason: 'not_configured' })) },
}));

const { db } = await import('../../database/connection.js');

const OLD_NAMES = ['reportingManagerId', 'managerId', 'manager_id', 'reporting_manager_id', 'manager_name']; // vocabulary-allow: the old names

type Row = Record<string, unknown>;

run('The person someone reports to is reports_to_id (real database)', () => {
  const ids = { owner: '', ana: '', ben: '', cal: '' };
  let app: Express;
  const as = (who: string) => ({ Cookie: `session=${who}` });

  async function person(name: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, `${name}@${domain}`],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: `${name}@${domain}`, status: 'active' });
    return id;
  }

  async function reportsTo(id: string): Promise<unknown> {
    return (await db.query('SELECT reports_to_id FROM person_directory WHERE id = $1', [id])).rows[0]?.reports_to_id ?? null;
  }

  async function reportsToByEmail(email: string): Promise<unknown> {
    const r = await db.query('SELECT reports_to_id FROM person_directory WHERE organization_id = $1 AND lower(email) = lower($2)', [org, email]);
    expect(r.rows).toHaveLength(1);
    return r.rows[0].reports_to_id;
  }

  function hasNoOldName(value: unknown): void {
    const text = JSON.stringify(value);
    for (const old of OLD_NAMES) expect(text).not.toContain(`"${old}"`);
  }

  function refusedOldName(res: request.Response, name: string): void {
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'invalid_request', message: `${name} is no longer accepted; use reports_to_id.` });
  }

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Reports-to test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.ana = await person('ana');
    ids.ben = await person('ben');
    ids.cal = await person('cal');

    const load = async (file: string) => ((await import(`../../routes/${file}.routes.js`)) as { default: Router }).default;
    app = express();
    app.use(express.json());
    app.use('/api/v1/organization', await load('org-chart'));
    app.use('/api/v1/organization', await load('organization'));
    app.use('/api/v1/people', await load('people'));
    app.use('/api/v1/lifecycle', await load('lifecycle'));
  });

  afterAll(async () => {
    await db.close();
  });

  describe('a person: POST and PUT /organization/users', () => {
    it('create stores reports_to_id; an old name is refused and nobody is made', async () => {
      const made = await request(app).post('/api/v1/organization/users').set(as(ids.owner)).send({
        email: `dee@${domain}`, first_name: 'Dee', last_name: 'Test', password_setup_method: 'admin_set', password: `Pw-${tag}-secret!`,
        reports_to_id: ids.ben,
      });
      expect(made.status).toBe(201);
      expect(await reportsTo(String(made.body.data.id))).toBe(ids.ben);

      const old = await request(app).post('/api/v1/organization/users').set(as(ids.owner)).send({
        email: `eve@${domain}`, first_name: 'Eve', last_name: 'Test', password_setup_method: 'admin_set', password: `Pw-${tag}-secret!`,
        reportingManagerId: ids.ben, // vocabulary-allow: the old name, refused
      });
      refusedOldName(old, 'reportingManagerId'); // vocabulary-allow: the old name, refused
      const eve = await db.query('SELECT 1 FROM person_directory WHERE organization_id = $1 AND email = $2', [org, `eve@${domain}`]);
      expect(eve.rows).toHaveLength(0);
    });

    it('update stores reports_to_id; an old name is refused and the manager is kept', async () => {
      const set = await request(app).put(`/api/v1/organization/users/${ids.ana}`).set(as(ids.owner)).send({ reports_to_id: ids.ben });
      expect(set.status).toBe(200);
      expect(await reportsTo(ids.ana)).toBe(ids.ben);

      for (const name of ['managerId', 'reportingManagerId']) { // vocabulary-allow: the old names, refused
        const old = await request(app).put(`/api/v1/organization/users/${ids.ana}`).set(as(ids.owner)).send({ [name]: ids.cal });
        refusedOldName(old, name);
      }
      expect(await reportsTo(ids.ana)).toBe(ids.ben);
    });
  });

  describe('a person: GET /people/{id}', () => {
    it('answers reports_to_id with the manager it shows', async () => {
      await db.query('UPDATE people SET reports_to_id = $1 WHERE id = $2', [ids.ben, ids.cal]);
      const res = await request(app).get(`/api/v1/people/${ids.cal}`).set(as(ids.owner));
      expect(res.status).toBe(200);
      expect(res.body.data.reports_to_id).toBe(ids.ben);
      expect(res.body.data.manager).toMatchObject({ id: ids.ben });
      hasNoOldName(res.body);
    });
  });

  describe('the org chart', () => {
    it('PUT .../manager takes and answers reports_to_id; the old name is refused, not read as "no manager"', async () => {
      const set = await request(app).put(`/api/v1/organization/users/${ids.cal}/manager`).set(as(ids.owner)).send({ reports_to_id: ids.ana });
      expect(set.status).toBe(200);
      expect(set.body.data).toMatchObject({ id: ids.cal, reports_to_id: ids.ana });
      hasNoOldName(set.body);
      expect(await reportsTo(ids.cal)).toBe(ids.ana);

      const old = await request(app).put(`/api/v1/organization/users/${ids.cal}/manager`).set(as(ids.owner)).send({ managerId: ids.ben }); // vocabulary-allow: the old name, refused
      refusedOldName(old, 'managerId'); // vocabulary-allow: the old name, refused
      expect(await reportsTo(ids.cal)).toBe(ids.ana);
    });

    it('GET /org-chart names each node\'s manager reports_to_id', async () => {
      const res = await request(app).get('/api/v1/organization/org-chart').set(as(ids.owner));
      expect(res.status).toBe(200);
      hasNoOldName(res.body);
      const nodes: Row[] = [];
      const walk = (n: Row) => { nodes.push(n); for (const c of (n.direct_reports as Row[]) ?? []) walk(c); };
      walk(res.body.data.root);
      for (const o of res.body.data.orphans as Row[]) walk(o);
      const cal = nodes.find((n) => n.person_id === ids.cal);
      expect(cal).toMatchObject({ reports_to_id: ids.ana });
    });
  });

  describe('lifecycle requests (user_requests.reports_to_id)', () => {
    const R = '/api/v1/lifecycle/requests';
    let forBen = '';

    it('create takes reports_to_id and answers reports_to_id; an old name is refused', async () => {
      const made = await request(app).post(R).set(as(ids.owner)).send({
        request_type: 'onboard', email: `fay@${domain}`, first_name: 'Fay', last_name: 'Test', reports_to_id: ids.ben,
      });
      expect(made.status).toBe(201);
      expect(made.body.data.reports_to_id).toBe(ids.ben);
      hasNoOldName(made.body);
      forBen = String(made.body.data.id);
      const stored = await db.query('SELECT reports_to_id FROM user_requests WHERE id = $1', [forBen]);
      expect(stored.rows[0].reports_to_id).toBe(ids.ben);

      const other = await request(app).post(R).set(as(ids.owner)).send({
        request_type: 'onboard', email: `gus@${domain}`, first_name: 'Gus', last_name: 'Test', reports_to_id: ids.ana,
      });
      expect(other.status).toBe(201);

      const old = await request(app).post(R).set(as(ids.owner)).send({
        request_type: 'onboard', email: `hal@${domain}`, first_name: 'Hal', last_name: 'Test', manager_id: ids.ben, // vocabulary-allow: the old name, refused
      });
      refusedOldName(old, 'manager_id'); // vocabulary-allow: the old name, refused
    });

    it('one request answers reports_to_id and reports_to_name', async () => {
      const res = await request(app).get(`${R}/${forBen}`).set(as(ids.owner));
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ reports_to_id: ids.ben, reports_to_name: 'ben Test' });
      hasNoOldName(res.body);
    });

    it('the list filters on reports_to_id; the old filter name is refused, not ignored', async () => {
      const res = await request(app).get(`${R}?reports_to_id=${ids.ben}`).set(as(ids.owner));
      expect(res.status).toBe(200);
      expect((res.body.data as Row[]).map((r) => r.email)).toEqual([`fay@${domain}`]);
      expect(res.body.data[0].reports_to_name).toBe('ben Test');

      const old = await request(app).get(`${R}?manager_id=${ids.ben}`).set(as(ids.owner)); // vocabulary-allow: the old name, refused
      refusedOldName(old, 'manager_id'); // vocabulary-allow: the old name, refused
    });

    it('an update sets reports_to_id; the old name is not an updatable field', async () => {
      const res = await request(app).patch(`${R}/${forBen}`).set(as(ids.owner)).send({ reports_to_id: ids.ana });
      expect(res.status).toBe(200);
      expect(res.body.data.reports_to_id).toBe(ids.ana);

      const old = await request(app).patch(`${R}/${forBen}`).set(as(ids.owner)).send({ manager_id: ids.ben }); // vocabulary-allow: the old name, refused
      expect(old.status).toBe(400);
      expect(old.body.error.code).toBe('invalid_field');
      const stored = await db.query('SELECT reports_to_id FROM user_requests WHERE id = $1', [forBen]);
      expect(stored.rows[0].reports_to_id).toBe(ids.ana);
    });
  });

  describe('onboarding: POST /lifecycle/onboard and the scheduled onboarding', () => {
    const ON = '/api/v1/lifecycle/onboard';
    let templateId = '';

    beforeAll(async () => {
      const { userOnboardingService } = await import('../../services/user-onboarding.service.js');
      const template = await userOnboardingService.createTemplate(org, { name: `Reports to ben ${tag}`, default_manager_id: ids.ben, send_welcome_email: false });
      templateId = template.id;
    });

    async function runScheduled(actionId: string): Promise<{ success: boolean; error?: string }> {
      const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
      const action = await scheduledActionService.getAction(actionId, org);
      expect(action).not.toBeNull();
      // The worker's step for one due action (processPendingActions would take
      // every organization's due actions).
      return (scheduledActionService as unknown as { executeAction: (a: unknown) => Promise<{ success: boolean; error?: string }> })
        .executeAction(action);
    }

    /** Google Workspace is not set up here: that step is reported, the person is still made. */
    function expectOnlyGoogleMissing(ran: { success: boolean; error?: string }): void {
      expect(ran.error).toBe('Failed to create Google account: Google Workspace not configured');
    }

    it("a scheduled onboarding stores the template's manager as reports_to_id and the new person reports to them", async () => {
      const email = `ida@${domain}`;
      const res = await request(app).post(ON).set(as(ids.owner)).send({
        template_id: templateId, email, first_name: 'Ida', last_name: 'Test', scheduled_for: '2099-01-01T09:00:00Z',
      });
      expect(res.status).toBe(201);
      const stored = await db.query('SELECT action_config FROM scheduled_user_actions WHERE id = $1', [res.body.data.id]);
      expect(stored.rows[0].action_config.reports_to_id).toBe(ids.ben);
      hasNoOldName(stored.rows[0].action_config);

      const ran = await runScheduled(String(res.body.data.id));
      expectOnlyGoogleMissing(ran);
      expect(await reportsToByEmail(email)).toBe(ids.ben);
    });

    it("the admin's choice (config_overrides.reports_to_id) wins over the template's", async () => {
      const email = `jon@${domain}`;
      const res = await request(app).post(ON).set(as(ids.owner)).send({
        template_id: templateId, email, first_name: 'Jon', last_name: 'Test', scheduled_for: '2099-01-01T09:00:00Z',
        reports_to_id: ids.ana, config_overrides: { reports_to_id: ids.ana },
      });
      expect(res.status).toBe(201);
      const ran = await runScheduled(String(res.body.data.id));
      expectOnlyGoogleMissing(ran);
      expect(await reportsToByEmail(email)).toBe(ids.ana);
    });

    it('a scheduled onboarding takes reports_to_id from the body alone, over the template and with no template', async () => {
      for (const [local, withTemplate] of [['mia', true], ['noa', false]] as const) {
        const email = `${local}@${domain}`;
        const res = await request(app).post(ON).set(as(ids.owner)).send({
          ...(withTemplate ? { template_id: templateId } : {}), email, first_name: local, last_name: 'Test',
          scheduled_for: '2099-01-01T09:00:00Z', reports_to_id: ids.ana,
        });
        expect(res.status).toBe(201);
        const stored = await db.query('SELECT action_config FROM scheduled_user_actions WHERE id = $1', [res.body.data.id]);
        expect(stored.rows[0].action_config.reports_to_id).toBe(ids.ana);
        const ran = await runScheduled(String(res.body.data.id));
        expectOnlyGoogleMissing(ran);
        expect(await reportsToByEmail(email)).toBe(ids.ana);
      }
    });

    it('an onboarding run now takes reports_to_id', async () => {
      const email = `kim@${domain}`;
      const res = await request(app).post(ON).set(as(ids.owner)).send({
        template_id: templateId, email, first_name: 'Kim', last_name: 'Test', reports_to_id: ids.ana,
      });
      expect(res.status).toBeLessThan(300);
      expect(await reportsToByEmail(email)).toBe(ids.ana);
    });

    it('an old name in the body or in config_overrides is refused', async () => {
      const body = { template_id: templateId, email: `lea@${domain}`, first_name: 'Lea', last_name: 'Test', scheduled_for: '2099-01-01T09:00:00Z' };
      refusedOldName(await request(app).post(ON).set(as(ids.owner)).send({ ...body, managerId: ids.ana }), 'managerId'); // vocabulary-allow: the old name, refused
      refusedOldName(await request(app).post(ON).set(as(ids.owner)).send({ ...body, config_overrides: { managerId: ids.ana } }), 'managerId'); // vocabulary-allow: the old name, refused
      const none = await db.query('SELECT 1 FROM scheduled_user_actions WHERE organization_id = $1 AND target_email = $2', [org, `lea@${domain}`]);
      expect(none.rows).toHaveLength(0);
    });
  });
});

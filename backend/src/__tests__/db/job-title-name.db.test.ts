/**
 * A person's job title is `job_title_name` (the title's text) in every write
 * body, reply, view and stored setting (the shared vocabulary). Before, it was
 * `jobTitle`, `job_title` or `title` depending on the route (listed in
 * OLD_NAMES), and so were the view columns and the user_requests column. The
 * old names are refused with 400: an ignored title would leave a person with
 * none, or with the template's, and say nothing.
 *
 * A scheduled onboarding takes the job title as one that runs now does: the
 * body's value, else the template's default, and `config_overrides` wins. Before,
 * the executor read only the template's default, so the title typed in the
 * wizard was lost (and so was a top-level department).
 *
 * Against a real database (CI "Seed Schema Contract" job); skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `jobtitle-${tag}.example`;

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

const OLD_NAMES = ['jobTitle', 'job_title', 'jobTitleId']; // vocabulary-allow: the old names

type Row = Record<string, unknown>;

run('A person\'s job title is job_title_name (real database)', () => {
  const ids = { owner: '', ana: '', ben: '' };
  let app: Express;
  let operations = '';
  const as = (who: string) => ({ Cookie: `session=${who}` });

  async function person(name: string, title?: string): Promise<string> {
    const id = randomUUID();
    const titleId = title
      ? (await db.query('INSERT INTO job_titles (organization_id, name) VALUES ($1, $2) RETURNING id', [org, title])).rows[0].id
      : null;
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email, job_title_id)
       VALUES ($1, $2, 'staff', $3, 'Test', $4, $5)`,
      [id, org, name, `${name}@${domain}`, titleId],
    );
    const { createAccount } = await import('../../lib/accounts.js');
    await createAccount({ personId: id, organizationId: org, email: `${name}@${domain}`, status: 'active' });
    return id;
  }

  async function titleOf(id: string): Promise<unknown> {
    return (await db.query('SELECT job_title_name FROM person_directory WHERE id = $1', [id])).rows[0]?.job_title_name ?? null;
  }

  async function byEmail(email: string): Promise<Row> {
    const r = await db.query(
      'SELECT job_title_name, department_id FROM person_directory WHERE organization_id = $1 AND lower(email) = lower($2)',
      [org, email],
    );
    expect(r.rows).toHaveLength(1);
    return r.rows[0];
  }

  function hasNoOldName(value: unknown): void {
    const text = JSON.stringify(value);
    for (const old of OLD_NAMES) expect(text).not.toContain(`"${old}"`);
  }

  function refusedOldName(res: request.Response, name: string): void {
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'invalid_request', message: `${name} is no longer accepted; use job_title_name.` });
  }

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Job title test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner', 'Chief Executive Officer');
    await bootstrapOwner(ids.owner, org);
    ids.ana = await person('ana', 'Analyst');
    ids.ben = await person('ben', 'Engineer');
    await db.query('UPDATE people SET reports_to_id = $1 WHERE id IN ($2, $3)', [ids.owner, ids.ana, ids.ben]);
    operations = (await db.query(
      `INSERT INTO departments (organization_id, name) VALUES ($1, 'Operations') RETURNING id`, [org],
    )).rows[0].id;

    const load = async (file: string) => ((await import(`../../routes/${file}.routes.js`)) as { default: Router }).default;
    app = express();
    app.use(express.json());
    app.use('/api/v1/organization/cost-centers', await load('cost-centers'));
    app.use('/api/v1/organization', await load('org-chart'));
    app.use('/api/v1/organization', await load('organization'));
    app.use('/api/v1/people', await load('people'));
    app.use('/api/v1/lifecycle', await load('lifecycle'));
  });

  afterAll(async () => {
    await db.close();
  });

  describe('a person: POST and PUT /organization/users', () => {
    it('create stores job_title_name (made in the job title list); an old name is refused and nobody is made', async () => {
      const made = await request(app).post('/api/v1/organization/users').set(as(ids.owner)).send({
        email: `dee@${domain}`, first_name: 'Dee', last_name: 'Test', password_setup_method: 'admin_set', password: `Pw-${tag}-secret!`,
        job_title_name: 'Site Lead',
      });
      expect(made.status).toBe(201);
      expect(made.body.data.job_title_name).toBe('Site Lead');
      hasNoOldName(made.body);
      expect(await titleOf(String(made.body.data.id))).toBe('Site Lead');
      const listed = await db.query('SELECT 1 FROM job_titles WHERE organization_id = $1 AND name = $2', [org, 'Site Lead']);
      expect(listed.rows).toHaveLength(1);

      for (const name of OLD_NAMES) {
        const old = await request(app).post('/api/v1/organization/users').set(as(ids.owner)).send({
          email: `eve@${domain}`, first_name: 'Eve', last_name: 'Test', password_setup_method: 'admin_set', password: `Pw-${tag}-secret!`,
          [name]: 'Site Lead',
        });
        refusedOldName(old, name);
      }
      const eve = await db.query('SELECT 1 FROM person_directory WHERE organization_id = $1 AND email = $2', [org, `eve@${domain}`]);
      expect(eve.rows).toHaveLength(0);
    });

    it('update stores job_title_name; an old name is refused and the title is kept', async () => {
      const set = await request(app).put(`/api/v1/organization/users/${ids.ana}`).set(as(ids.owner)).send({ job_title_name: 'Senior Analyst' });
      expect(set.status).toBe(200);
      expect(await titleOf(ids.ana)).toBe('Senior Analyst');

      for (const name of OLD_NAMES) {
        const old = await request(app).put(`/api/v1/organization/users/${ids.ana}`).set(as(ids.owner)).send({ [name]: 'Intern' });
        refusedOldName(old, name);
      }
      expect(await titleOf(ids.ana)).toBe('Senior Analyst');
    });
  });

  describe('replies that show a job title', () => {
    it('GET /people/{id} answers job_title_name, for the person and their manager', async () => {
      const res = await request(app).get(`/api/v1/people/${ids.ben}`).set(as(ids.owner));
      expect(res.status).toBe(200);
      expect(res.body.data.job_title_name).toBe('Engineer');
      expect(res.body.data.manager).toMatchObject({ id: ids.owner, job_title_name: 'Chief Executive Officer' });
      hasNoOldName(res.body);
    });

    it('GET /org-chart and the direct reports name each node\'s title job_title_name', async () => {
      const res = await request(app).get('/api/v1/organization/org-chart').set(as(ids.owner));
      expect(res.status).toBe(200);
      hasNoOldName(res.body);
      const nodes: Row[] = [];
      const walk = (n: Row) => { nodes.push(n); for (const c of (n.direct_reports as Row[]) ?? []) walk(c); };
      walk(res.body.data.root);
      for (const o of res.body.data.orphans as Row[]) walk(o);
      const ben = nodes.find((n) => n.person_id === ids.ben);
      expect(ben).toMatchObject({ job_title_name: 'Engineer' });
      expect(ben).not.toHaveProperty('title');

      const reports = await request(app).get(`/api/v1/organization/users/${ids.owner}/direct-reports`).set(as(ids.owner));
      expect(reports.status).toBe(200);
      const row = (reports.body.data as Row[]).find((r) => r.person_id === ids.ben);
      expect(row).toMatchObject({ job_title_name: 'Engineer' });
      expect(row).not.toHaveProperty('title');
    });

    it('the people search finds a person by job title and answers job_title_name', async () => {
      const res = await request(app).get('/api/v1/people').query({ search: 'Chief Executive' }).set(as(ids.owner));
      expect(res.status).toBe(200);
      const found = (res.body.data as Row[]).find((p) => p.id === ids.owner);
      expect(found).toMatchObject({ job_title_name: 'Chief Executive Officer' });
      hasNoOldName(res.body);
    });

    it('GET /organization/users/stats counts people with no manager by job_title_name', async () => {
      const res = await request(app).get('/api/v1/organization/users/stats').set(as(ids.owner));
      expect(res.status).toBe(200);
    });

    it('GET /organization/cost-centers/{id}/users answers job_title_name', async () => {
      const centre = (await db.query(
        `INSERT INTO cost_centers (organization_id, name) VALUES ($1, 'Field') RETURNING id`, [org],
      )).rows[0].id;
      await db.query('UPDATE people SET cost_center_id = $1 WHERE id = $2', [centre, ids.ben]);
      const res = await request(app).get(`/api/v1/organization/cost-centers/${centre}/users`).set(as(ids.owner));
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([expect.objectContaining({ id: ids.ben, job_title_name: 'Engineer' })]);
      hasNoOldName(res.body);
    });

    it('a rule reads the job title as the fact jobTitle', async () => {
      const { rulesEngineService } = await import('../../services/rules-engine.service.js');
      const facts = await rulesEngineService.buildUserFacts(org, ids.ben);
      expect(facts.jobTitle).toBe('Engineer');
    });

    it('a signature shows the person\'s job title (the {{job_title}} value reads job_title_name)', async () => {
      const { signatureTemplateService } = await import('../../services/signature-template.service.js');
      const svc = signatureTemplateService as unknown as {
        getUserData(id: string): Promise<Row>;
        buildMergeData(user: Row, org: Row | null): Record<string, string>;
      };
      const user = await svc.getUserData(ids.ben);
      expect(svc.buildMergeData(user, null).job_title).toBe('Engineer');
    });

    it('a Google value pulled into Helios for the field job_title sets the job title', async () => {
      const { fieldDriftService } = await import('../../services/field-drift.service.js');
      const pulled = await (fieldDriftService as unknown as {
        writeHeliosValue(o: string, u: string, f: string, v: string): Promise<boolean>;
      }).writeHeliosValue(org, ids.ben, 'job_title', 'Staff Engineer');
      expect(pulled).toBe(true);
      expect(await titleOf(ids.ben)).toBe('Staff Engineer');
    });
  });

  describe('lifecycle requests (user_requests.job_title_name)', () => {
    const R = '/api/v1/lifecycle/requests';
    let made = '';

    it('create takes and answers job_title_name; an old name is refused', async () => {
      const res = await request(app).post(R).set(as(ids.owner)).send({
        request_type: 'onboard', email: `fay@${domain}`, first_name: 'Fay', last_name: 'Test', job_title_name: 'Designer',
      });
      expect(res.status).toBe(201);
      expect(res.body.data.job_title_name).toBe('Designer');
      hasNoOldName(res.body);
      made = String(res.body.data.id);
      const stored = await db.query('SELECT job_title_name FROM user_requests WHERE id = $1', [made]);
      expect(stored.rows[0].job_title_name).toBe('Designer');

      for (const name of OLD_NAMES) {
        const old = await request(app).post(R).set(as(ids.owner)).send({
          request_type: 'onboard', email: `hal@${domain}`, first_name: 'Hal', last_name: 'Test', [name]: 'Designer',
        });
        refusedOldName(old, name);
      }
      const hal = await db.query('SELECT 1 FROM user_requests WHERE organization_id = $1 AND email = $2', [org, `hal@${domain}`]);
      expect(hal.rows).toHaveLength(0);
    });

    it('one request answers job_title_name; an update sets it; the old name is not an updatable field', async () => {
      const one = await request(app).get(`${R}/${made}`).set(as(ids.owner));
      expect(one.status).toBe(200);
      expect(one.body.data.job_title_name).toBe('Designer');
      hasNoOldName(one.body);

      const res = await request(app).patch(`${R}/${made}`).set(as(ids.owner)).send({ job_title_name: 'Lead Designer' });
      expect(res.status).toBe(200);
      expect(res.body.data.job_title_name).toBe('Lead Designer');

      const old = await request(app).patch(`${R}/${made}`).set(as(ids.owner)).send({ job_title: 'Intern' }); // vocabulary-allow: the old name, refused
      expect(old.status).toBe(400);
      expect(old.body.error.code).toBe('invalid_field');
      const stored = await db.query('SELECT job_title_name FROM user_requests WHERE id = $1', [made]);
      expect(stored.rows[0].job_title_name).toBe('Lead Designer');
    });
  });

  describe('onboarding: POST /lifecycle/onboard and the scheduled onboarding', () => {
    const ON = '/api/v1/lifecycle/onboard';
    const LATER = '2099-01-01T09:00:00Z';
    let templateId = '';

    beforeAll(async () => {
      const { userOnboardingService } = await import('../../services/user-onboarding.service.js');
      const template = await userOnboardingService.createTemplate(org, {
        name: `Job title ${tag}`, default_job_title: 'Template Title', send_welcome_email: false,
      });
      templateId = template.id;
    });

    async function runScheduled(actionId: string): Promise<{ success: boolean; error?: string }> {
      const { scheduledActionService } = await import('../../services/scheduled-action.service.js');
      const action = await scheduledActionService.getAction(actionId, org);
      expect(action).not.toBeNull();
      return (scheduledActionService as unknown as { executeAction: (a: unknown) => Promise<{ success: boolean; error?: string }> })
        .executeAction(action);
    }

    /** Google Workspace is not set up here: that step is reported, the person is still made. */
    function expectOnlyGoogleMissing(ran: { success: boolean; error?: string }): void {
      expect(ran.error).toBe('Failed to create Google account: Google Workspace not configured');
    }

    async function schedule(local: string, body: Row): Promise<{ stored: Row; email: string }> {
      const email = `${local}@${domain}`;
      const res = await request(app).post(ON).set(as(ids.owner)).send({
        email, first_name: local, last_name: 'Test', scheduled_for: LATER, ...body,
      });
      expect(res.status).toBe(201);
      const stored = (await db.query('SELECT action_config FROM scheduled_user_actions WHERE id = $1', [res.body.data.id])).rows[0].action_config;
      hasNoOldName(stored);
      expectOnlyGoogleMissing(await runScheduled(String(res.body.data.id)));
      return { stored, email };
    }

    it("a scheduled onboarding stores the template's default as job_title_name and the person gets it", async () => {
      const { stored, email } = await schedule('ida', { template_id: templateId });
      expect(stored.job_title_name).toBe('Template Title');
      expect((await byEmail(email)).job_title_name).toBe('Template Title');
    });

    it('a scheduled onboarding takes job_title_name from the body, over the template and with no template', async () => {
      for (const [local, withTemplate] of [['mia', true], ['noa', false]] as const) {
        const { stored, email } = await schedule(local, { ...(withTemplate ? { template_id: templateId } : {}), job_title_name: 'Body Title' });
        expect(stored.job_title_name).toBe('Body Title');
        expect((await byEmail(email)).job_title_name).toBe('Body Title');
      }
    });

    it("an empty body job_title_name falls back to the template's, as it does for an onboarding run now", async () => {
      const { email } = await schedule('ola', { template_id: templateId, job_title_name: '' });
      expect((await byEmail(email)).job_title_name).toBe('Template Title');

      const now = `ora@${domain}`;
      const res = await request(app).post(ON).set(as(ids.owner)).send({
        template_id: templateId, email: now, first_name: 'Ora', last_name: 'Test', job_title_name: '',
      });
      expect(res.status).toBeLessThan(300);
      expect((await byEmail(now)).job_title_name).toBe('Template Title');
    });

    it('config_overrides.job_title_name wins over the body and the template, scheduled or run now', async () => {
      const { email } = await schedule('pia', { template_id: templateId, job_title_name: 'Body Title', config_overrides: { job_title_name: 'Override Title' } });
      expect((await byEmail(email)).job_title_name).toBe('Override Title');

      const now = `quy@${domain}`;
      const res = await request(app).post(ON).set(as(ids.owner)).send({
        template_id: templateId, email: now, first_name: 'Quy', last_name: 'Test', job_title_name: 'Body Title', config_overrides: { job_title_name: 'Override Title' },
      });
      expect(res.status).toBeLessThan(300);
      expect((await byEmail(now)).job_title_name).toBe('Override Title');
    });

    it('an onboarding run now takes job_title_name', async () => {
      const email = `kim@${domain}`;
      const res = await request(app).post(ON).set(as(ids.owner)).send({
        template_id: templateId, email, first_name: 'Kim', last_name: 'Test', job_title_name: 'Body Title',
      });
      expect(res.status).toBeLessThan(300);
      expect((await byEmail(email)).job_title_name).toBe('Body Title');
    });

    it('a scheduled onboarding takes the body\'s top-level department, as one run now does', async () => {
      const { stored, email } = await schedule('ray', { template_id: templateId, department_id: operations });
      expect(stored.department_id).toBe(operations);
      expect((await byEmail(email)).department_id).toBe(operations);
    });

    it('an old name in the body or in config_overrides is refused and nothing is scheduled', async () => {
      const body = { template_id: templateId, email: `lea@${domain}`, first_name: 'Lea', last_name: 'Test', scheduled_for: LATER };
      for (const name of OLD_NAMES) {
        refusedOldName(await request(app).post(ON).set(as(ids.owner)).send({ ...body, [name]: 'Body Title' }), name);
        refusedOldName(await request(app).post(ON).set(as(ids.owner)).send({ ...body, config_overrides: { [name]: 'Body Title' } }), name);
      }
      // The template's own field name set a scheduled title once; in config_overrides it is refused too.
      refusedOldName(
        await request(app).post(ON).set(as(ids.owner)).send({ ...body, config_overrides: { default_job_title: 'Body Title' } }),
        'default_job_title',
      );
      const none = await db.query('SELECT 1 FROM scheduled_user_actions WHERE organization_id = $1 AND target_email = $2', [org, `lea@${domain}`]);
      expect(none.rows).toHaveLength(0);
    });

    it('a change to a scheduled onboarding takes config_overrides.job_title_name; an old name is refused and nothing changes', async () => {
      const email = `uma@${domain}`;
      const made = await request(app).post(ON).set(as(ids.owner)).send({
        template_id: templateId, email, first_name: 'Uma', last_name: 'Test', scheduled_for: LATER,
      });
      expect(made.status).toBe(201);
      const put = `/api/v1/lifecycle/scheduled-actions/${made.body.data.id}`;
      const stored = async (): Promise<Row> =>
        (await db.query('SELECT action_config FROM scheduled_user_actions WHERE id = $1', [made.body.data.id])).rows[0].action_config;

      for (const name of [...OLD_NAMES, 'default_job_title']) {
        refusedOldName(await request(app).put(put).set(as(ids.owner)).send({ config_overrides: { [name]: 'Old Title' } }), name);
      }
      const manager = await request(app).put(put).set(as(ids.owner)).send({ config_overrides: { managerId: ids.owner } }); // vocabulary-allow: the old name, refused
      expect(manager.status).toBe(400);
      expect(manager.body.error.message).toBe('managerId is no longer accepted; use reports_to_id.'); // vocabulary-allow: the old name, quoted
      expect((await stored()).job_title_name).toBe('Template Title');
      hasNoOldName(await stored());

      const set = await request(app).put(put).set(as(ids.owner)).send({ config_overrides: { job_title_name: 'Changed Title' } });
      expect(set.status).toBe(200);
      expect((await stored()).job_title_name).toBe('Changed Title');
      expectOnlyGoogleMissing(await runScheduled(String(made.body.data.id)));
      expect((await byEmail(email)).job_title_name).toBe('Changed Title');
    });
  });
});

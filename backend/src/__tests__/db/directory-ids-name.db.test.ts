/**
 * A person's department, cost center and employment type, a department's
 * parent and an onboarding template's department have one name each in every
 * reply, write body and filter: `department_id`, `cost_center_name`,
 * `employment_type_name` and `parent_id` (the shared vocabulary). They used
 * camelCase names before (listed in OLD_NAMES), and person_directory named the
 * two display columns by the old names too.
 *
 * Against a real database (CI "Seed Schema Contract" job); skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database. Each field is followed from
 * the request to the stored row and back out of a reply, and through one
 * filter: a body read under the wrong name saves nothing and still answers
 * 2xx, and a filter read under the wrong name returns everything.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `dirids-${tag}.example`;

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

const OLD_NAMES = ['departmentId', 'costCenter', 'employeeType', 'parentDepartmentId', 'employee_type', 'cost_center']; // vocabulary-allow: the old names

type Row = Record<string, unknown>;

run('Directory ids use the shared vocabulary names (real database)', () => {
  const ids = { owner: '', ana: '', ben: '' };
  const refs = { engineering: '', sales: '' };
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

  async function directoryRow(id: string): Promise<Row> {
    const r = await db.query(
      `SELECT department_id, cost_center_id, cost_center_name, employment_type_id, employment_type_name
         FROM person_directory WHERE id = $1`,
      [id],
    );
    return r.rows[0];
  }

  function hasNoOldName(value: unknown): void {
    const text = JSON.stringify(value);
    for (const old of OLD_NAMES) expect(text).not.toContain(`"${old}"`);
  }

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Directory ids test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner');
    await bootstrapOwner(ids.owner, org);
    ids.ana = await person('ana');
    ids.ben = await person('ben');
    refs.engineering = (await db.query(`INSERT INTO departments (organization_id, name) VALUES ($1, 'Engineering') RETURNING id`, [org])).rows[0].id;
    refs.sales = (await db.query(`INSERT INTO departments (organization_id, name) VALUES ($1, 'Sales') RETURNING id`, [org])).rows[0].id;

    const load = async (file: string) => ((await import(`../../routes/${file}.routes.js`)) as { default: Router }).default;
    app = express();
    app.use(express.json());
    app.use('/api/v1/organization/departments', await load('departments'));
    app.use('/api/v1/organization', await load('organization'));
    app.use('/api/v1/me', await load('me'));
    app.use('/api/v1/lifecycle', await load('lifecycle'));
  });

  afterAll(async () => {
    await db.close();
  });

  describe('a person: department_id, cost_center_name, employment_type_name', () => {
    it('create stores them; the old names are not read', async () => {
      const made = await request(app).post('/api/v1/organization/users').set(as(ids.owner)).send({
        email: `cara@${domain}`, first_name: 'Cara', last_name: 'Test', password_setup_method: 'admin_set', password: `Pw-${tag}-secret!`,
        department_id: refs.engineering, cost_center_name: 'Research', employment_type_name: 'Contractor',
      });
      expect(made.status).toBe(201);
      const row = await directoryRow(String(made.body.data.id));
      expect(row).toMatchObject({ department_id: refs.engineering, cost_center_name: 'Research', employment_type_name: 'Contractor' });
      expect(row.cost_center_id).toEqual(expect.any(String));
      expect(row.employment_type_id).toEqual(expect.any(String));

      const old = await request(app).post('/api/v1/organization/users').set(as(ids.owner)).send({
        email: `dov@${domain}`, first_name: 'Dov', last_name: 'Test', password_setup_method: 'admin_set', password: `Pw-${tag}-secret!`,
        departmentId: refs.engineering, costCenter: 'Research', employeeType: 'Contractor', // vocabulary-allow: the old names, not read
      });
      expect(old.status).toBe(201);
      // Not read: no department, no cost center, and the default employment type.
      expect(await directoryRow(String(old.body.data.id))).toMatchObject({
        department_id: null, cost_center_name: null, employment_type_name: 'Full Time',
      });
    });

    it('update stores cost_center_name and employment_type_name; the old names are not read', async () => {
      const res = await request(app).put(`/api/v1/organization/users/${ids.ana}`).set(as(ids.owner))
        .send({ cost_center_name: 'Operations', employment_type_name: 'Part Time' });
      expect(res.status).toBe(200);
      expect(await directoryRow(ids.ana)).toMatchObject({ cost_center_name: 'Operations', employment_type_name: 'Part Time' });

      const old = await request(app).put(`/api/v1/organization/users/${ids.ana}`).set(as(ids.owner))
        .send({ costCenter: 'Finance', employeeType: 'Intern' }); // vocabulary-allow: the old names, not read
      expect(old.status).toBe(200);
      expect(await directoryRow(ids.ana)).toMatchObject({ cost_center_name: 'Operations', employment_type_name: 'Part Time' });
    });

    it('GET /me/profile answers employment_type_name', async () => {
      await request(app).put(`/api/v1/organization/users/${ids.owner}`).set(as(ids.owner)).send({ employment_type_name: 'Full Time' });
      const res = await request(app).get('/api/v1/me/profile').set(as(ids.owner));
      expect(res.status).toBe(200);
      expect(res.body.data.profile).toMatchObject({ employment_type_name: 'Full Time' });
      hasNoOldName(res.body);
    });

    it('the group rule fields for employment type and cost center match the person_directory name columns', async () => {
      const byType = await db.query(`SELECT helios_group_rule_matches($1, 'employee_type', 'equals', 'Part Time') AS ids`, [org]); // vocabulary-allow: a saved group rule field name
      expect(byType.rows[0].ids).toEqual([ids.ana]);
      const byCentre = await db.query(`SELECT helios_group_rule_matches($1, 'cost_center', 'equals', 'Operations') AS ids`, [org]); // vocabulary-allow: a saved group rule field name
      expect(byCentre.rows[0].ids).toEqual([ids.ana]);
    });

    it('the export answers the employment type from employment_type_name', async () => {
      const res = await request(app).get('/api/v1/organization/users/export?format=csv').set(as(ids.owner));
      expect(res.status).toBe(200);
      const anaLine = String(res.text).split('\n').find((l) => l.startsWith(`ana@${domain}`));
      expect(anaLine).toContain('Part Time');
    });
  });

  describe('a department: parent_id', () => {
    it('create and update store parent_id and answer it; the old name is not read', async () => {
      const made = await request(app).post('/api/v1/organization/departments').set(as(ids.owner))
        .send({ name: `Platform ${tag}`, parent_id: refs.engineering });
      expect(made.status).toBe(201);
      expect(made.body.data).toMatchObject({ parent_id: refs.engineering });

      const moved = await request(app).put(`/api/v1/organization/departments/${made.body.data.id}`).set(as(ids.owner))
        .send({ parent_id: refs.sales });
      expect(moved.status).toBe(200);
      expect(moved.body.data).toMatchObject({ parent_id: refs.sales });

      const old = await request(app).put(`/api/v1/organization/departments/${made.body.data.id}`).set(as(ids.owner))
        .send({ parentDepartmentId: refs.engineering }); // vocabulary-allow: the old name, not read
      expect(old.status).toBe(200);
      expect(old.body.data).toMatchObject({ parent_id: refs.sales });
    });
  });

  describe('an onboarding template: department_id', () => {
    it('create answers department_id; the list filters on ?department_id=', async () => {
      const L = '/api/v1/lifecycle/onboarding-templates';
      const eng = await request(app).post(L).set(as(ids.owner)).send({ name: `Engineers ${tag}`, department_id: refs.engineering });
      expect(eng.status).toBe(201);
      expect(eng.body.data).toMatchObject({ department_id: refs.engineering });
      hasNoOldName(eng.body);
      const sales = await request(app).post(L).set(as(ids.owner)).send({ name: `Sellers ${tag}`, department_id: refs.sales });
      expect(sales.status).toBe(201);

      const updated = await request(app).put(`${L}/${sales.body.data.id}`).set(as(ids.owner)).send({ department_id: refs.engineering });
      expect(updated.status).toBe(200);
      expect(updated.body.data).toMatchObject({ department_id: refs.engineering });
      await request(app).put(`${L}/${sales.body.data.id}`).set(as(ids.owner)).send({ department_id: refs.sales });

      const filtered = await request(app).get(`${L}?department_id=${refs.engineering}`).set(as(ids.owner));
      expect(filtered.status).toBe(200);
      expect(filtered.body.data.map((t: Row) => t.name)).toEqual([`Engineers ${tag}`]);

      // The old parameter is ignored: the list is not filtered.
      const old = await request(app).get(`${L}?departmentId=${refs.engineering}`).set(as(ids.owner)); // vocabulary-allow: the old name, ignored
      expect(old.body.data.map((t: Row) => t.name).sort()).toEqual([`Engineers ${tag}`, `Sellers ${tag}`]);
    });
  });
});

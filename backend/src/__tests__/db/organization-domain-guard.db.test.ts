/**
 * Changing the organization's domain in Settings, against a real database
 * (CI "Seed Schema Contract" job): two saves at once, the rule an
 * administrator made, a change nobody could sign in after, a change that
 * fails half-way, and Google sign-in across a change. Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const tag = randomUUID().slice(0, 8);
/** Built at run time: no domain here is a real organization's. */
const dom = (label: string) => `guard-${label}-${tag}.example`;

/** Session id (the account id) -> its organization and email. */
const sessions = new Map<string, { organizationId: string; email: string }>();

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  googleSignInActive: () => true,
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        const who = id ? sessions.get(id) : undefined;
        if (!id || !who) return null;
        return { user: { id, email: who.email, organizationId: who.organizationId }, session: { token: `t-${id}` } };
      },
    },
  },
}));

const { db } = await import('../../database/connection.js');

const BASE = '/api/v1/organization';

run('Organization domain changes: guards (real database)', () => {
  let app: Express;
  let accounts: typeof import('../../lib/accounts.js');

  const googleRules = async (org: string) => (await db.query(
    `SELECT d.domain, d.updated_by FROM sign_in_domains d JOIN sign_in_providers p ON p.id = d.provider_id
      WHERE d.organization_id = $1 AND p.provider_key = 'google' ORDER BY d.domain`, [org])).rows;
  const ruleDomains = async (org: string) => (await googleRules(org)).map((r: any) => r.domain);
  const storedDomain = async (org: string) => (await db.query('SELECT domain FROM organizations WHERE id = $1', [org])).rows[0].domain;
  const domainAudit = async (org: string) => (await db.query(
    `SELECT action, outcome, target_name FROM audit_logs
      WHERE organization_id = $1 AND action LIKE 'settings.organization_domain.%' ORDER BY chain_seq`, [org])).rows;

  /** An organization with Sign in with Google set up (provider + rule for its domain). */
  async function organization(name: string, domain: string): Promise<string> {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const org = randomUUID();
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, $2, $3)`, [org, name, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    await db.query('SELECT helios_ensure_google_provider($1)', [org]);
    return org;
  }

  /** A person with an active account (pinned by core from the email's domain), and a session. */
  async function person(org: string, email: string): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Sam', 'Test', $3)`, [id, org, email]);
    await accounts.createAccount({ personId: id, organizationId: org, email, status: 'active' });
    await accounts.settleNewAccount(id);
    sessions.set(id, { organizationId: org, email });
    return id;
  }

  /** The person's Google Workspace account as the directory sync records it. */
  async function googleAccount(org: string, personId: string, email: string): Promise<string> {
    const sub = `sub-${randomUUID()}`;
    await db.query(
      `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email, account_purpose, platform_state)
       VALUES ($1, $2, 'google_workspace', $3, $4, 'person', 'active')`, [org, personId, sub, email]);
    return sub;
  }

  /** Not a real hash: the guard only asks whether the account has a password. */
  const placeholderHash = () => ['placeholder', randomUUID()].join('-');

  const save = (as: string, body: object) => request(app).put(`${BASE}/settings`).set({ Cookie: `session=${as}` }).send(body);

  beforeAll(async () => {
    accounts = await import('../../lib/accounts.js');
    const { default: router } = (await import('../../routes/organization.routes.js')) as { default: Router };
    app = express();
    app.use(express.json());
    app.use(BASE, router);
  });

  afterAll(async () => {
    await db.close();
  });

  describe('an owner who signs in with a password', () => {
    let org = '';
    let owner = '';

    beforeAll(async () => {
      org = await organization('Guard password org', dom('start'));
      // An address of another domain: no Google rule, so core pins it to password.
      owner = await person(org, `owner@${dom('elsewhere')}`);
      await accounts.bootstrapOwner(owner, org);
      await accounts.setPasswordHash(owner, placeholderHash());
    });

    it('two saves at once leave exactly one Google rule, for the domain that was saved last', async () => {
      // Hold the organization row, so both saves read the old domain and then wait.
      const holder = await db.getClient();
      let first: Promise<request.Response>;
      let second: Promise<request.Response>;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [org]);
        const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;

        first = save(owner, { domain: dom('x') }).then((r) => r);
        second = save(owner, { domain: dom('y') }).then((r) => r);

        const deadline = Date.now() + 60_000;
        for (;;) {
          // Waiting on the held row, or on the other save that waits on it.
          const waiting = await db.query(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> $1 AND cardinality(pg_blocking_pids(pid)) > 0`, [pid]);
          if (waiting.rows[0].n >= 2) break;
          if (Date.now() > deadline) throw new Error('the two saves never waited on the organization row');
          await new Promise((r) => setTimeout(r, 50));
        }
        await holder.query('COMMIT');
      } finally {
        holder.release();
      }
      const answers = await Promise.all([first!, second!]);
      expect(answers.map((r) => r.status)).toEqual([200, 200]);

      const final = await storedDomain(org);
      expect([dom('x'), dom('y')]).toContain(final);
      expect(await ruleDomains(org)).toEqual([final]);
    });

    it('keeps a rule an administrator made for the old domain; only the seeded rule is replaced', async () => {
      const current = await storedDomain(org);
      // The administrator's own rule for the current domain, in place of the seeded one.
      await db.query('DELETE FROM sign_in_domains WHERE organization_id = $1 AND domain = $2', [org, current]);
      await db.query(
        `INSERT INTO sign_in_domains (organization_id, domain, audience, provider_id, default_role_id, updated_by)
         SELECT $1, $2, 'internal', p.id, core_member_role($1), $3
           FROM sign_in_providers p WHERE p.organization_id = $1 AND p.provider_key = 'google'`,
        [org, current, owner]);

      const res = await save(owner, { domain: dom('z') });
      expect(res.status).toBe(200);
      expect(await googleRules(org)).toEqual(
        [{ domain: current, updated_by: owner }, { domain: dom('z'), updated_by: null }]
          .sort((a, b) => a.domain.localeCompare(b.domain)));
    });

    it('a save that fails half-way changes nothing, and the audit pair closes as a failure', async () => {
      const before = await storedDomain(org);
      const rulesBefore = await googleRules(org);
      const failing = dom('fails');
      const fn = `guard_fail_${tag}`;
      await db.query(
        `CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$
         BEGIN
           IF NEW.domain = '${failing}' THEN RAISE EXCEPTION 'test: refused'; END IF;
           RETURN NEW;
         END $f$`);
      await db.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON sign_in_domains FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      try {
        const res = await save(owner, { domain: failing });
        expect(res.status).toBe(500);
      } finally {
        await db.query(`DROP TRIGGER ${fn} ON sign_in_domains`);
        await db.query(`DROP FUNCTION ${fn}()`);
      }
      expect(await storedDomain(org)).toBe(before);
      expect(await googleRules(org)).toEqual(rulesBefore);

      // The outcome row is written when the answer goes out.
      let pair: any[] = [];
      for (let i = 0; i < 100; i++) {
        pair = (await domainAudit(org)).filter((r: any) => r.target_name === failing);
        if (pair.length >= 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(pair.map((r: any) => [r.action, r.outcome])).toEqual([
        ['settings.organization_domain.update.requested', 'success'],
        ['settings.organization_domain.update', 'failure'],
      ]);
    });
  });

  describe('an owner who signs in with Google only', () => {
    let org = '';
    let boss = '';
    let bossSub = '';

    beforeAll(async () => {
      org = await organization('Guard Google org', dom('g'));
      // An address on the organization's domain, which has the Google rule: pinned to Google.
      boss = await person(org, `boss@${dom('g')}`);
      await accounts.bootstrapOwner(boss, org);
      expect(await accounts.pinnedProviderKey(boss)).toBe('google');
      bossSub = await googleAccount(org, boss, `boss@${dom('g')}`);
    });

    it('refuses a domain the owner has no Google address on (a typo), with 409 would_lock_out_admins; nothing changes', async () => {
      const res = await save(boss, { domain: dom('g-typo') });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('would_lock_out_admins');
      expect(res.body.error.message).toMatch(/password/);
      expect(await storedDomain(org)).toBe(dom('g'));
      expect(await ruleDomains(org)).toEqual([dom('g')]);
      const rows = (await domainAudit(org)).filter((r: any) => r.target_name === dom('g-typo'));
      expect(rows.map((r: any) => [r.action, r.outcome])).toEqual([
        ['settings.organization_domain.update.requested', 'success'],
        ['settings.organization_domain.update', 'blocked'],
      ]);
    });

    it('refuses a personal email service as the domain with validation_failed', async () => {
      const res = await save(boss, { domain: 'gmail.com' });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_failed');
      expect(await storedDomain(org)).toBe(dom('g'));
      expect(await ruleDomains(org)).toEqual([dom('g')]);
    });

    it('allows a domain the owner has a Google address on; Google sign-in then takes the new domain and refuses the old', async () => {
      // The workspace's primary domain was renamed: the owner's Google address moved with it.
      await db.query(`UPDATE platform_accounts SET email = $2 WHERE organization_id = $1 AND external_id = $3`,
        [org, `boss@${dom('g2')}`, bossSub]);
      const res = await save(boss, { domain: dom('g2') });
      expect(res.status).toBe(200);
      expect(await ruleDomains(org)).toEqual([dom('g2')]);

      const { accountForGoogleSignIn } = await import('../../lib/google-first-sign-in.js');
      const claims = (email: string) => ({ sub: bossSub, email, email_verified: true, hd: email.split('@')[1] });
      expect(await accountForGoogleSignIn(org, claims(`boss@${dom('g')}`))).toEqual({ refused: 'profile' });
      expect(await accountForGoogleSignIn(org, claims(`boss@${dom('g2')}`)))
        .toEqual({ account: expect.objectContaining({ accountId: boss }) });

      // A synced person's first Google sign-in on the new domain makes an account pinned to Google.
      const pat = randomUUID();
      await db.query(
        `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
         VALUES ($1, $2, 'staff', 'Pat', 'Lee', $3)`, [pat, org, `pat@${dom('g2')}`]);
      const patSub = await googleAccount(org, pat, `pat@${dom('g2')}`);
      expect(await accountForGoogleSignIn(org, { sub: patSub, email: `pat@${dom('g2')}`, email_verified: true, hd: dom('g2') }))
        .toEqual({ account: expect.objectContaining({ accountId: pat }) });
      expect(await accounts.pinnedProviderKey(pat)).toBe('google');
    });

    it('control: allows the change once an administrator has a password', async () => {
      const ops = await person(org, `ops@${dom('elsewhere-g')}`);
      await accounts.grantRole(ops, 'admin', boss);
      await accounts.setPasswordHash(ops, placeholderHash());
      const res = await save(boss, { domain: dom('g3') });
      expect(res.status).toBe(200);
      expect(await storedDomain(org)).toBe(dom('g3'));
      expect(await ruleDomains(org)).toEqual([dom('g3')]);
    });
  });
});

/**
 * Changing the organization's domain in Settings, against a real database
 * (CI "Seed Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_*
 * name that database.
 *
 * The domain is what Google sign-in matches the ID token's hosted domain
 * against, and the Google sign-in rule is seeded for it. A change validates
 * the value, replaces the old domain's rule with the new one in the same
 * transaction, and is recorded in the audit log with the old and new value.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const oldDomain = `orgdomain-${tag}.example`;
const newDomain = `orgdomain-new-${tag}.example`;

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  googleSignInActive: () => true,
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        if (!id) return null;
        return { user: { id, email: `${id}@${oldDomain}`, organizationId: org }, session: { token: `t-${id}` } };
      },
    },
  },
}));

const { db } = await import('../../database/connection.js');

run('Organization domain changes (real database)', () => {
  let owner = '';
  let app: Express;
  const BASE = '/api/v1/organization';
  const as = () => ({ Cookie: `session=${owner}` });

  const googleRules = async () => (await db.query(
    `SELECT d.domain FROM sign_in_domains d JOIN sign_in_providers p ON p.id = d.provider_id
      WHERE d.organization_id = $1 AND p.provider_key = 'google' ORDER BY d.domain`, [org])).rows.map((r: any) => r.domain);
  const storedDomain = async () => (await db.query('SELECT domain FROM organizations WHERE id = $1', [org])).rows[0].domain;
  const domainAudit = async () => (await db.query(
    `SELECT action, outcome, target_id, changes_before, changes_after FROM audit_logs
      WHERE organization_id = $1 AND action LIKE 'settings.organization_domain.%' ORDER BY chain_seq`, [org])).rows;

  beforeAll(async () => {
    const { syncBuiltInRoles } = await import('../../lib/role-store.js');
    const { bootstrapOwner, createAccount, setPasswordHash } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Org domain test', $2)`, [org, oldDomain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    owner = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Owner', 'Test', $3)`, [owner, org, `owner@${oldDomain}`]);
    await createAccount({ personId: owner, organizationId: org, email: `owner@${oldDomain}`, status: 'active' });
    await bootstrapOwner(owner, org);
    // The owner signs in with a password: a domain change never locks them out.
    // Not a real hash; only its presence counts.
    await setPasswordHash(owner, ['placeholder', randomUUID()].join('-'));
    // Sign in with Google set up: the provider and the rule for the current domain.
    await db.query('SELECT helios_ensure_google_provider($1)', [org]);

    const { default: router } = (await import('../../routes/organization.routes.js')) as { default: Router };
    app = express();
    app.use(express.json());
    app.use(BASE, router);
  });

  afterAll(async () => {
    await db.close();
  });

  it('starts with the Google rule for the current domain only', async () => {
    expect(await googleRules()).toEqual([oldDomain]);
  });

  it.each([
    [`name@${newDomain}`],
    [`https://${newDomain}/path`],
    ['not a domain'],
    ['localhost'],
  ])('refuses %j with validation_failed naming the field; nothing changes', async (value) => {
    const res = await request(app).put(`${BASE}/settings`).set(as()).send({ domain: value });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.details.fields).toEqual([expect.objectContaining({ field: 'domain' })]);
    expect(await storedDomain()).toBe(oldDomain);
    expect(await googleRules()).toEqual([oldDomain]);
  });

  it('stores the new domain trimmed and lower-cased, replaces the Google rule and records old and new', async () => {
    const res = await request(app).put(`${BASE}/settings`).set(as()).send({ domain: `  ${newDomain.toUpperCase()} ` });
    expect(res.status).toBe(200);
    expect(res.body.data.domain).toBe(newDomain);
    expect(await storedDomain()).toBe(newDomain);

    // Sign-in matches the current domain only: the old domain's rule is gone.
    expect(await googleRules()).toEqual([newDomain]);

    const rows = await domainAudit();
    expect(rows.map((r: any) => [r.action, r.outcome])).toEqual([
      ['settings.organization_domain.update.requested', 'success'],
      ['settings.organization_domain.update', 'success'],
    ]);
    expect(rows[0].target_id).toBe(org);
    expect(rows[0].changes_before).toMatchObject({ domain: oldDomain });
    expect(rows[1].changes_after).toMatchObject({ domain: newDomain });
  });

  it('a new account on the new domain is pinned to Google; the old domain has no rule', async () => {
    const { createAccount, pinnedProviderKey } = await import('../../lib/accounts.js');
    const fresh = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'New', 'Domain', $3)`, [fresh, org, `pat@${newDomain}`]);
    await createAccount({ personId: fresh, organizationId: org, email: `pat@${newDomain}`, status: 'active' });
    expect(await pinnedProviderKey(fresh)).toBe('google');

    const stale = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Old', 'Domain', $3)`, [stale, org, `kim@${oldDomain}`]);
    await createAccount({ personId: stale, organizationId: org, email: `kim@${oldDomain}`, status: 'active' });
    expect(await pinnedProviderKey(stale)).not.toBe('google');
  });

  it('saving the same domain again changes nothing and writes no domain audit row', async () => {
    const before = (await domainAudit()).length;
    const res = await request(app).put(`${BASE}/settings`).set(as()).send({ name: 'Org domain test', domain: newDomain });
    expect(res.status).toBe(200);
    expect(await googleRules()).toEqual([newDomain]);
    expect((await domainAudit()).length).toBe(before);
  });
});

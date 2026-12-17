/**
 * Sign in with Google and admin-made accounts, against a real database with
 * the @obilabs/core SQL and init.sql applied (CI "Seed Schema Contract" job).
 * Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Nothing is mocked: Google sign-in is switched on the way Settings and
 * start-up switch it on (reloadAuth), and core decides the pin, the link and
 * whether a session may start.
 */
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;

const { db } = await import('../../database/connection.js');

run('Sign in with Google on a real database', () => {
  const org = randomUUID();
  const tag = org.slice(0, 8);
  const domain = `gsi-${tag}.example`;
  const addedDomain = `gsi-added-${tag}.example`;

  let accountForGoogleSignIn: typeof import('../../lib/google-first-sign-in.js').accountForGoogleSignIn;
  let pinnedProviderKey: typeof import('../../lib/accounts.js').pinnedProviderKey;

  /** A synced person: a people row and their Google Workspace account (sub). */
  async function syncedPerson(
    email: string,
    over: { purpose?: string; state?: string } = {},
  ): Promise<{ personId: string; sub: string }> {
    const personId = randomUUID();
    const sub = `sub-${randomUUID()}`;
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Pat', 'Lee', $3)`,
      [personId, org, email],
    );
    await db.query(
      `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email, account_purpose, platform_state)
       VALUES ($1, $2, 'google_workspace', $3, $4, $5, $6)`,
      [org, personId, sub, email, over.purpose ?? 'person', over.state ?? 'active'],
    );
    return { personId, sub };
  }

  const claims = (sub: string, email: string) => ({
    sub, email, email_verified: true, hd: email.split('@')[1],
  });

  beforeAll(async () => {
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Google sign-in test', $2)`, [org, domain]);
    // Sign in with Google switched on, as the Settings page and start-up do it.
    process.env['GOOGLE_SIGNIN_CLIENT_ID'] = 'db-test-client.apps.googleusercontent.com';
    process.env['GOOGLE_SIGNIN_CLIENT_SECRET'] = 'db-test-not-a-secret';
    const { reloadAuth, googleSignInActive } = await import('../../lib/auth.js');
    await reloadAuth();
    expect(googleSignInActive()).toBe(true);
    ({ accountForGoogleSignIn } = await import('../../lib/google-first-sign-in.js'));
    ({ pinnedProviderKey } = await import('../../lib/accounts.js'));
  });

  afterAll(async () => {
    delete process.env['GOOGLE_SIGNIN_CLIENT_ID'];
    delete process.env['GOOGLE_SIGNIN_CLIENT_SECRET'];
    await db.close();
  });

  it('a synced person\'s first Google sign-in makes a member account pinned to Google, linked, that may start a Google session', async () => {
    const pat = await syncedPerson(`pat@${domain}`);
    const result = await accountForGoogleSignIn(org, claims(pat.sub, `pat@${domain}`));
    expect(result).toEqual({ account: expect.objectContaining({ accountId: pat.personId }) });

    expect(await pinnedProviderKey(pat.personId)).toBe('google');
    const link = await db.query(
      `SELECT account_id FROM auth_accounts WHERE provider_id = 'google' AND provider_account_id = $1`, [pat.sub]);
    expect(link.rows).toEqual([{ account_id: pat.personId }]);
    const roles = await db.query(
      `SELECT r.name, ar.granted_by FROM account_roles ar JOIN roles r ON r.id = ar.role_id WHERE ar.account_id = $1`,
      [pat.personId]);
    expect(roles.rows).toEqual([{ name: 'member', granted_by: null }]);

    // Core accepts a Google session for it (and refuses a password one).
    await db.query(
      `INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
       VALUES ($1, $2, $1, now() + interval '1 hour', 'helios', 'web', 'google')`,
      [`gsi-${randomUUID()}`, pat.personId]);
    await expect(db.query(
      `INSERT INTO auth_sessions (id, account_id, token, expires_at, product, client_kind, sign_in_method)
       VALUES ($1, $2, $1, now() + interval '1 hour', 'helios', 'web', 'credential')`,
      [`gsi-${randomUUID()}`, pat.personId])).rejects.toThrow();

    // Signing in again reaches the same account.
    expect(await accountForGoogleSignIn(org, claims(pat.sub, `pat@${domain}`)))
      .toEqual({ account: expect.objectContaining({ accountId: pat.personId }) });
  });

  it('refuses a Google id that is not in the directory, a shared mailbox, a suspended or deleted Google account and a deleted person', async () => {
    expect(await accountForGoogleSignIn(org, claims(`sub-${randomUUID()}`, `nobody@${domain}`)))
      .toEqual({ refused: 'not_in_directory' });

    const shared = await syncedPerson(`desk@${domain}`, { purpose: 'shared_mailbox' });
    expect(await accountForGoogleSignIn(org, claims(shared.sub, `desk@${domain}`))).toEqual({ refused: 'not_a_person' });

    const suspended = await syncedPerson(`sus@${domain}`, { state: 'suspended' });
    expect(await accountForGoogleSignIn(org, claims(suspended.sub, `sus@${domain}`))).toEqual({ refused: 'platform_inactive' });

    const deleted = await syncedPerson(`del@${domain}`, { state: 'deleted' });
    expect(await accountForGoogleSignIn(org, claims(deleted.sub, `del@${domain}`))).toEqual({ refused: 'platform_inactive' });

    const gone = await syncedPerson(`gone@${domain}`);
    await db.query(`SELECT helios_delete_person($1, NULL, 'left')`, [gone.personId]);
    expect(await accountForGoogleSignIn(org, claims(gone.sub, `gone@${domain}`))).toEqual({ refused: 'person_deleted' });

    // None of the refusals made an account.
    const made = await db.query(`SELECT count(*)::int AS n FROM accounts WHERE id = ANY($1::uuid[])`,
      [[shared.personId, suspended.personId, deleted.personId, gone.personId]]);
    expect(made.rows[0].n).toBe(0);
  });

  it('refuses a Google token whose hosted domain is not one of the organization\'s domains', async () => {
    const pat = await syncedPerson(`out@${domain}`);
    const foreign = { ...claims(pat.sub, `out@other-${tag}.example`) };
    expect(await accountForGoogleSignIn(org, foreign)).toEqual({ refused: 'profile' });
  });

  it('the hosted domain must be the organization\'s own domain (organizations.domain); no other domain table is read', async () => {
    // Nothing besides organizations.domain names the organization's domains.
    const table = await db.query(`SELECT to_regclass('public.organization_domains') AS t`);
    expect(table.rows[0].t).toBeNull();
    const seed = await db.query(`SELECT pg_get_functiondef('helios_ensure_google_provider(uuid)'::regprocedure) AS def`);
    expect(seed.rows[0].def).not.toMatch(/organization_domains/);

    // The Google rule is for the organization's domain only.
    const rules = await db.query(
      `SELECT d.domain FROM sign_in_domains d JOIN sign_in_providers p ON p.id = d.provider_id
        WHERE d.organization_id = $1 AND p.provider_key = 'google' ORDER BY d.domain`, [org]);
    expect(rules.rows).toEqual([{ domain }]);

    // A synced person on another domain is refused at the hosted-domain check,
    // before an account is made.
    const kim = await syncedPerson(`kim@${addedDomain}`);
    expect(await accountForGoogleSignIn(org, claims(kim.sub, `kim@${addedDomain}`))).toEqual({ refused: 'profile' });
    const made = await db.query('SELECT count(*)::int AS n FROM accounts WHERE id = $1', [kim.personId]);
    expect(made.rows[0].n).toBe(0);

    // The primary domain still signs in, in any case.
    const upper = await syncedPerson(`upper@${domain}`);
    expect(await accountForGoogleSignIn(org, { ...claims(upper.sub, `upper@${domain}`), hd: domain.toUpperCase() }))
      .toEqual({ account: expect.objectContaining({ accountId: upper.personId }) });
  });

  it('an account an administrator made for an organization address signs in with Google, invited or not, with no password to change', async () => {
    const { createAccount, settleNewAccount } = await import('../../lib/accounts.js');
    for (const status of ['active', 'invited'] as const) {
      const lee = await syncedPerson(`lee-${status}@${domain}`);
      await db.inTransaction(async () => {
        await createAccount({
          personId: lee.personId, organizationId: org, email: `lee-${status}@${domain}`,
          status, mustChangePassword: true,
        });
        const settled = await settleNewAccount(lee.personId);
        expect(settled).toEqual({ signsInWithGoogle: true });
      });
      const row = await db.query('SELECT status, must_change_password FROM accounts WHERE id = $1', [lee.personId]);
      expect(row.rows[0]).toEqual({ status: 'active', must_change_password: false });
      expect(await accountForGoogleSignIn(org, claims(lee.sub, `lee-${status}@${domain}`)))
        .toEqual({ account: expect.objectContaining({ accountId: lee.personId }) });
    }
  });

  it('an invited account pinned to Google is activated by its first Google sign-in', async () => {
    const { createAccount } = await import('../../lib/accounts.js');
    const ivy = await syncedPerson(`ivy@${domain}`);
    await createAccount({ personId: ivy.personId, organizationId: org, email: `ivy@${domain}`, status: 'invited' });
    expect(await accountForGoogleSignIn(org, claims(ivy.sub, `ivy@${domain}`)))
      .toEqual({ account: expect.objectContaining({ accountId: ivy.personId }) });
    const row = await db.query('SELECT status FROM accounts WHERE id = $1', [ivy.personId]);
    expect(row.rows[0].status).toBe('active');
  });

  it('a password account stays on password', async () => {
    const { createAccount, settleNewAccount } = await import('../../lib/accounts.js');
    const personId = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', 'Out', 'Side', $3)`,
      [personId, org, `someone-${tag}@personal.example`]);
    await createAccount({ personId, organizationId: org, email: `someone-${tag}@personal.example`, status: 'invited', mustChangePassword: true });
    expect(await settleNewAccount(personId)).toEqual({ signsInWithGoogle: false });
    const row = await db.query('SELECT status, must_change_password FROM accounts WHERE id = $1', [personId]);
    expect(row.rows[0]).toEqual({ status: 'invited', must_change_password: true });
  });
});

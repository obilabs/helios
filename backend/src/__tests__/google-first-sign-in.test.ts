/**
 * Sign in with Google reaches a person only through their Google Workspace
 * account as the directory sync recorded it (the Google user id, never the
 * email), and a first Google sign-in makes an account with the member role
 * and nothing else (lib/google-first-sign-in.ts).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
const inTransaction = jest.fn(async (work: () => Promise<any>) => work());

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction } }));

const { accountForGoogleSignIn } = await import('../lib/google-first-sign-in.js');

const ORG = 'org-1';
const claims = (over: Record<string, unknown> = {}) => ({
  sub: 'google-123',
  email: 'pat@example.com',
  email_verified: true,
  hd: 'example.com',
  ...over,
});

interface Directory {
  person_id?: string | null;
  account_purpose?: string;
  platform_state?: string;
  deleted_at?: string | null;
  account_id?: string | null;
  account_status?: string;
  account_email?: string;
}

/** The database as the sign-in sees it: one platform account row (or none), the pin, the link. */
function database(row: Directory | null, pinned: string | null = 'google') {
  let linkedTo: string | null = null;
  query.mockImplementation(async (sql: string, params: any[] = []) => {
    if (/FROM organization_domains WHERE organization_id = \$1 AND lower\(domain\) = \$2/.test(sql)) {
      return { rows: params[1] === 'example.com' ? [{ '?column?': 1 }] : [] };
    }
    if (/FROM platform_accounts pa/.test(sql)) {
      return {
        rows: row
          ? [{
              person_id: 'person-1', account_purpose: 'person', platform_state: 'active', deleted_at: null,
              person_email: 'pat@example.com', name: 'Pat Lee', account_id: null, account_status: null,
              account_email: null, ...row,
            }]
          : [],
      };
    }
    if (/person_display_name\(p\.\*\) AS name FROM people/.test(sql)) return { rows: [{ name: 'Pat Lee' }] };
    if (/JOIN sign_in_providers p ON p\.id = a\.sign_in_provider_id/.test(sql)) return { rows: pinned ? [{ key: pinned }] : [] };
    if (/INSERT INTO auth_accounts/.test(sql)) {
      linkedTo = linkedTo ?? params[0];
      return { rows: [], rowCount: 1 };
    }
    if (/SELECT account_id FROM auth_accounts/.test(sql)) return { rows: linkedTo ? [{ account_id: linkedTo }] : [] };
    return { rows: [], rowCount: 1 };
  });
}

const sqlCalls = () => query.mock.calls.map((c) => String(c[0]));

describe('Sign in with Google', () => {
  beforeEach(() => {
    query.mockReset();
    inTransaction.mockClear();
  });

  it('refuses a Google account that is not a verified Workspace account of its own domain', async () => {
    database({});
    for (const c of [
      claims({ hd: undefined }),
      claims({ hd: 'other.com' }),
      claims({ email_verified: false }),
      claims({ email: 'pat@gmail.com', hd: 'gmail.com' }),
      claims({ sub: undefined }),
    ]) {
      expect(await accountForGoogleSignIn(ORG, c)).toEqual({ refused: 'profile' });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('refuses a Google token whose hosted domain is not one of the organization\'s domains', async () => {
    database({});
    expect(await accountForGoogleSignIn(ORG, claims({ email: 'pat@elsewhere.example', hd: 'elsewhere.example' })))
      .toEqual({ refused: 'profile' });
    expect(sqlCalls().some((s) => /FROM platform_accounts pa/.test(s))).toBe(false);
  });

  it('activates an invited account pinned to Google at its first Google sign-in', async () => {
    database({ account_id: 'person-1', account_status: 'invited', account_email: 'pat@example.com' });
    expect(await accountForGoogleSignIn(ORG, claims())).toEqual({
      account: { accountId: 'person-1', email: 'pat@example.com', name: 'Pat Lee' },
    });
    expect(sqlCalls().some((s) => /UPDATE accounts SET status = 'active' WHERE id = \$1 AND status = 'invited'/.test(s))).toBe(true);
  });

  it('refuses a Google account the directory does not hold (an unlinked account)', async () => {
    database(null);
    expect(await accountForGoogleSignIn(ORG, claims())).toEqual({ refused: 'not_in_directory' });
    expect(sqlCalls().some((s) => /INSERT INTO accounts/.test(s))).toBe(false);
  });

  it('finds the person by the Google user id only, never by email', async () => {
    database(null);
    await accountForGoogleSignIn(ORG, claims());
    const [lookupSql, lookupParams] = query.mock.calls.find((c) => /FROM platform_accounts pa/.test(String(c[0]))) as [string, any[]];
    expect(lookupSql).toMatch(/pa\.source = 'google_workspace' AND pa\.external_id = \$2/);
    expect(lookupSql).not.toMatch(/email\s*=/i);
    expect(lookupParams).toEqual([ORG, 'google-123']);
  });

  it('refuses a shared mailbox, service or resource account', async () => {
    for (const purpose of ['shared_mailbox', 'service', 'resource']) {
      database({ account_purpose: purpose });
      expect(await accountForGoogleSignIn(ORG, claims())).toEqual({ refused: 'not_a_person' });
    }
    expect(sqlCalls().some((s) => /INSERT INTO accounts/.test(s))).toBe(false);
  });

  it('refuses an account suspended or deleted in Google Workspace', async () => {
    for (const state of ['suspended', 'deleted']) {
      database({ platform_state: state });
      expect(await accountForGoogleSignIn(ORG, claims())).toEqual({ refused: 'platform_inactive' });
    }
    expect(sqlCalls().some((s) => /INSERT INTO accounts/.test(s))).toBe(false);
  });

  it('refuses a person deleted in Helios', async () => {
    database({ deleted_at: '2026-12-01T00:00:00Z' });
    expect(await accountForGoogleSignIn(ORG, claims())).toEqual({ refused: 'person_deleted' });
  });

  it('makes the account at the first sign-in, with the member role and nothing else', async () => {
    database({});
    const result = await accountForGoogleSignIn(ORG, claims());
    expect(result).toEqual({ account: { accountId: 'person-1', email: 'pat@example.com', name: 'Pat Lee' } });

    const created = query.mock.calls.find((c) => /INSERT INTO accounts/.test(String(c[0]))) as [string, any[]];
    expect(created).toBeDefined();
    expect(created[1][0]).toBe('person-1'); // the account id is the person id
    expect(created[1][4]).toBe('active');

    const grants = sqlCalls().filter((s) => /INSERT INTO account_roles/.test(s));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatch(/core_member_role\(\$2\), NULL/);
    expect(sqlCalls().some((s) => /'owner'|'admin'/.test(s) && /account_roles/.test(s))).toBe(false);

    const link = query.mock.calls.find((c) => /INSERT INTO auth_accounts/.test(String(c[0]))) as [string, any[]];
    expect(link[1]).toEqual(['person-1', 'google-123']);
  });

  it('undoes the account when core does not pin it to Google (no Google rule for the domain)', async () => {
    database({}, 'credential');
    inTransaction.mockImplementationOnce(async (work: () => Promise<any>) => work());
    expect(await accountForGoogleSignIn(ORG, claims())).toEqual({ refused: 'other_method' });
    expect(sqlCalls().some((s) => /INSERT INTO auth_accounts/.test(s))).toBe(false);
  });

  it('signs an existing Google account in; refuses a password account and an inactive one', async () => {
    database({ account_id: 'person-1', account_status: 'active', account_email: 'pat@example.com' });
    expect(await accountForGoogleSignIn(ORG, claims())).toEqual({
      account: { accountId: 'person-1', email: 'pat@example.com', name: 'Pat Lee' },
    });
    expect(sqlCalls().some((s) => /INSERT INTO accounts/.test(s))).toBe(false);

    query.mockReset();
    database({ account_id: 'person-1', account_status: 'active' }, 'credential');
    expect(await accountForGoogleSignIn(ORG, claims())).toEqual({ refused: 'other_method' });

    query.mockReset();
    database({ account_id: 'person-1', account_status: 'suspended' });
    expect(await accountForGoogleSignIn(ORG, claims())).toEqual({ refused: 'account_inactive' });
  });
});

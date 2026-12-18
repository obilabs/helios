/**
 * Which addresses Helios may act as, read from a real database (CI "Seed
 * Schema Contract" job). Skipped unless HELIOS_DB_TESTS=1 and DB_* name that
 * database. Only Google is stood in for: `JWT` records every subject and the
 * domain list is a mock; the stored settings, the binding write and the
 * checks are real.
 *
 * The allowed domains are the stored primary plus the domains Google lists as
 * verified for the bound workspace, and after the binding is saved for another
 * workspace the old workspace's domains stop counting. A client that acts as
 * one person (`userClient`) is built only for an address in those domains.
 */
import { jest, describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
// Built at run time: no address below is a real mailbox.
const dom = (...labels: string[]) => [...labels, tag, 'test'].join('.');
const OLD_PRIMARY = dom('old');
const OLD_ALIAS = dom('old-alias');
const OLD_PENDING = dom('old-pending');
const NEW_PRIMARY = dom('new');

const minted: Array<string | undefined> = [];
const domainsList = jest.fn<(...a: any[]) => any>();

jest.unstable_mockModule('google-auth-library', () => ({
  JWT: jest.fn().mockImplementation((opts: any) => { minted.push(opts?.subject); return {}; }),
}));
jest.unstable_mockModule('googleapis', () => ({
  google: { admin: jest.fn(() => ({ domains: { list: domainsList } })) },
}));
jest.unstable_mockModule('../../services/gw-credentials.js', () => ({
  encodeServiceAccountKey: () => 'stored-key',
  decodeServiceAccountKey: () => ({ project_id: 'proj', client_email: 'sa@proj.iam.example', private_key: 'not-a-key' }),
}));

const { db } = await import('../../database/connection.js');
const lib = await import('../../lib/google-delegation-subject.js');
const { googleWorkspaceService } = await import('../../services/google-workspace.service.js');

const listed = (...domains: Array<[string, boolean?]>) =>
  domainsList.mockResolvedValue({ data: { domains: domains.map(([domainName, verified]) => ({ domainName, verified })) } });

run('workspace domains (real database)', () => {
  beforeAll(async () => {
    await db.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [org, `Workspace domains ${tag}`]);
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain)
       VALUES ($1, 'stored-key', $2, $3)`,
      [org, `admin@${OLD_PRIMARY}`, OLD_PRIMARY],
    );
  });

  afterAll(async () => {
    await db.query('DELETE FROM gw_credentials WHERE organization_id = $1', [org]);
    await db.query('DELETE FROM organization_modules WHERE organization_id = $1', [org]).catch((): undefined => undefined);
    await db.query('DELETE FROM organizations WHERE id = $1', [org]).catch((): undefined => undefined);
    await db.close();
  });

  beforeEach(() => {
    minted.length = 0;
    lib.__resetImpersonationDomainCache();
    listed([OLD_PRIMARY, true], [OLD_ALIAS, true], [OLD_PENDING, false]);
  });

  it('acts as the stored admin; a verified alias is allowed, an unverified domain is not', async () => {
    expect(await lib.delegationSubject(org)).toEqual({ subject: `admin@${OLD_PRIMARY}`, domain: OLD_PRIMARY });
    expect((await lib.delegationSubject(org, `box@${OLD_ALIAS}`)).subject).toBe(`box@${OLD_ALIAS}`);
    expect((await lib.delegationSubject(org, `box@${OLD_PENDING}`)).refusal?.code).toBe('impersonation_refused');
    // The only token built was the admin's, to read the domain list.
    expect(new Set(minted)).toEqual(new Set([`admin@${OLD_PRIMARY}`]));
  });

  it('a per-person client is built for a verified domain and refused outside, with no token', async () => {
    const creds = { client_email: 'sa@proj.iam.example', private_key: 'not-a-key' };
    await lib.userClient(org, creds, `pat@${OLD_ALIAS}`, ['scope']);
    for (const address of [`pat@${OLD_PENDING}`, `pat@${dom('elsewhere')}`, `pat@${dom('elsewhere')}@${OLD_PRIMARY}`, '']) {
      await expect(lib.userClient(org, creds, address, ['scope'])).rejects.toMatchObject({ code: 'impersonation_refused', status: 403 });
    }
    expect(minted.filter((s) => s !== `admin@${OLD_PRIMARY}`)).toEqual([`pat@${OLD_ALIAS}`]);
  });

  it('after the binding is saved for another workspace, the old domains stop counting', async () => {
    expect(await lib.inWorkspaceDomains(org, OLD_PRIMARY, `box@${OLD_ALIAS}`)).toBe(true);

    const saved = await googleWorkspaceService.storeServiceAccountCredentials(
      org, NEW_PRIMARY,
      { type: 'service_account', project_id: 'proj', private_key: 'not-a-key', client_email: 'sa@proj.iam.example', client_id: '1' } as any,
      `admin@${NEW_PRIMARY}`,
    );
    expect(saved.success).toBe(true);
    lib.forgetAllowedImpersonationDomains(org);
    listed([NEW_PRIMARY, true]);

    expect(await lib.delegationSubject(org)).toEqual({ subject: `admin@${NEW_PRIMARY}`, domain: NEW_PRIMARY });
    for (const address of [`box@${OLD_ALIAS}`, `box@${OLD_PRIMARY}`]) {
      expect((await lib.delegationSubject(org, address)).refusal?.code).toBe('impersonation_refused');
    }
    expect(minted).not.toContain(`box@${OLD_ALIAS}`);
  });

  it('an empty stored admin email is not configured: nothing is guessed', async () => {
    await db.query("UPDATE gw_credentials SET admin_email = '' WHERE organization_id = $1", [org]);
    expect((await lib.delegationSubject(org)).refusal).toMatchObject({ status: 409, code: 'not_configured' });
    expect((await googleWorkspaceService.listGoogleWorkspaceDomains(org)).success).toBe(false);
    await expect(lib.userClient(org, { client_email: 'sa@proj.iam.example', private_key: 'k' }, `pat@${OLD_PRIMARY}`, ['scope']))
      .rejects.toMatchObject({ code: 'not_configured' });
    expect(minted).toEqual([]);
  });
});

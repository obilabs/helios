/**
 * lib/vendor-account.ts: the outside account a call for a person acts on, and
 * that the offboarding service sends no other key. The run itself is covered on
 * a real database in db/offboarding-linked-account.db.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const query = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));

const {
  asGoogleAccountId, asMicrosoftAccountId, createdGoogleAccount, googleAccountIdOf, microsoftAccountIdOf, readGoogleAccount, readGoogleAccountAt, readMicrosoftAccount, renamedGoogleAccount,
} = await import('../lib/vendor-account.js');
type GoogleAccountId = import('../lib/vendor-account.js').GoogleAccountId;
type MicrosoftAccountId = import('../lib/vendor-account.js').MicrosoftAccountId;

const PERSON = '11111111-2222-4333-8444-555555555555';
const GUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const id = asGoogleAccountId('113344')!;

beforeEach(() => query.mockReset());

describe('account ids', () => {
  it.each([['113344', '113344'], [' 113344 ', '113344'], ['ann@acme.example', null], ['gid-113344', null], ['', null], [null, null], [113344, null]])(
    'a Google id is digits: %p', (value, expected) => expect(asGoogleAccountId(value)).toBe(expected));
  it.each([[GUID, GUID], [GUID.toUpperCase(), GUID], ['ann@acme.example', null], ['', null], [undefined, null]])(
    'a Microsoft id is a GUID: %p', (value, expected) => expect(asMicrosoftAccountId(value)).toBe(expected));

  it('an address is not a key, for the compiler', () => {
    const google = (_key: GoogleAccountId): void => {};
    const microsoft = (_key: MicrosoftAccountId): void => {};
    const address: string = 'ann@acme.example';
    // @ts-expect-error an address is not a Google account id
    google(address);
    // @ts-expect-error an address is not a Microsoft account id
    microsoft(address);
    // @ts-expect-error one vendor's id is not the other's
    microsoft(id);
    google(id);
  });
});

describe('the linked account', () => {
  it('is read from the live link of that person, in that organization', async () => {
    query.mockResolvedValue({ rows: [{ external_id: '113344' }] });
    expect(await googleAccountIdOf('org', PERSON)).toBe('113344');
    expect(query.mock.calls[0]![1]).toEqual(['org', PERSON, 'google_workspace']);
    expect(query.mock.calls[0]![0]).toMatch(/platform_state <> 'deleted'/);
  });
  it('is none without a link, with a link that is not an id, or for text that is not a person', async () => {
    query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ external_id: 'ann@acme.example' }] });
    expect(await googleAccountIdOf('org', PERSON)).toBeNull();
    expect(await microsoftAccountIdOf('org', PERSON)).toBeNull();
    expect(await googleAccountIdOf('org', 'ann@acme.example')).toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('reading the account from Google', () => {
  const answers = (get: () => Promise<any>) => ({ users: { get: jest.fn(get) } });
  const failing = (code: number) => answers(async () => { throw Object.assign(new Error('no'), { code }); });

  it('gives the primary address Google has for the id', async () => {
    const directory = answers(async () => ({ data: { id: '113344', primaryEmail: 'ann@acme.example' } }));
    const answer = await readGoogleAccount(directory, id);
    expect(answer).toEqual({
      ok: true, account: { id: '113344', primaryEmail: 'ann@acme.example' }, addresses: ['ann@acme.example'], displayName: null, suspended: false,
    });
    expect(directory.users.get).toHaveBeenCalledWith({ userKey: '113344', projection: 'basic' });
  });
  it.each<[string, any, string]>([
    ['404', failing(404), 'account_gone'],
    ['403', failing(403), 'lookup_failed'],
    ['503', failing(503), 'lookup_failed'],
    ['another account', answers(async () => ({ data: { id: '9', primaryEmail: 'bob@acme.example' } })), 'lookup_failed'],
    ['no primary address', answers(async () => ({ data: { id: '113344' } })), 'lookup_failed'],
    ['nothing', answers(async () => ({ data: {} })), 'lookup_failed'],
  ])('%s is no account', async (_what, directory, code) => {
    expect(await readGoogleAccount(directory, id)).toMatchObject({ ok: false, code });
  });
  it('gives every address of the account, the primary one first, each once', async () => {
    const answer = await readGoogleAccount(answers(async () => ({ data: {
      id: '113344', primaryEmail: 'Ann@acme.example', aliases: ['a@acme.example', 'ANN@acme.example'],
      nonEditableAliases: ['ann@test-google-a.example'], name: { fullName: 'Ann Lee' }, suspended: true,
    } })), id);
    expect(answer).toMatchObject({ addresses: ['ann@acme.example', 'a@acme.example', 'ann@test-google-a.example'], displayName: 'Ann Lee', suspended: true });
  });
  it('finds the account that has an address, under its primary one; an answer without that address is no account', async () => {
    const directory = answers(async () => ({ data: { id: '113344', primaryEmail: 'ann@acme.example', aliases: ['a@acme.example'] } }));
    expect(await readGoogleAccountAt(directory, ' A@acme.example ')).toMatchObject({ ok: true, account: { id: '113344', primaryEmail: 'ann@acme.example' } });
    expect(directory.users.get).toHaveBeenCalledWith({ userKey: 'a@acme.example', projection: 'basic' });
    expect(await readGoogleAccountAt(directory, 'bob@acme.example')).toMatchObject({ ok: false, code: 'lookup_failed' });
    expect(await readGoogleAccountAt(failing(404), 'a@acme.example')).toEqual({ ok: false, code: 'account_gone', message: 'Google Workspace has no account with this address.' });
  });
  it('an account just created needs the id Google answered', () => {
    expect(createdGoogleAccount('113344', 'ann@acme.example')).toEqual({ id: '113344', primaryEmail: 'ann@acme.example' });
    expect(createdGoogleAccount(undefined, 'ann@acme.example')).toBeNull();
  });
  it('a rename keeps the id', () => {
    expect(renamedGoogleAccount({ id, primaryEmail: 'ann@acme.example' as any }, 'x.ann@acme.example')).toEqual({ id: '113344', primaryEmail: 'x.ann@acme.example' });
  });
});

describe('reading the account from Microsoft', () => {
  const guid = asMicrosoftAccountId(GUID)!;
  const names = { id: GUID.toUpperCase(), sign_in_name: 'Ann@acme.example', display_name: 'Ann Lee', email: 'a.lee@acme.example', proxy_addresses: ['ann@acme.example', 'old@acme.example'], is_account_enabled: true, is_guest_account: false, is_directory_synced: false, has_federation_id: false };

  it('gives the sign-in name first, then the mail and proxy addresses', async () => {
    expect(await readMicrosoftAccount(async () => names, guid)).toEqual({
      ok: true, account: { id: GUID, signInName: 'Ann@acme.example' }, displayName: 'Ann Lee',
      addresses: ['ann@acme.example', 'a.lee@acme.example', 'old@acme.example'], suspended: false,
      email: 'a.lee@acme.example', guest: false, directorySynced: false, hasFederationId: false,
    });
    expect(await readMicrosoftAccount(async () => ({ ...names, is_account_enabled: false }), guid)).toMatchObject({ ok: true, suspended: true });
  });
  it.each<[string, () => Promise<any>, string]>([
    ['no such account', async () => null, 'account_gone'],
    ['another account', async () => ({ ...names, id: PERSON }), 'lookup_failed'],
    ['no sign-in name', async () => ({ ...names, sign_in_name: undefined }), 'lookup_failed'],
    ['no answer', async () => { throw new Error('503'); }, 'lookup_failed'],
  ])('%s is no account', async (_what, read, code) => {
    expect(await readMicrosoftAccount(read, guid)).toMatchObject({ ok: false, code });
  });
});

describe('the keys in the offboarding service (read from its source)', () => {
  const source = readFileSync(fileURLToPath(new URL('../services/user-offboarding.service.ts', import.meta.url)), 'utf8');
  const all = (pattern: RegExp) => [...new Set([...source.matchAll(pattern)].map((m) => m[1]!))].sort();

  it('a directory key is the linked id; only the new owner of the files may be found by address', () => {
    expect(all(/\b(?:userKey|memberKey): ([\w.]+(?: \?\? \w+)?)/g)).toEqual(['googleId', 'newOwnerEmail']);
    expect(source.match(/googleId: string\b/g)).toBeNull();
  });
  it('a call for one person takes the run\'s account', () => {
    const calls = /\.(?:setUserSignature|cancelFutureEvents|addUserToGroup|setOrgUnit|preserveUserWithVault|deleteUser|setVacationResponder|createGmailClient)\(\s*organizationId,\s*(?:credentials,\s*)?(?:\/\/[^\n]*\n\s*)?([\w.]+)/g;
    expect(all(calls)).toEqual(['google.id', 'google.primaryEmail', 'mailbox']);
    expect([...source.matchAll(calls)]).toHaveLength(9);
  });
  it('Microsoft is called with the linked id', () => {
    expect(all(/microsoftGraphService\.(?:getUser|disableUser|getUserLicenses|removeLicense|deleteUser)\(([\w.]+)/g)).toEqual(['microsoftId']);
  });
});

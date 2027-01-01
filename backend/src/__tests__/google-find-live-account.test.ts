/**
 * findLiveAccount: does Google hold a live account for this Helios person?
 *
 * Restore uses the answer to tell "the account was never deleted" (restore the
 * Helios record only) from "the account is gone" (re-create or refuse). Only
 * Google's own "not found" counts as gone; an outage is never an absence.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn(async () => ({ rows: [] })) } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { googleWorkspaceService } = await import('../services/google-workspace.service.js');

const EMAIL = 'pat@example.com';
const notFound = () => Object.assign(new Error('Resource Not Found: userKey'), { code: 404 });

/** answers: what users.get returns (or throws) for each userKey. */
function fakeGoogle(answers: Record<string, Record<string, unknown> | Error>) {
  const get = jest.fn(async ({ userKey }: { userKey: string }) => {
    const answer = answers[userKey] ?? notFound();
    if (answer instanceof Error) throw answer;
    return { data: answer };
  });
  jest.spyOn(googleWorkspaceService as any, 'getCredentials').mockResolvedValue({ client_email: 'sa@example.iam' });
  jest.spyOn(googleWorkspaceService as any, 'getAdminEmail').mockResolvedValue('admin@example.com');
  jest.spyOn(googleWorkspaceService as any, 'createAdminClient').mockReturnValue({ users: { get } });
  return get;
}

beforeEach(() => {
  jest.restoreAllMocks();
});

describe('findLiveAccount', () => {
  it('finds the account by the Google id Helios holds, with its suspended flag', async () => {
    const get = fakeGoogle({ 'g-1': { id: 'g-1', primaryEmail: EMAIL, suspended: true } });
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({
      answer: 'present', googleId: 'g-1', suspended: true, name: null,
    });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('keeps the person when the account was renamed in Google: the id is the identity', async () => {
    fakeGoogle({ 'g-1': { id: 'g-1', primaryEmail: 'pat.lee@example.com', suspended: false } });
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({
      answer: 'present', googleId: 'g-1', suspended: false, name: null,
    });
  });

  it('falls back to the address when the id is gone, and reports the newer account\'s id', async () => {
    const get = fakeGoogle({ [EMAIL]: { id: 'g-2', primaryEmail: 'Pat@Example.com', name: { fullName: 'Pat Two' } } });
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({
      answer: 'present', googleId: 'g-2', suspended: false, name: 'Pat Two',
    });
    expect(get.mock.calls.map(([args]) => args.userKey)).toEqual(['g-1', EMAIL]);
  });

  it('does not take an alias on someone else\'s account for this person', async () => {
    fakeGoogle({ [EMAIL]: { id: 'g-9', primaryEmail: 'someone.else@example.com' } });
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({ answer: 'gone' });
  });

  it('is gone only when Google answers "not found" for the id and the address', async () => {
    fakeGoogle({});
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({ answer: 'gone' });
  });

  it('looks up by address alone when Helios holds no Google id', async () => {
    const get = fakeGoogle({ [EMAIL]: { id: 'g-2', primaryEmail: EMAIL } });
    expect(await googleWorkspaceService.findLiveAccount('org-1', null, EMAIL)).toMatchObject({ answer: 'present', googleId: 'g-2' });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('is unknown, never gone, when Google fails for any other reason', async () => {
    fakeGoogle({ 'g-1': Object.assign(new Error('Backend Error'), { code: 503 }) });
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({ answer: 'unknown' });

    fakeGoogle({ [EMAIL]: Object.assign(new Error('Not Authorized'), { code: 403 }) });
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({ answer: 'unknown' });
  });

  it('is unknown when Google Workspace is not connected', async () => {
    jest.spyOn(googleWorkspaceService as any, 'getCredentials').mockResolvedValue(null);
    jest.spyOn(googleWorkspaceService as any, 'getAdminEmail').mockResolvedValue(null);
    expect(await googleWorkspaceService.findLiveAccount('org-1', 'g-1', EMAIL)).toEqual({ answer: 'unknown' });
  });
});

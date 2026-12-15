/**
 * Offboarding "release the address": rename the account, drop the alias Google
 * keeps on the old address, create a group on the old address delivering to
 * the forwarding target, move the Helios row. Offline; Google mocked.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({
  lifecycleLogService: { logSuccess: jest.fn(async () => undefined), logFailure: jest.fn(async () => undefined), logSkipped: jest.fn(async () => undefined) },
}));
jest.unstable_mockModule('../services/org-policy.service.js', () => ({
  orgPolicyService: { resolveLocalUser: jest.fn(async () => null), checkNoOrphans: jest.fn(async () => ({ ok: true, reports: [] })), describeOrphans: jest.fn(() => '') },
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's', snapshot: { partial: [] } } })) },
}));
const gws = {
  renameUserPrimaryEmail: jest.fn<any>(),
  deleteUserAlias: jest.fn<any>(),
  createGroup: jest.fn<any>(),
  addGroupMember: jest.fn<any>(),
  getUserRaw: jest.fn<any>(),
  groupExists: jest.fn<any>(async () => false),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws }));
jest.unstable_mockModule('googleapis', () => ({ google: {} }));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: class {} }));

const { userOffboardingService } = await import('../services/user-offboarding.service.js');

const ORG = 'org-1';
const OLD = 'todd@example.net';
const NEW = 'deprovisioned.todd@example.net';
/** What Google's users.get can answer after the rename. */
const read = {
  /** Older than the rename: the account as it was, which never had the alias. */
  beforeRename: { success: true, user: { primaryEmail: OLD, aliases: [] as string[] } },
  /** Shows the rename; the old address is still an alias. */
  aliasListed: { success: true, user: { primaryEmail: NEW, aliases: [OLD] } },
  /** Shows the rename; the old address is no longer on the account. */
  aliasGone: { success: true, user: { primaryEmail: NEW, aliases: [] as string[] } },
};
const localUser = { id: 'u-1', email: 'todd@example.net', google_workspace_id: 'g-1' };
const baseConfig: any = {
  userId: 'u-1',
  userEmail: 'todd@example.net',
  emailAction: 'forward_user',
  emailForwardAddress: 'mike@example.com',
  emailReleaseAddress: true,
  emailReleasePrefix: 'deprovisioned',
  emailReleaseGroupEnabled: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockImplementation(async (text: string) => {
    // The person store: the person being changed, and the platform account row.
    if (String(text).startsWith('SELECT * FROM people WHERE id = $1')) return { rows: [{ id: 'u-1', organization_id: ORG, email: OLD }], rowCount: 1 };
    if (String(text).includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-1' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  gws.renameUserPrimaryEmail.mockResolvedValue({ success: true });
  gws.deleteUserAlias.mockReset();
  gws.deleteUserAlias.mockResolvedValue({ success: true });
  gws.getUserRaw.mockReset();
  gws.getUserRaw.mockResolvedValue(read.aliasGone);
  gws.createGroup.mockResolvedValue({ success: true });
  gws.addGroupMember.mockResolvedValue({ success: true });
  jest.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any) => { fn(); return 0 as any; }) as any);
});

describe('releaseAddress', () => {
  it('renames, drops the alias, creates the group with the forwarding target, moves the Helios row', async () => {
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, baseConfig, localUser);
    expect(r).toEqual({ success: true, oldEmail: 'todd@example.net', newEmail: 'deprovisioned.todd@example.net', groupEmail: 'todd@example.net', groupMember: 'mike@example.com', addressFree: true });
    expect(gws.renameUserPrimaryEmail).toHaveBeenCalledWith(ORG, 'g-1', 'deprovisioned.todd@example.net');
    expect(gws.deleteUserAlias).toHaveBeenCalledWith(ORG, 'g-1', 'todd@example.net');
    expect(gws.createGroup).toHaveBeenCalledWith(ORG, 'todd@example.net', 'Former: todd', expect.stringContaining('todd@example.net'));
    expect(gws.addGroupMember).toHaveBeenCalledWith(ORG, 'todd@example.net', 'mike@example.com');
    const rowMove = mockQuery.mock.calls.find((c) => String(c[0]).startsWith('UPDATE people SET email = $2'));
    expect(rowMove?.[1]).toEqual(['u-1', 'deprovisioned.todd@example.net']);
    const link = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO platform_accounts'));
    expect(link?.[1]).toEqual(expect.arrayContaining([ORG, 'google_workspace', 'g-1', 'u-1', 'deprovisioned.todd@example.net']));
  });

  it('is a no-op on an account already renamed', async () => {
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, { ...baseConfig, userEmail: 'deprovisioned.todd@example.net' }, { ...localUser, email: 'deprovisioned.todd@example.net' });
    expect(r.success).toBe(true);
    expect(gws.renameUserPrimaryEmail).not.toHaveBeenCalled();
  });

  it('skips the group when disabled, still renames and frees the address', async () => {
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, { ...baseConfig, emailReleaseGroupEnabled: false }, localUser);
    expect(r.success).toBe(true);
    expect(r.groupEmail).toBeNull();
    expect(gws.createGroup).not.toHaveBeenCalled();
  });

  it('fails cleanly when Google refuses the rename; nothing else is attempted', async () => {
    gws.renameUserPrimaryEmail.mockResolvedValue({ success: false, error: 'Invalid Input: primary_user_email' });
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, baseConfig, localUser);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Rename refused/);
    expect(gws.deleteUserAlias).not.toHaveBeenCalled();
    expect(gws.createGroup).not.toHaveBeenCalled();
  });

  it('a group that already exists is reused when Google can read it', async () => {
    gws.createGroup.mockResolvedValue({ success: false, error: 'Entity already exists.' });
    gws.groupExists.mockResolvedValue(true);
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, baseConfig, localUser);
    expect(r.success).toBe(true);
    expect(gws.addGroupMember).toHaveBeenCalledTimes(1);
  });

  // Real tenant, 2026-12-01: right after the rename Google answers "Entity
  // already exists" for the old address while no group exists yet.
  it('"already exists" with no group behind it is not success: it retries, then says what is broken', async () => {
    gws.createGroup.mockResolvedValue({ success: false, error: 'Entity already exists.' });
    gws.groupExists.mockResolvedValue(false);
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig }, localUser);
    expect(r.success).toBe(false);
    expect(gws.createGroup.mock.calls.length).toBeGreaterThan(1);
    expect(gws.addGroupMember).not.toHaveBeenCalled();
    expect(r.error).toContain('mail to todd@example.net is not delivered');
    expect(r.newEmail).toBe('deprovisioned.todd@example.net');
  });

  it('records the new address as soon as the rename is accepted, even if a later step fails', async () => {
    // Real tenant, 2026-12-01: the suspend then used the old address and left the account active.
    gws.createGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig }, localUser);
    expect(r.success).toBe(false);
    expect(r.newEmail).toBe('deprovisioned.todd@example.net');
    const rowMove = mockQuery.mock.calls.find((c) => String(c[0]).startsWith('UPDATE people SET email = $2'));
    expect(rowMove?.[1]).toEqual(['u-1', 'deprovisioned.todd@example.net']);
    const link = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO platform_accounts'));
    expect(link?.[1]).toEqual(expect.arrayContaining([ORG, 'google_workspace', 'g-1', 'u-1', 'deprovisioned.todd@example.net']));
  });

  it('a group that is created recovers from a late "already exists" on retry', async () => {
    gws.createGroup
      .mockResolvedValueOnce({ success: false, error: 'Entity already exists.' })
      .mockResolvedValueOnce({ success: true });
    gws.groupExists.mockResolvedValue(false);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r.success).toBe(true);
    expect(gws.createGroup).toHaveBeenCalledTimes(2);
    expect(gws.addGroupMember).toHaveBeenCalledTimes(1);
  });
});

// Google's reads lag its writes. Right after the rename a read can still show
// the account as it was, with no alias. That read used to be taken as "the
// alias is already gone": the delete was never sent, and the group could not
// take the address.
describe('releaseAddress: the alias delete and the wait for the address', () => {
  const order = (m: { mock: { invocationCallOrder: number[] } }) => m.mock.invocationCallOrder;

  it('always sends the alias delete, before any read, even when reads show no alias', async () => {
    gws.getUserRaw.mockResolvedValueOnce(read.beforeRename).mockResolvedValue(read.aliasGone);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r.success).toBe(true);
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(1);
    expect(gws.deleteUserAlias).toHaveBeenCalledWith(ORG, 'g-1', OLD);
    expect(order(gws.deleteUserAlias)[0]).toBeLessThan(order(gws.getUserRaw)[0]);
    expect(order(gws.deleteUserAlias)[0]).toBeLessThan(order(gws.createGroup)[0]);
  });

  it('a read that does not show the rename yet is not proof the address is free', async () => {
    gws.getUserRaw
      .mockResolvedValueOnce(read.beforeRename)
      .mockResolvedValueOnce(read.beforeRename)
      .mockResolvedValueOnce(read.aliasListed)
      .mockResolvedValue(read.aliasGone);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r).toMatchObject({ success: true, addressFree: true });
    // The group is tried only after the fourth read, the first to show the rename without the alias.
    expect(gws.getUserRaw).toHaveBeenCalledTimes(4);
    expect(order(gws.createGroup)[0]).toBeGreaterThan(order(gws.getUserRaw)[3]);
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(1);
  });

  it('"not found" counts as Google\'s answer to a delete; if the alias is still listed the delete goes once more', async () => {
    gws.deleteUserAlias
      .mockResolvedValueOnce({ success: false, error: 'Resource Not Found: alias' })
      .mockResolvedValue({ success: true });
    gws.getUserRaw.mockResolvedValueOnce(read.aliasListed).mockResolvedValue(read.aliasGone);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r).toMatchObject({ success: true, addressFree: true });
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(2);
    expect(order(gws.createGroup)[0]).toBeGreaterThan(order(gws.deleteUserAlias)[1]);
  });

  it('"not found" with the alias gone needs no second delete', async () => {
    gws.deleteUserAlias.mockResolvedValue({ success: false, error: 'Resource Not Found: alias' });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r).toMatchObject({ success: true, addressFree: true });
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(1);
  });

  it('a refused delete is retried; a read that shows the rename and no alias ends the retries', async () => {
    gws.deleteUserAlias.mockResolvedValue({ success: false, error: 'Backend Error' });
    gws.getUserRaw.mockResolvedValueOnce(read.aliasListed).mockResolvedValue(read.aliasGone);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r).toMatchObject({ success: true, addressFree: true });
    // Sent, refused, read (still listed), sent again, refused, read (gone).
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(2);
  });

  it('a delete Google keeps refusing fails the step with Google\'s reason; no group is tried', async () => {
    gws.deleteUserAlias.mockResolvedValue({ success: false, error: 'Invalid Input' });
    gws.getUserRaw.mockResolvedValue(read.aliasListed);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r.success).toBe(false);
    expect(r.error).toBe('Old address is still an alias of the renamed account (Invalid Input)');
    expect(r.newEmail).toBe(NEW);
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(12);
    expect(gws.createGroup).not.toHaveBeenCalled();
  });

  it('the wait is bounded, and the result says when the address was still listed at its end', async () => {
    gws.getUserRaw.mockResolvedValue(read.aliasListed);
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig, emailReleaseGroupEnabled: false }, localUser);
    expect(r).toMatchObject({ success: true, addressFree: false, groupEmail: null });
    expect(gws.getUserRaw).toHaveBeenCalledTimes(24);
    // An accepted delete is not sent again while reads catch up.
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(1);
  });

  it('a group created on the old address shows the address was free, whatever the reads said', async () => {
    gws.getUserRaw.mockResolvedValue(read.aliasListed);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r).toMatchObject({ success: true, addressFree: true, groupEmail: OLD });
  });
});

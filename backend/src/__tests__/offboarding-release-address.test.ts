/**
 * Offboarding "release the address": rename the account, drop the alias Google
 * keeps on the old address, create a group on the old address delivering to
 * the forwarding target, apply its settings, move the Helios row. Offline;
 * Google mocked (the Groups Settings calls go through the real gateway to a
 * mocked googleapis client).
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
/** The Groups Settings API client the real gateway builds. */
const settingsApi = {
  patch: jest.fn<any>(),
  get: jest.fn<any>(),
};
jest.unstable_mockModule('googleapis', () => ({
  google: { groupssettings: () => ({ groups: settingsApi }), admin: () => ({}) },
}));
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
/** What the group on the old address is set to. */
const QUIET = {
  whoCanPostMessage: 'ANYONE_CAN_POST',
  includeInGlobalAddressList: 'false',
  whoCanDiscoverGroup: 'ALL_MEMBERS_CAN_DISCOVER',
  whoCanJoin: 'INVITED_CAN_JOIN',
};
const allApplied = Object.entries(QUIET).map(([field, value]) => ({ field, value, status: 'applied' }));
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
    // The Groups Settings gateway's credentials (an object is used as it is).
    if (String(text).includes('FROM gw_credentials')) return { rows: [{ service_account_key: { client_email: 'sa@example.iam', private_key: 'k' }, admin_email: 'admin@example.net' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });
  gws.renameUserPrimaryEmail.mockResolvedValue({ success: true });
  gws.deleteUserAlias.mockReset();
  gws.deleteUserAlias.mockResolvedValue({ success: true });
  gws.getUserRaw.mockReset();
  gws.getUserRaw.mockResolvedValue(read.aliasGone);
  gws.createGroup.mockResolvedValue({ success: true });
  gws.addGroupMember.mockResolvedValue({ success: true });
  settingsApi.patch.mockReset();
  settingsApi.patch.mockResolvedValue({ data: {} });
  settingsApi.get.mockReset();
  settingsApi.get.mockResolvedValue({ data: { ...QUIET } });
  jest.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any) => { fn(); return 0 as any; }) as any);
});

describe('releaseAddress', () => {
  it('renames, drops the alias, creates the group with the forwarding target, moves the Helios row', async () => {
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, baseConfig, localUser);
    expect(r).toEqual({
      success: true, oldEmail: 'todd@example.net', newEmail: 'deprovisioned.todd@example.net', groupEmail: 'todd@example.net', groupMember: 'mike@example.com',
      groupName: 'todd (offboarded)', groupSettings: allApplied, groupMemberAdded: true, addressFree: true,
    });
    expect(gws.renameUserPrimaryEmail).toHaveBeenCalledWith(ORG, 'g-1', 'deprovisioned.todd@example.net');
    expect(gws.deleteUserAlias).toHaveBeenCalledWith(ORG, 'g-1', 'todd@example.net');
    // No name on record: the old address's local part stands in for it.
    expect(gws.createGroup).toHaveBeenCalledWith(ORG, 'todd@example.net', 'todd (offboarded)', expect.stringContaining('todd@example.net'));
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

describe('releaseAddress: the group\'s name', () => {
  const withName = () => mockQuery.mockImplementation(async (text: string) => {
    if (String(text).includes('FROM person_directory')) return { rows: [{ first_name: 'Todd', last_name: 'Example' }], rowCount: 1 };
    if (String(text).includes('FROM gw_credentials')) return { rows: [{ service_account_key: { client_email: 'sa', private_key: 'k' }, admin_email: 'admin@example.net' }], rowCount: 1 };
    if (String(text).startsWith('SELECT * FROM people WHERE id = $1')) return { rows: [{ id: 'u-1', organization_id: ORG, email: OLD }], rowCount: 1 };
    if (String(text).includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-1' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });

  it('defaults to "<name> (offboarded)" with the person\'s name', async () => {
    withName();
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r.groupName).toBe('Todd Example (offboarded)');
    expect(gws.createGroup).toHaveBeenCalledWith(ORG, OLD, 'Todd Example (offboarded)', expect.any(String));
  });

  it('uses the template\'s pattern', async () => {
    withName();
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig, emailReleaseGroupName: 'Mail for {{first_name}} {{last_name}}' }, localUser);
    expect(r.groupName).toBe('Mail for Todd Example');
  });
});

describe('releaseAddress: the group\'s settings', () => {
  it('applies the quiet mail-catcher settings through Groups Settings and reads them back', async () => {
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(settingsApi.patch).toHaveBeenCalledWith({ groupUniqueId: OLD, requestBody: QUIET });
    expect(settingsApi.get).toHaveBeenCalledWith(expect.objectContaining({ groupUniqueId: OLD }));
    expect(r.groupSettings).toEqual(allApplied);
  });

  it('a refused settings call does not fail the step; each setting says why', async () => {
    settingsApi.patch.mockRejectedValue({ response: { status: 403, data: { error: { message: 'Not Authorized to access this resource/api' } } } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r.success).toBe(true);
    expect(r.groupMemberAdded).toBe(true);
    expect(r.groupSettings).toHaveLength(4);
    for (const o of r.groupSettings!) {
      expect(o.status).toBe('not_applied');
      expect(o.reason).toContain('Not Authorized to access this resource/api');
    }
  });

  it('a setting Google holds differently is reported as not applied, the rest as applied', async () => {
    settingsApi.get.mockResolvedValue({ data: { ...QUIET, includeInGlobalAddressList: 'true' } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r.success).toBe(true);
    const gal = r.groupSettings!.find((o) => o.field === 'includeInGlobalAddressList');
    expect(gal).toMatchObject({ status: 'not_applied', reason: 'Google holds true after the change.' });
    expect(r.groupSettings!.filter((o) => o.status === 'applied')).toHaveLength(3);
  });

  it('settings Google accepted but that could not be read back are unconfirmed, not applied', async () => {
    settingsApi.get.mockRejectedValue({ response: { status: 400, data: { error: { message: 'Bad Request' } } } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(r.groupSettings!.every((o) => o.status === 'unconfirmed')).toBe(true);
  });

  it('a group created a moment ago that answers 404 is retried, then configured', async () => {
    settingsApi.patch
      .mockRejectedValueOnce({ response: { status: 404, data: { error: { message: 'Resource Not Found: groupUniqueId' } } } })
      .mockResolvedValue({ data: {} });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(settingsApi.patch).toHaveBeenCalledTimes(2);
    expect(r.groupSettings).toEqual(allApplied);
  });

  it('nothing is sent to Groups Settings when the group option is off', async () => {
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig, emailReleaseGroupEnabled: false }, localUser);
    expect(settingsApi.patch).not.toHaveBeenCalled();
    expect(r.groupSettings).toBeUndefined();
  });

  it('a group that could not be created gets no settings call', async () => {
    gws.createGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    await userOffboardingService.releaseAddress(ORG, baseConfig, localUser);
    expect(settingsApi.patch).not.toHaveBeenCalled();
  });
});

describe('executeOffboarding: what the admin sees about the group\'s settings', () => {
  it('lists each setting that did not apply; the step still counts as completed', () => {
    const svcClass = (userOffboardingService as any).constructor;
    const problems: string[] = svcClass.groupSettingsProblems(OLD, [
      { field: 'whoCanPostMessage', value: 'ANYONE_CAN_POST', status: 'applied' },
      { field: 'includeInGlobalAddressList', value: 'false', status: 'not_applied', reason: 'Google holds true after the change.' },
      { field: 'whoCanJoin', value: 'INVITED_CAN_JOIN', status: 'unconfirmed', reason: 'Could not read the group settings back: Bad Request' },
    ]);
    expect(problems).toEqual([
      `Group ${OLD}: includeInGlobalAddressList = false was not applied. Google holds true after the change.`,
      `Group ${OLD}: whoCanJoin = INVITED_CAN_JOIN was sent but could not be confirmed. Could not read the group settings back: Bad Request`,
    ]);
    expect(svcClass.groupSettingsProblems(OLD, allApplied)).toEqual([]);
    expect(svcClass.groupSettingsProblems(null, undefined)).toEqual([]);
  });
});

describe('executeOffboarding: a group setting that did not apply', () => {
  const runConfig: any = {
    userId: 'u-1',
    userEmail: OLD,
    driveAction: 'keep',
    emailAction: 'keep',
    accountAction: 'keep_active',
    licenseAction: 'keep',
    emailReleaseAddress: true,
    emailReleasePrefix: 'deprovisioned',
    emailReleaseGroupEnabled: true,
    emailForwardAddress: 'mike@example.com',
  };

  it('is listed for the admin, and the run and the step still succeed', async () => {
    const policy = await import('../services/org-policy.service.js');
    (policy.orgPolicyService.resolveLocalUser as any).mockResolvedValue(localUser);
    settingsApi.get.mockResolvedValue({ data: { ...QUIET, whoCanJoin: 'ALL_IN_DOMAIN_CAN_JOIN' } });
    const result = await userOffboardingService.executeOffboarding(ORG, { ...runConfig });
    expect(result.stepsCompleted).toContain('release_address');
    expect(result.stepsFailed).not.toContain('release_address');
    expect(result.success).toBe(true);
    expect(result.errors).toEqual([`Group ${OLD}: whoCanJoin = INVITED_CAN_JOIN was not applied. Google holds ALL_IN_DOMAIN_CAN_JOIN after the change.`]);
    const logs = await import('../services/lifecycle-log.service.js');
    const logged = (logs.lifecycleLogService.logSuccess as any).mock.calls.find((c: any[]) => c[2] === 'release_address');
    expect(logged[3].details.groupSettings).toEqual(expect.arrayContaining([
      { field: 'whoCanJoin', value: 'INVITED_CAN_JOIN', status: 'not_applied', reason: 'Google holds ALL_IN_DOMAIN_CAN_JOIN after the change.' },
    ]));
  });

  it('adds nothing to the run\'s errors when every setting applied', async () => {
    const policy = await import('../services/org-policy.service.js');
    (policy.orgPolicyService.resolveLocalUser as any).mockResolvedValue(localUser);
    const result = await userOffboardingService.executeOffboarding(ORG, { ...runConfig });
    expect(result.stepsCompleted).toContain('release_address');
    expect(result.errors).toEqual([]);
  });
});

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
  lifecycleLogService: { logSuccess: jest.fn(async () => undefined), logFailure: jest.fn(async () => undefined), logSkipped: jest.fn(async () => undefined), logWarning: jest.fn(async () => undefined), createLog: jest.fn(async () => ({ id: 'rec-1' })), updateLog: jest.fn(async () => null) },
}));
jest.unstable_mockModule('../services/org-policy.service.js', () => ({
  orgPolicyService: { resolveLocalUser: jest.fn(async () => null), checkNoOrphans: jest.fn(async () => ({ ok: true, reports: [] })), describeOrphans: jest.fn(() => '') },
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's', snapshot: { partial: [] } } })) },
}));
const PERSON = '0f0f0f0f-1111-4222-8333-444444444444';
const GOOGLE_ID = '101';
const gws = {
  renameUserPrimaryEmail: jest.fn<any>(),
  deleteUserAlias: jest.fn<any>(),
  createGroup: jest.fn<any>(),
  addGroupMember: jest.fn<any>(),
  getUserRaw: jest.fn<any>(),
  groupExists: jest.fn<any>(async () => false),
  readGroup: jest.fn<any>(async () => ({ exists: false })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws }));
/** What Google has for the linked account when a run starts; the admin Helios connects with is another one. */
let atGoogle = '';
const directoryGet = async ({ userKey }: { userKey: string }) => ({
  data: userKey === GOOGLE_ID ? { id: GOOGLE_ID, primaryEmail: atGoogle } : { id: '900', primaryEmail: userKey },
});
/** The Groups Settings API client the real gateway builds. */
const settingsApi = {
  patch: jest.fn<any>(),
  get: jest.fn<any>(),
};
jest.unstable_mockModule('googleapis', () => ({
  google: { groupssettings: () => ({ groups: settingsApi }), admin: () => ({ users: { get: directoryGet } }) },
}));
jest.unstable_mockModule('google-auth-library', () => ({ JWT: class {} }));

import type { GoogleAccount } from '../lib/vendor-account.js';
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
  whoCanViewGroup: 'ALL_MEMBERS_CAN_VIEW',
  whoCanViewMembership: 'ALL_MEMBERS_CAN_VIEW',
  messageModerationLevel: 'MODERATE_NONE',
  spamModerationLevel: 'ALLOW',
};
const allApplied = Object.entries(QUIET).map(([field, value]) => ({ field, value, status: 'applied' }));
/** The description the step gives its own group on the old address. */
const DESC = 'Keeps mail to todd@example.net arriving after the account was offboarded.';
/** This step's earlier log records for the account, newest first (what releaseRecord reads). */
let records: Array<{ status: string; details: Record<string, unknown> }> = [];
/** The account of the run: the one linked to the person, at the address Google gave. */
const accountAt = (primaryEmail: string) => ({ id: GOOGLE_ID, primaryEmail }) as GoogleAccount;
const account = accountAt('todd@example.net');
const localUser = { id: PERSON, email: 'todd@example.net', google_workspace_id: GOOGLE_ID };
const baseConfig: any = {
  person_id: PERSON,
  person_email: 'todd@example.net',
  email_action: 'forward_user',
  email_forward_address: 'mike@example.com',
  email_release_address: true,
  email_release_prefix: 'deprovisioned',
  email_release_group_enabled: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  records = [];
  atGoogle = OLD;
  mockQuery.mockImplementation(async (text: string) => {
    if (String(text).includes('FROM user_lifecycle_logs')) return { rows: records, rowCount: records.length };
    if (String(text).includes('SELECT external_id FROM platform_accounts')) return { rows: [{ external_id: GOOGLE_ID }], rowCount: 1 };
    // The person store: the person being changed, and the platform account row.
    if (String(text).startsWith('SELECT * FROM people WHERE id = $1')) return { rows: [{ id: PERSON, organization_id: ORG, email: OLD }], rowCount: 1 };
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
  gws.groupExists.mockResolvedValue(false);
  gws.readGroup.mockReset();
  gws.readGroup.mockResolvedValue({ exists: false });
  settingsApi.patch.mockReset();
  settingsApi.patch.mockResolvedValue({ data: {} });
  settingsApi.get.mockReset();
  settingsApi.get.mockResolvedValue({ data: { ...QUIET } });
  jest.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any) => { fn(); return 0 as any; }) as any);
});

describe('releaseAddress', () => {
  it('renames, drops the alias, creates the group with the forwarding target, moves the Helios row', async () => {
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, baseConfig, account);
    expect(r).toEqual({
      success: true, google_workspace_id: GOOGLE_ID, old_email: 'todd@example.net', new_email: 'deprovisioned.todd@example.net', group_email: 'todd@example.net', group_member: 'mike@example.com',
      renamed: true, group_name: 'todd (offboarded)', group_created: true, group_settings: allApplied, group_member_added: true, address_free: true,
      recordId: 'rec-1',
    });
    // The step's record is written as soon as Google accepts the rename.
    const logs = await import('../services/lifecycle-log.service.js');
    expect(logs.lifecycleLogService.createLog).toHaveBeenCalledWith(ORG, expect.objectContaining({
      actionStep: 'release_address', status: 'pending',
      details: expect.objectContaining({ google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, renamed: true }),
    }));
    expect((logs.lifecycleLogService.createLog as any).mock.invocationCallOrder[0])
      .toBeLessThan(mockQuery.mock.invocationCallOrder[mockQuery.mock.calls.findIndex((c) => String(c[0]).startsWith('UPDATE people SET email'))]);
    expect(gws.renameUserPrimaryEmail).toHaveBeenCalledWith(ORG, GOOGLE_ID, 'deprovisioned.todd@example.net');
    expect(gws.deleteUserAlias).toHaveBeenCalledWith(ORG, GOOGLE_ID, 'todd@example.net');
    // No name on record: the old address's local part stands in for it.
    expect(gws.createGroup).toHaveBeenCalledWith(ORG, 'todd@example.net', 'todd (offboarded)', DESC);
    expect(gws.addGroupMember).toHaveBeenCalledWith(ORG, 'todd@example.net', 'mike@example.com');
    const rowMove = mockQuery.mock.calls.find((c) => String(c[0]).startsWith('UPDATE people SET email = $2'));
    expect(rowMove?.[1]).toEqual([PERSON, 'deprovisioned.todd@example.net']);
    const link = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO platform_accounts'));
    expect(link?.[1]).toEqual(expect.arrayContaining([ORG, 'google_workspace', GOOGLE_ID, PERSON, 'deprovisioned.todd@example.net']));
  });

  it('skips the group when disabled, still renames and frees the address', async () => {
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, { ...baseConfig, email_release_group_enabled: false }, account);
    expect(r.success).toBe(true);
    expect(r.group_email).toBeNull();
    expect(gws.createGroup).not.toHaveBeenCalled();
  });

  it('fails cleanly when Google refuses the rename; nothing else is attempted', async () => {
    gws.renameUserPrimaryEmail.mockResolvedValue({ success: false, error: 'Invalid Input: primary_user_email' });
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/Rename refused/);
    expect(gws.deleteUserAlias).not.toHaveBeenCalled();
    expect(gws.createGroup).not.toHaveBeenCalled();
  });

  it('a group of its own that already exists is reused when Google can read it; it is not reported as created', async () => {
    gws.createGroup.mockResolvedValue({ success: false, error: 'Entity already exists.' });
    gws.readGroup.mockResolvedValue({ exists: true, description: DESC });
    const svc = userOffboardingService;
    const r = await svc.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(true);
    expect(r.group_created).toBe(false);
    expect(gws.addGroupMember).toHaveBeenCalledTimes(1);
  });

  it('a different group answering "already exists" is left untouched and the step fails', async () => {
    gws.createGroup.mockResolvedValue({ success: false, error: 'Entity already exists.' });
    gws.readGroup.mockResolvedValue({ exists: true, description: 'Sales enquiries' });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(false);
    expect(r.error).toContain('A different group already uses todd@example.net');
    expect(gws.addGroupMember).not.toHaveBeenCalled();
    expect(settingsApi.patch).not.toHaveBeenCalled();
  });

  // Real tenant, 2026-12-01: right after the rename Google answers "Entity
  // already exists" for the old address while no group exists yet.
  it('"already exists" with no group behind it is not success: it retries, then says what is broken', async () => {
    gws.createGroup.mockResolvedValue({ success: false, error: 'Entity already exists.' });
    gws.readGroup.mockResolvedValue({ exists: false });
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig }, account);
    expect(r.success).toBe(false);
    expect(gws.createGroup.mock.calls.length).toBeGreaterThan(1);
    expect(gws.addGroupMember).not.toHaveBeenCalled();
    expect(r.error).toContain('mail to todd@example.net is not delivered');
    expect(r.new_email).toBe('deprovisioned.todd@example.net');
  });

  it('records the new address as soon as the rename is accepted, even if a later step fails', async () => {
    // Real tenant, 2026-12-01: the suspend then used the old address and left the account active.
    gws.createGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig }, account);
    expect(r.success).toBe(false);
    expect(r.new_email).toBe('deprovisioned.todd@example.net');
    const rowMove = mockQuery.mock.calls.find((c) => String(c[0]).startsWith('UPDATE people SET email = $2'));
    expect(rowMove?.[1]).toEqual([PERSON, 'deprovisioned.todd@example.net']);
    const link = mockQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO platform_accounts'));
    expect(link?.[1]).toEqual(expect.arrayContaining([ORG, 'google_workspace', GOOGLE_ID, PERSON, 'deprovisioned.todd@example.net']));
  });

  it('a group that is created recovers from a late "already exists" on retry', async () => {
    gws.createGroup
      .mockResolvedValueOnce({ success: false, error: 'Entity already exists.' })
      .mockResolvedValueOnce({ success: true });
    gws.readGroup.mockResolvedValue({ exists: false });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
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
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(true);
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(1);
    expect(gws.deleteUserAlias).toHaveBeenCalledWith(ORG, GOOGLE_ID, OLD);
    expect(order(gws.deleteUserAlias)[0]).toBeLessThan(order(gws.getUserRaw)[0]);
    expect(order(gws.deleteUserAlias)[0]).toBeLessThan(order(gws.createGroup)[0]);
  });

  it('a read that does not show the rename yet is not proof the address is free', async () => {
    gws.getUserRaw
      .mockResolvedValueOnce(read.beforeRename)
      .mockResolvedValueOnce(read.beforeRename)
      .mockResolvedValueOnce(read.aliasListed)
      .mockResolvedValue(read.aliasGone);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r).toMatchObject({ success: true, address_free: true });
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
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r).toMatchObject({ success: true, address_free: true });
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(2);
    expect(order(gws.createGroup)[0]).toBeGreaterThan(order(gws.deleteUserAlias)[1]);
  });

  it('"not found" with the alias gone needs no second delete', async () => {
    gws.deleteUserAlias.mockResolvedValue({ success: false, error: 'Resource Not Found: alias' });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r).toMatchObject({ success: true, address_free: true });
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(1);
  });

  it('a refused delete is retried; a read that shows the rename and no alias ends the retries', async () => {
    gws.deleteUserAlias.mockResolvedValue({ success: false, error: 'Backend Error' });
    gws.getUserRaw.mockResolvedValueOnce(read.aliasListed).mockResolvedValue(read.aliasGone);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r).toMatchObject({ success: true, address_free: true });
    // Sent, refused, read (still listed), sent again, refused, read (gone).
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(2);
  });

  it('a delete Google keeps refusing fails the step with Google\'s reason; no group is tried', async () => {
    gws.deleteUserAlias.mockResolvedValue({ success: false, error: 'Invalid Input' });
    gws.getUserRaw.mockResolvedValue(read.aliasListed);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(false);
    expect(r.error).toBe('Old address is still an alias of the renamed account (Invalid Input)');
    expect(r.new_email).toBe(NEW);
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(12);
    expect(gws.createGroup).not.toHaveBeenCalled();
  });

  it('the wait is bounded, and the result says when the address was still listed at its end', async () => {
    gws.getUserRaw.mockResolvedValue(read.aliasListed);
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig, email_release_group_enabled: false }, account);
    expect(r).toMatchObject({ success: true, address_free: false, group_email: null });
    expect(gws.getUserRaw).toHaveBeenCalledTimes(24);
    // An accepted delete is not sent again while reads catch up.
    expect(gws.deleteUserAlias).toHaveBeenCalledTimes(1);
  });

  it('a group created on the old address shows the address was free, whatever the reads said', async () => {
    gws.getUserRaw.mockResolvedValue(read.aliasListed);
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r).toMatchObject({ success: true, address_free: true, group_email: OLD });
  });
});

describe('releaseAddress: the group\'s name', () => {
  const withName = () => mockQuery.mockImplementation(async (text: string) => {
    if (String(text).includes('FROM person_directory')) return { rows: [{ first_name: 'Todd', last_name: 'Example' }], rowCount: 1 };
    if (String(text).includes('FROM gw_credentials')) return { rows: [{ service_account_key: { client_email: 'sa', private_key: 'k' }, admin_email: 'admin@example.net' }], rowCount: 1 };
    if (String(text).startsWith('SELECT * FROM people WHERE id = $1')) return { rows: [{ id: PERSON, organization_id: ORG, email: OLD }], rowCount: 1 };
    if (String(text).includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-1' }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  });

  it('defaults to "<name> (offboarded)" with the person\'s name', async () => {
    withName();
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.group_name).toBe('Todd Example (offboarded)');
    expect(gws.createGroup).toHaveBeenCalledWith(ORG, OLD, 'Todd Example (offboarded)', expect.any(String));
  });

  it('uses the template\'s pattern', async () => {
    withName();
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig, email_release_group_name: 'Mail for {{first_name}} {{last_name}}' }, account);
    expect(r.group_name).toBe('Mail for Todd Example');
  });
});

describe('releaseAddress: the group\'s settings', () => {
  it('applies the quiet mail-catcher settings through Groups Settings and reads them back', async () => {
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(settingsApi.patch).toHaveBeenCalledWith({ groupUniqueId: OLD, requestBody: QUIET });
    expect(settingsApi.get).toHaveBeenCalledWith(expect.objectContaining({ groupUniqueId: OLD }));
    expect(r.group_settings).toEqual(allApplied);
  });

  it('a refused settings call does not fail the step; each setting says why', async () => {
    settingsApi.patch.mockRejectedValue({ response: { status: 403, data: { error: { message: 'Not Authorized to access this resource/api' } } } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(true);
    expect(r.group_member_added).toBe(true);
    expect(r.group_settings).toHaveLength(8);
    for (const o of r.group_settings!) {
      expect(o.status).toBe('not_applied');
      expect(o.reason).toContain('Not Authorized to access this resource/api');
    }
  });

  it('a setting Google holds differently is reported as not applied, the rest as applied', async () => {
    settingsApi.get.mockResolvedValue({ data: { ...QUIET, includeInGlobalAddressList: 'true' } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(true);
    const gal = r.group_settings!.find((o) => o.field === 'includeInGlobalAddressList');
    expect(gal).toMatchObject({ status: 'not_applied', reason: 'Google holds true after the change.' });
    expect(r.group_settings!.filter((o) => o.status === 'applied')).toHaveLength(7);
  });

  it('settings Google accepted but that could not be read back are unconfirmed, not applied', async () => {
    settingsApi.get.mockRejectedValue({ response: { status: 400, data: { error: { message: 'Bad Request' } } } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.group_settings!.every((o) => o.status === 'unconfirmed')).toBe(true);
  });

  it('a group created a moment ago that answers 404 is retried, then configured', async () => {
    settingsApi.patch
      .mockRejectedValueOnce({ response: { status: 404, data: { error: { message: 'Resource Not Found: groupUniqueId' } } } })
      .mockResolvedValue({ data: {} });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(settingsApi.patch).toHaveBeenCalledTimes(2);
    expect(r.group_settings).toEqual(allApplied);
  });

  it('nothing is sent to Groups Settings when the group option is off', async () => {
    const r = await userOffboardingService.releaseAddress(ORG, { ...baseConfig, email_release_group_enabled: false }, account);
    expect(settingsApi.patch).not.toHaveBeenCalled();
    expect(r.group_settings).toBeUndefined();
  });

  it('a group that could not be created gets no settings call', async () => {
    gws.createGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(settingsApi.patch).not.toHaveBeenCalled();
  });
});

describe('executeOffboarding: what the admin sees about the group\'s settings', () => {
  const svcClass = (userOffboardingService as any).constructor;

  it('says each setting in plain words with what it means, Google\'s reason last', () => {
    const problems: string[] = svcClass.groupSettingsProblems(OLD, [
      { field: 'whoCanPostMessage', value: 'ANYONE_CAN_POST', status: 'not_applied', reason: 'Google holds ALL_IN_DOMAIN_CAN_POST after the change.' },
      { field: 'includeInGlobalAddressList', value: 'false', status: 'applied' },
      { field: 'whoCanJoin', value: 'INVITED_CAN_JOIN', status: 'unconfirmed', reason: 'Could not read the group settings back: Bad Request' },
    ]);
    expect(problems).toEqual([
      `The group on ${OLD} was not set to "Who can post: Anyone on the web". Mail from outside the organization to the old address may bounce. The usual cause is the organization's sharing setting for groups (Admin console > Apps > Google Workspace > Groups for Business). Google: Google holds ALL_IN_DOMAIN_CAN_POST after the change.`,
      `The group on ${OLD} was sent "Who can join group: Invited users only" but Helios could not check that it took. People may be able to join the group on their own and receive its mail. Google: Could not read the group settings back: Bad Request`,
    ]);
    expect(svcClass.groupSettingsProblems(OLD, allApplied)).toEqual([]);
    expect(svcClass.groupSettingsProblems(null, undefined)).toEqual([]);
  });

  it('settings refused for one reason (the optional scope, say) make one line, not one per setting', () => {
    const reason = 'Could not apply the group settings: the Groups Settings scope is not authorised for this workspace.';
    const problems: string[] = svcClass.groupSettingsProblems(OLD, Object.entries(QUIET).map(([field, value]) => ({ field, value, status: 'not_applied', reason })));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^The group on todd@example\.net was not set to "Who can post: Anyone on the web", "Include in the global address list: Off", /);
    expect(problems[0]).toContain("so it keeps Google's defaults for them.");
    expect(problems[0]).toContain('Mail from outside the organization to the old address may bounce.');
    // The settings that can lose mail say so in the shared sentence too.
    expect(problems[0]).toContain('Messages Google suspects of spam may be held for a moderator; nobody moderates this group, so they would not be seen.');
    expect(problems[0]).not.toContain('People may be able to join');
    expect(problems[0].endsWith(`Google: ${reason}`)).toBe(true);
  });

  it('moderation: Google keeping its own value is told in plain words, one line each', async () => {
    settingsApi.get.mockResolvedValue({ data: { ...QUIET, messageModerationLevel: 'MODERATE_NON_MEMBERS', spamModerationLevel: 'MODERATE' } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(true);
    expect(svcClass.groupSettingsProblems(OLD, r.group_settings)).toEqual([
      `The group on ${OLD} was not set to "Message moderation: No moderation". Messages may be held for a moderator; nobody moderates this group, so they would not be seen. Google: Google holds MODERATE_NON_MEMBERS after the change.`,
      `The group on ${OLD} was not set to "Spam message handling: Post suspicious messages to the group". Messages Google suspects of spam may be held for a moderator; nobody moderates this group, so they would not be seen. Google: Google holds MODERATE after the change.`,
    ]);
  });
});

describe('executeOffboarding: a group setting that did not apply', () => {
  const runConfig: any = {
    person_id: PERSON,
    person_email: OLD,
    drive_action: 'keep',
    email_action: 'keep',
    account_action: 'keep_active',
    license_action: 'keep',
    email_release_address: true,
    email_release_prefix: 'deprovisioned',
    email_release_group_enabled: true,
    email_forward_address: 'mike@example.com',
  };

  it('is listed for the admin, and the run and the step still succeed', async () => {
    const policy = await import('../services/org-policy.service.js');
    (policy.orgPolicyService.resolveLocalUser as any).mockResolvedValue(localUser);
    settingsApi.get.mockResolvedValue({ data: { ...QUIET, whoCanJoin: 'ALL_IN_DOMAIN_CAN_JOIN' } });
    const result = await userOffboardingService.executeOffboarding(ORG, { ...runConfig });
    expect(result.stepsCompleted).toContain('release_address');
    expect(result.stepsFailed).not.toContain('release_address');
    expect(result.success).toBe(true);
    const line = `The group on ${OLD} was not set to "Who can join group: Invited users only". People may be able to join the group on their own and receive its mail. Google: Google holds ALL_IN_DOMAIN_CAN_JOIN after the change.`;
    expect(result.errors).toEqual([line]);
    // The timeline shows the step as a warning with the same sentence: the
    // record written at the rename is settled, no second row is written.
    const logs = await import('../services/lifecycle-log.service.js');
    expect((logs.lifecycleLogService.logSuccess as any).mock.calls.find((c: any[]) => c[2] === 'release_address')).toBeUndefined();
    expect(logs.lifecycleLogService.logWarning).not.toHaveBeenCalled();
    const settled = (logs.lifecycleLogService.updateLog as any).mock.calls;
    expect(settled).toHaveLength(1);
    expect(settled[0][1]).toBe('rec-1');
    expect(settled[0][2]).toMatchObject({ status: 'warning', errorMessage: line });
    expect(settled[0][2].details.recordId).toBeUndefined();
    expect(settled[0][2].details.group_settings).toEqual(expect.arrayContaining([
      { field: 'whoCanJoin', value: 'INVITED_CAN_JOIN', status: 'not_applied', reason: 'Google holds ALL_IN_DOMAIN_CAN_JOIN after the change.' },
    ]));
  });

  it('a failed step logs the account id and both addresses: the record a later run resumes from', async () => {
    const policy = await import('../services/org-policy.service.js');
    (policy.orgPolicyService.resolveLocalUser as any).mockResolvedValue(localUser);
    gws.createGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    const result = await userOffboardingService.executeOffboarding(ORG, { ...runConfig });
    expect(result.stepsFailed).toContain('release_address');
    const logs = await import('../services/lifecycle-log.service.js');
    expect(logs.lifecycleLogService.logFailure).not.toHaveBeenCalledWith(ORG, 'offboard', 'release_address', expect.anything(), expect.anything());
    const settled = (logs.lifecycleLogService.updateLog as any).mock.calls[0];
    expect(settled[1]).toBe('rec-1');
    expect(settled[2]).toMatchObject({ status: 'failed', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, renamed: true } });
  });

  it('a group the template asks for but an earlier finished release did not make is a "not done" line, not a failure', async () => {
    const policy = await import('../services/org-policy.service.js');
    (policy.orgPolicyService.resolveLocalUser as any).mockResolvedValue({ ...localUser, email: NEW });
    atGoogle = NEW;
    records = [{ status: 'success', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, group_email: null } }];
    const result = await userOffboardingService.executeOffboarding(ORG, { ...runConfig, person_email: NEW });
    expect(result.stepsCompleted).toContain('release_address');
    expect(result.success).toBe(true);
    expect(result.errors).toEqual([`${OLD} was released earlier without a group, so no group was made on it now. Create one in Google if mail to that address should still arrive.`]);
    const logs = await import('../services/lifecycle-log.service.js');
    const warned = (logs.lifecycleLogService.logWarning as any).mock.calls.find((c: any[]) => c[2] === 'release_address');
    expect(warned[3]).toBe(result.errors[0]);
    expect(gws.createGroup).not.toHaveBeenCalled();
  });

  it('adds nothing to the run\'s errors when every setting applied', async () => {
    const policy = await import('../services/org-policy.service.js');
    (policy.orgPolicyService.resolveLocalUser as any).mockResolvedValue(localUser);
    const result = await userOffboardingService.executeOffboarding(ORG, { ...runConfig });
    expect(result.stepsCompleted).toContain('release_address');
    expect(result.errors).toEqual([]);
    const logs = await import('../services/lifecycle-log.service.js');
    expect((logs.lifecycleLogService.updateLog as any).mock.calls).toEqual([[ORG, 'rec-1', expect.objectContaining({ status: 'success', errorMessage: null })]]);
    expect(logs.lifecycleLogService.logWarning).not.toHaveBeenCalled();
  });
});

describe('releaseAddress: settings come after the member', () => {
  const order = (m: { mock: { invocationCallOrder: number[] } }) => m.mock.invocationCallOrder;

  it('applies the settings after the member add has finished', async () => {
    await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(order(settingsApi.patch)[0]).toBeGreaterThan(order(gws.addGroupMember)[0]);
  });

  it('applies them even when the member could not be added, and the step fails with both told', async () => {
    gws.addGroupMember.mockResolvedValue({ success: false, error: 'Invalid Input: memberKey' });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(false);
    expect(r.group_member_added).toBe(false);
    expect(r.group_settings).toEqual(allApplied);
    expect(r.error).toContain('mike@example.com could not be added');
  });

  it('gives a just-created group about a minute of "not found" before calling a setting not applied', async () => {
    const notFound = { response: { status: 404, data: { error: { message: 'Resource Not Found: groupUniqueId' } } } };
    settingsApi.patch.mockRejectedValueOnce(notFound).mockRejectedValueOnce(notFound).mockRejectedValueOnce(notFound).mockRejectedValueOnce(notFound).mockResolvedValue({ data: {} });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(settingsApi.patch).toHaveBeenCalledTimes(5);
    expect(r.group_settings).toEqual(allApplied);
  });
});

describe('releaseAddress: the group name keeps out characters Google refuses', () => {
  it('refuses them in the template\'s pattern', async () => {
    const { releaseGroupNameForStorage, ReleaseGroupNameError } = await import('../lib/released-address-group-name.js');
    for (const bad of ['{{full_name}} <old>', 'a=b', 'x > y']) {
      expect(() => releaseGroupNameForStorage(bad)).toThrow(ReleaseGroupNameError);
    }
    expect(releaseGroupNameForStorage('{{full_name}} (offboarded)')).toBe('{{full_name}} (offboarded)');
  });

  it('drops =, < and > from a filled name', async () => {
    mockQuery.mockImplementation(async (text: string) => {
      if (String(text).includes('FROM person_directory')) return { rows: [{ first_name: 'Todd <IT>', last_name: 'Ex=ample' }], rowCount: 1 };
      if (String(text).includes('FROM gw_credentials')) return { rows: [{ service_account_key: { client_email: 'sa', private_key: 'k' }, admin_email: 'admin@example.net' }], rowCount: 1 };
      if (String(text).startsWith('SELECT * FROM people WHERE id = $1')) return { rows: [{ id: PERSON, organization_id: ORG, email: OLD }], rowCount: 1 };
      if (String(text).includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-1' }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.group_name).toBe('Todd IT Example (offboarded)');
    expect(gws.createGroup).toHaveBeenCalledWith(ORG, OLD, 'Todd IT Example (offboarded)', expect.any(String));
  });
});

// Whether an earlier run released the account is read from this step's own
// log records, never from the shape of the address (a person's own address
// may start with the prefix).
describe('releaseAddress: a second run decides from its own record', () => {
  const rerun = { ...baseConfig, person_email: NEW };
  const renamedAccount = accountAt(NEW);
  const failedAfterRename = (extra: Record<string, unknown> = {}) =>
    ({ status: 'failed', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, renamed: true, ...extra } });
  const nothingTouched = () => {
    expect(gws.renameUserPrimaryEmail).not.toHaveBeenCalled();
    expect(gws.deleteUserAlias).not.toHaveBeenCalled();
    expect(gws.createGroup).not.toHaveBeenCalled();
    expect(gws.addGroupMember).not.toHaveBeenCalled();
    expect(settingsApi.patch).not.toHaveBeenCalled();
  };

  it('a person whose own address starts with the prefix is renamed normally; the group at the stripped address is not touched', async () => {
    gws.readGroup.mockImplementation(async (_org: string, email: string) =>
      email === 'sales@example.net' ? { exists: true, description: 'Sales enquiries' } : { exists: false });
    const r = await userOffboardingService.releaseAddress(ORG,
      { ...baseConfig, person_email: 'team.sales@example.net', email_release_prefix: 'team' },
      accountAt('team.sales@example.net'));
    expect(r).toMatchObject({ success: true, renamed: true, old_email: 'team.sales@example.net', new_email: 'team.team.sales@example.net', group_email: 'team.sales@example.net' });
    expect(gws.renameUserPrimaryEmail).toHaveBeenCalledWith(ORG, GOOGLE_ID, 'team.team.sales@example.net');
    for (const m of [gws.createGroup, gws.addGroupMember, gws.deleteUserAlias, gws.readGroup]) {
      expect(m.mock.calls.every((c: any[]) => c[1] !== 'sales@example.net' && c[2] !== 'sales@example.net')).toBe(true);
    }
    expect(settingsApi.patch).toHaveBeenCalledWith({ groupUniqueId: 'team.sales@example.net', requestBody: QUIET });
    expect(settingsApi.patch).toHaveBeenCalledTimes(1);
  });

  it('the newest record is a release that stopped part way at another address: nothing is touched and the step fails', async () => {
    records = [
      { status: 'pending', details: { google_workspace_id: GOOGLE_ID, old_email: 'pat@example.net', new_email: 'deprovisioned.pat@example.net', renamed: true } },
      { status: 'success', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: 'left.todd@example.net', group_email: OLD } },
    ];
    gws.readGroup.mockResolvedValue({ exists: true, description: DESC });
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r.success).toBe(false);
    expect(r.error).toContain('Helios changed nothing');
    expect(r.error).toContain('rename the account back to deprovisioned.pat@example.net in Google and run this step again');
    expect(r.error).toContain('and pat@example.net may still have no group');
    nothingTouched();
    expect(gws.readGroup).not.toHaveBeenCalled();
  });

  it('after a finished release nothing is touched, even if the group was since deleted or replaced', async () => {
    for (const status of ['success', 'warning']) {
      for (const there of [{ exists: false }, { exists: true, description: 'Another team' }, { exists: true, description: DESC }]) {
        jest.clearAllMocks();
        records = [{ status, details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, group_email: OLD, group_member_added: true } }];
        gws.readGroup.mockResolvedValue(there);
        const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
        expect(r).toMatchObject({ success: true, already_released: true, renamed: false, old_email: OLD, new_email: NEW, group_email: OLD });
        nothingTouched();
        expect(gws.readGroup).not.toHaveBeenCalled();
      }
    }
  });

  it('released, renamed back (a re-hire), offboarded again: released normally, with a new record', async () => {
    records = [{ status: 'success', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, group_email: OLD, group_member_added: true } }];
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r).toMatchObject({ success: true, renamed: true, old_email: OLD, new_email: NEW, group_created: true, recordId: 'rec-1' });
    expect(gws.renameUserPrimaryEmail).toHaveBeenCalledWith(ORG, GOOGLE_ID, NEW);
    const logs = await import('../services/lifecycle-log.service.js');
    expect(logs.lifecycleLogService.createLog).toHaveBeenCalledWith(ORG, expect.objectContaining({ status: 'pending' }));
  });

  it('a re-hire whose old address now holds a group it did not make: renamed, the group left alone, the step fails', async () => {
    records = [{ status: 'success', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, group_email: OLD } }];
    gws.createGroup.mockResolvedValue({ success: false, error: 'Entity already exists.' });
    gws.readGroup.mockResolvedValue({ exists: true, description: 'Sales enquiries' });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r.success).toBe(false);
    expect(r.error).toContain('A different group already uses');
    expect(gws.addGroupMember).not.toHaveBeenCalled();
    expect(settingsApi.patch).not.toHaveBeenCalled();
  });

  it('the process stopped right after the rename (only the pending record): resumes, no second rename', async () => {
    records = [{ status: 'pending', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, renamed: true, phase: 'renamed' } }];
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r).toMatchObject({ success: true, renamed: false, old_email: OLD, new_email: NEW, group_created: true, group_member_added: true });
    expect(gws.renameUserPrimaryEmail).not.toHaveBeenCalled();
    const logs = await import('../services/lifecycle-log.service.js');
    expect(logs.lifecycleLogService.createLog).not.toHaveBeenCalled();
  });

  for (const [what, match] of [
    ['the person row', 'UPDATE people SET email'],
    ['the platform account', 'INSERT INTO platform_accounts'],
    ['the sync cache', 'UPDATE gw_synced_users'],
  ] as const) {
    it(`a throw while moving ${what} to the new address still leaves a usable record`, async () => {
      const inner = mockQuery.getMockImplementation()!;
      mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
        if (String(text).includes(match)) throw new Error(`write failed: ${what}`);
        return inner(text, params);
      });
      const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
      expect(r).toMatchObject({ success: false, google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, renamed: true, recordId: 'rec-1', error: `write failed: ${what}` });
      const logs = await import('../services/lifecycle-log.service.js');
      expect(logs.lifecycleLogService.createLog).toHaveBeenCalledWith(ORG, expect.objectContaining({
        status: 'pending', details: expect.objectContaining({ google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW }),
      }));
    });
  }

  it('a finished release without a group, then a template that asks for one: no group made, the admin is told', async () => {
    records = [{ status: 'success', details: { google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, group_email: null } }];
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r).toMatchObject({ success: true, already_released: true });
    expect(r.note).toContain(`${OLD} was released earlier without a group, so no group was made on it now`);
    nothingTouched();
    // With the group off as well, there is nothing to say.
    const quiet = await userOffboardingService.releaseAddress(ORG, { ...rerun, email_release_group_enabled: false }, renamedAccount);
    expect(quiet.note).toBeUndefined();
  });

  it('after the group could not be created: finishes from the record (old address from the record, no rename)', async () => {
    records = [failedAfterRename()];
    gws.deleteUserAlias.mockResolvedValue({ success: false, error: 'Resource Not Found: alias' });
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r).toMatchObject({ success: true, old_email: OLD, new_email: NEW, renamed: false, group_email: OLD, group_created: true, group_member_added: true, group_settings: allApplied });
    expect(gws.renameUserPrimaryEmail).not.toHaveBeenCalled();
    expect(gws.createGroup).toHaveBeenCalledWith(ORG, OLD, 'todd (offboarded)', DESC);
    expect(gws.addGroupMember).toHaveBeenCalledWith(ORG, OLD, 'mike@example.com');
    expect(mockQuery.mock.calls.some((c) => String(c[0]).startsWith('UPDATE people SET email'))).toBe(false);
  });

  it('takes the old address from the record even if the template\'s prefix changed since', async () => {
    records = [failedAfterRename()];
    const r = await userOffboardingService.releaseAddress(ORG, { ...rerun, email_release_prefix: 'left' }, renamedAccount);
    expect(r).toMatchObject({ success: true, old_email: OLD, new_email: NEW, renamed: false });
    expect(gws.renameUserPrimaryEmail).not.toHaveBeenCalled();
  });

  it('after the member could not be added: keeps its own group, adds the member, applies the settings', async () => {
    records = [failedAfterRename({ group_email: OLD, group_created: true, group_member_added: false })];
    gws.readGroup.mockResolvedValue({ exists: true, description: DESC });
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r).toMatchObject({ success: true, renamed: false, group_created: false, group_member_added: true, group_settings: allApplied });
    expect(gws.createGroup).not.toHaveBeenCalled();
    expect(gws.deleteUserAlias).not.toHaveBeenCalled();
    expect(gws.addGroupMember).toHaveBeenCalledTimes(1);
  });

  it('an existing group with another description is left untouched, and the step fails', async () => {
    records = [failedAfterRename()];
    gws.readGroup.mockResolvedValue({ exists: true, description: 'Sales enquiries' });
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r.success).toBe(false);
    expect(r.error).toContain('A different group already uses todd@example.net');
    nothingTouched();
  });

  it('a group the admin made by hand (after the failure message) is left untouched, and the step fails', async () => {
    records = [failedAfterRename()];
    gws.readGroup.mockResolvedValue({ exists: true, description: '' });
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r.success).toBe(false);
    expect(r.error).toContain('A different group already uses');
    nothingTouched();
  });

  it('when Google cannot say whether the group is there, a group that turns out to be its own is not reported as created', async () => {
    records = [failedAfterRename()];
    gws.readGroup.mockResolvedValueOnce(null).mockResolvedValue({ exists: true, description: DESC });
    gws.createGroup.mockResolvedValue({ success: false, error: 'Entity already exists.' });
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r).toMatchObject({ success: true, group_created: false, group_member_added: true });
  });

  it('never reports success while the group is still missing', async () => {
    records = [failedAfterRename()];
    gws.createGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
    const r = await userOffboardingService.releaseAddress(ORG, rerun, renamedAccount);
    expect(r.success).toBe(false);
    expect(r.error).toContain('no group could be created');
  });

  it('an error thrown after the rename still returns the addresses, so the log record lets a later run carry on', async () => {
    gws.addGroupMember.mockRejectedValue(new Error('socket hang up'));
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(r).toMatchObject({ success: false, google_workspace_id: GOOGLE_ID, old_email: OLD, new_email: NEW, renamed: true, error: 'socket hang up' });
  });
});

describe('releaseAddress: settings read-back after a successful write', () => {
  it('uses the short retry schedule (3 retries), not the long one kept for the write', async () => {
    settingsApi.get.mockRejectedValue({ response: { status: 404, data: { error: { message: 'Resource Not Found: groupUniqueId' } } } });
    const r = await userOffboardingService.releaseAddress(ORG, baseConfig, account);
    expect(settingsApi.patch).toHaveBeenCalledTimes(1);
    expect(settingsApi.get).toHaveBeenCalledTimes(4);
    expect(r.group_settings!.every((o) => o.status === 'unconfirmed')).toBe(true);
  });
});

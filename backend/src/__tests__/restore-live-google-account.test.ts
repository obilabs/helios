/**
 * Restoring a person whose Google account was never deleted.
 *
 * A person can be deleted in Helios while Google keeps the account: deleted
 * with "keep" or "suspend", or marked deleted by an earlier build's sync when
 * Google's list lagged. Restore asked Google to undelete, Google answered that
 * there is no deleted account, and Helios read that as "past the 20-day
 * window": it refused with a reason that was not true and left the person
 * deleted, with no way back in the UI.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = 'org-1';
type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({ PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) } }));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) } }));
const gws = {
  undeleteUser: jest.fn<any>(),
  findLiveAccount: jest.fn<any>(),
  // The account at an id, as Google holds it: its primary address is the person's.
  readAccount: jest.fn<any>(async (_org: string, id: string) => ({
    ok: true, account: { id, primaryEmail: EMAIL }, addresses: [EMAIL], displayName: 'Pat',
  })),
  getUserByGoogleId: jest.fn<any>(async () => ({ suspended: false, orgUnitPath: '/' })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws, GoogleWorkspaceService: class {} }));
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: {}, chooseUpnDomain: jest.fn(() => 'example.net') }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackUserChange: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit'), logRequired: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
const snapshots = {
  capture: jest.fn<any>(async () => ({ success: true, snapshot: { id: 's' } })),
  latest: jest.fn<any>(async (): Promise<unknown> => null),
  /** The one from before the offboarding: not the newest. */
  beforeDeparture: jest.fn<any>(async (_org: string, newest: object) => ({ ...newest, id: 'snap-before' })),
  endDeparture: jest.fn<any>(async (): Promise<void> => undefined),
  recreate: jest.fn<any>(),
  list: jest.fn<any>(async (): Promise<unknown[]> => []),
};
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({ userSnapshotService: snapshots }));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

const PERSON = '10000000-0000-4000-8000-000000000001';
const EMAIL = 'pat@example.com';
/** Google's answer to users.undelete for an account that is not deleted. */
const NOTHING_TO_UNDELETE = { success: false, error: 'No deleted user to undelete', pastWindow: true };

/** otherHolder: another Helios person already linked to the Google id being relinked to. */
function primeDb(opts: { otherHolder?: boolean; heliosOrgUnit?: string | null } = {}): void {
  const heliosOrgUnit = 'heliosOrgUnit' in opts ? opts.heliosOrgUnit : '/Staff';
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('SELECT pd.id, pd.email, pd.status, pd.organizational_unit, pd.deleted_at')) {
      return { rows: [{ id: PERSON, email: EMAIL, status: 'deleted', google_workspace_id: '100001', organizational_unit: heliosOrgUnit, deleted_at: new Date(Date.now() - 3 * 86400000).toISOString() }] };
    }
    if (text.includes('google_workspace_id = $2 AND id <> $3')) return { rows: opts.otherHolder ? [{ id: '10000000-0000-4000-8000-000000000002' }] : [] };
    if (text.includes('SELECT external_id FROM platform_accounts')) return { rows: [{ external_id: '100001' }] };
    if (text.includes('helios_restore_person')) return { rows: [{ done: true }], rowCount: 1 };
    if (text.includes('INSERT INTO platform_accounts')) return { rows: [{ id: 'pa-1' }], rowCount: 1 };
    // The reply: core's person item, read after the restore.
    if (text.includes('JOIN people p ON p.id = ou.id')) {
      const stamp = '2026-12-01T00:00:00.000Z';
      return { rows: [{ id: PERSON, person_type: 'staff', email: EMAIL, created_at: stamp, updated_at: stamp }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
}

/**
 * How the person was restored, if they were: core's restore ran
 * (helios_restore_person), then the Google account's state was recorded on
 * the person's platform account (a suspended one keeps them suspended).
 */
function restoredAs(): { status: unknown; isActive: unknown } | null {
  const restored = mockQuery.mock.calls.find(([t]) => String(t).includes('helios_restore_person'));
  if (!restored) return null;
  expect(restored[1]).toEqual([PERSON, 'admin-1']);
  const state = mockQuery.mock.calls.filter(([t]) => String(t).includes('INSERT INTO platform_accounts'))
    .map(([, p]) => (p as unknown[])[6]).filter((v) => v !== null).pop();
  return { status: state, isActive: state === 'active' };
}

/** The Google id the person was relinked to, if the link was changed. */
function relinkedTo(): unknown {
  const unlinked = mockQuery.mock.calls.some(([t]) => String(t).includes('UPDATE platform_accounts SET person_id = NULL'));
  const call = mockQuery.mock.calls.find(([t, p]) => String(t).includes('INSERT INTO platform_accounts') && (p as unknown[])[2] !== '100001');
  return unlinked && call ? (call[1] as unknown[])[2] : null;
}

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

const restore = (body: object = {}) => request(app()).patch(`/api/v1/organization/users/${PERSON}/restore`).send(body);

beforeEach(() => {
  jest.clearAllMocks();
  primeDb();
  gws.undeleteUser.mockResolvedValue(NOTHING_TO_UNDELETE);
  gws.findLiveAccount.mockResolvedValue({ answer: 'gone' });
  gws.getUserByGoogleId.mockResolvedValue({ suspended: false, orgUnitPath: '/' });
  snapshots.latest.mockResolvedValue(null);
});

describe('restore when Google has nothing to undelete and the account is live', () => {
  it('restores the Helios record only, and says so', async () => {
    gws.findLiveAccount.mockResolvedValue({ answer: 'present', googleId: '100001', suspended: false });
    const res = await restore();

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: PERSON, deleted_at: null });
    expect(gws.findLiveAccount).toHaveBeenCalledWith(ORG_ID, '100001', EMAIL);
    expect(restoredAs()).toEqual({ status: 'active', isActive: true });
    // Nothing is re-created, and the link is left as it is.
    expect(snapshots.recreate).not.toHaveBeenCalled();
    expect(relinkedTo()).toBeNull();
  });

  it('restores the person as suspended when Google reports the account suspended', async () => {
    gws.findLiveAccount.mockResolvedValue({ answer: 'present', googleId: '100001', suspended: true });
    const res = await restore();

    expect(res.status).toBe(200);
    expect(restoredAs()).toEqual({ status: 'suspended', isActive: false });
  });

  it('points the person at the other Google account that uses their address, when asked to', async () => {
    gws.findLiveAccount.mockResolvedValue({ answer: 'present', googleId: '100002', suspended: false });
    const res = await restore({ if_google_gone: 'link_existing' });

    expect(res.status).toBe(200);
    expect(relinkedTo()).toBe('100002');
    expect(restoredAs()).toEqual({ status: 'active', isActive: true });
  });

  it('refuses, changing nothing, when that Google account belongs to another person in Helios', async () => {
    primeDb({ otherHolder: true });
    gws.findLiveAccount.mockResolvedValue({ answer: 'present', googleId: '100002', suspended: false });
    const res = await restore();

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'google_account_linked_elsewhere',
      message: expect.stringMatching(/linked to another person in Helios\. You can restore the person without a Google Workspace account\. Nothing was changed\.$/),
      details: { choices: ['without'] },
    });
    expect(relinkedTo()).toBeNull();
    expect(restoredAs()).toBeNull();
  });

  it('does the same when Google refused the undelete for another reason but the account is live', async () => {
    gws.undeleteUser.mockResolvedValue({ success: false, error: 'Precondition is not met', pastWindow: false });
    gws.findLiveAccount.mockResolvedValue({ answer: 'present', googleId: '100001', suspended: false });
    const res = await restore();

    expect(res.status).toBe(200);
    expect(snapshots.recreate).not.toHaveBeenCalled();
    expect(restoredAs()).toEqual({ status: 'active', isActive: true });
  });
});

describe('restore when the Google account truly does not exist', () => {
  it('refuses with the real reason when there is no snapshot, and leaves the person deleted', async () => {
    const res = await restore();

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'past_restore_window',
      message: 'Google no longer has this account, deleted or active (Helios marked this person deleted 3 day(s) ago; Google keeps deleted users for 20 days), and Helios has no snapshot to make a new one from. You can restore the person without a Google Workspace account. Nothing was changed.',
      details: { past_window: true, snapshot: false },
    });
    expect(restoredAs()).toBeNull();
  });

  it('makes a new account from a snapshot when there is one and the request asks for it', async () => {
    snapshots.latest.mockResolvedValue({ id: 'snap-1', taken_at: '2026-11-20T00:00:00.000Z', primary_email: EMAIL });
    snapshots.recreate.mockResolvedValue({ success: true, googleWorkspaceId: 'g-new', restored: { groups: 2, licenses: 1 }, failures: [] });
    expect((await restore()).body.error.code).toBe('new_google_account_needed');
    expect(snapshots.recreate).not.toHaveBeenCalled();
    const res = await restore({ if_google_gone: 'new_account' });

    expect(res.status).toBe(200);
    expect(snapshots.recreate).toHaveBeenCalledWith(ORG_ID, 'snap-before', { actorId: 'admin-1', primaryEmailOverride: EMAIL });
    expect(res.body.data.id).toBe(PERSON);
    expect(restoredAs()).toEqual({ status: 'active', isActive: true });
  });
});

describe('restore when Google cannot say whether the account exists', () => {
  it('changes nothing and does not re-create the account', async () => {
    gws.findLiveAccount.mockResolvedValue({ answer: 'unknown' });
    snapshots.latest.mockResolvedValue({ id: 'snap-1', taken_at: '2026-11-20T00:00:00.000Z' });
    const res = await restore();

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'google_state_unknown',
      message: 'Google has no deleted account to restore for this person, and Helios could not check whether the account still exists in Google. Nothing was changed. Try again in a few minutes.',
    });
    expect(snapshots.recreate).not.toHaveBeenCalled();
    expect(restoredAs()).toBeNull();
  });

  it('reports Google\'s refusal when the undelete failed for another reason', async () => {
    gws.undeleteUser.mockResolvedValue({ success: false, error: 'Not Authorized to access this resource/api', pastWindow: false });
    gws.findLiveAccount.mockResolvedValue({ answer: 'unknown' });
    const res = await restore();

    expect(res.status).toBe(409);
    // A fixed message: Google's own text is logged, not returned.
    expect(res.body.error).toMatchObject({ code: 'google_refused', message: 'Google Workspace rejected the restore.' });
    expect(JSON.stringify(res.body)).not.toContain('Not Authorized');
    expect(restoredAs()).toBeNull();
  });
});

describe('restore when Google undeletes the account', () => {
  it('is unchanged: Google is not asked again, and the status follows the restored account', async () => {
    gws.undeleteUser.mockResolvedValue({ success: true });
    gws.getUserByGoogleId.mockResolvedValue({ suspended: true, orgUnitPath: '/' });
    const res = await restore();

    expect(res.status).toBe(200);
    expect(gws.findLiveAccount).not.toHaveBeenCalled();
    expect(res.body.data.id).toBe(PERSON);
    expect(restoredAs()).toEqual({ status: 'suspended', isActive: false });
  });
});

describe('the org unit a deleted account is restored into', () => {
  /** The org unit path users.undelete was asked for. */
  const askedFor = () => gws.undeleteUser.mock.calls[0]?.[2];
  const snapshotOf = (googleId: string, orgUnitPath?: unknown) => ({
    id: 'snap-1',
    taken_at: '2026-11-20T00:00:00.000Z',
    google_workspace_id: googleId,
    snapshot: { profile: { primaryEmail: EMAIL, orgUnitPath } },
  });

  beforeEach(() => {
    gws.undeleteUser.mockResolvedValue({ success: true });
  });

  it('is the one recorded just before the deletion, when Helios holds none', async () => {
    primeDb({ heliosOrgUnit: null });
    snapshots.latest.mockResolvedValue(snapshotOf('100001', '/Staff/Sales'));
    const res = await restore();

    expect(res.status).toBe(200);
    expect(snapshots.latest).toHaveBeenCalledWith(ORG_ID, PERSON, EMAIL);
    expect(gws.undeleteUser).toHaveBeenCalledWith(ORG_ID, '100001', '/Staff/Sales');
    expect(snapshots.recreate).not.toHaveBeenCalled();
  });

  it('is the recorded one even when Helios holds a different one', async () => {
    primeDb({ heliosOrgUnit: '/Staff' });
    snapshots.latest.mockResolvedValue(snapshotOf('100001', '/Contractors'));
    await restore();
    expect(askedFor()).toBe('/Contractors');
  });

  it('is the one Helios holds when the snapshot is of another Google account', async () => {
    primeDb({ heliosOrgUnit: '/Staff' });
    snapshots.latest.mockResolvedValue(snapshotOf('g-older', '/Contractors'));
    await restore();
    expect(askedFor()).toBe('/Staff');
  });

  it('is the one Helios holds when the snapshot has no usable path', async () => {
    primeDb({ heliosOrgUnit: '/Staff' });
    snapshots.latest.mockResolvedValue(snapshotOf('100001', undefined));
    await restore();
    expect(askedFor()).toBe('/Staff');
  });

  it('is the top unit only when neither says', async () => {
    primeDb({ heliosOrgUnit: null });
    snapshots.latest.mockResolvedValue(null);
    await restore();
    expect(askedFor()).toBe('/');
  });

  it('a snapshot that cannot be read does not stop the restore', async () => {
    primeDb({ heliosOrgUnit: '/Staff' });
    snapshots.latest.mockRejectedValue(new Error('connection lost'));
    const res = await restore();

    expect(res.status).toBe(200);
    expect(askedFor()).toBe('/Staff');
    expect(restoredAs()).toEqual({ status: 'active', isActive: true });
  });
});

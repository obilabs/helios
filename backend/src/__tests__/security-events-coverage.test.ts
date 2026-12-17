/**
 * Every admin action on the pinned list leaves an event on the Security Events
 * page.
 *
 * REQUIRED_SECURITY_EVENTS (activity-tracker.service.ts) is the one list. For
 * each type on it this test performs the real action, through the real route
 * or service and the real activity tracker, and looks for the row written to
 * security_events. It fails if an action stops producing its event, and if a
 * type is added to the list without an action here that produces it.
 *
 * Only the database, Google, the cache and sign-in are stand-ins.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const ADMIN_EMAIL = 'admin@corp.test';
const GROUP_ID = '33333333-3333-4333-8333-333333333333';
const PERSON_ID = '44444444-4444-4444-8444-444444444444';
const NEW_PERSON_ID = '55555555-5555-4555-8555-555555555555';

type SecurityEventRow = {
  organizationId: string;
  userId: string | null;
  actorId: string | null;
  actorEmail: string | null;
  type: string;
  severity: string;
  title: string;
  description: string | null;
  metadata: any;
};

let events: SecurityEventRow[] = [];
/** What the database says about the person the action is aimed at. */
let person: Record<string, any>;
/** Whether the organization has Google connected (needed for Drive). */
let googleConnected = false;

const mockQuery = jest.fn<(text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number }>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() },
}));

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// The tracker clears cached views after it writes; no cache server here.
jest.unstable_mockModule('../services/cache.service.js', () => ({
  cacheService: {
    clearPattern: jest.fn(async () => undefined),
    del: jest.fn(async () => undefined),
    invalidateDirectory: jest.fn(async () => undefined),
    remember: jest.fn(async (_key: string, factory: () => Promise<unknown>) => factory()),
    keys: new Proxy({}, { get: () => () => 'cache-key' }),
  },
}));

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: ADMIN_ID, email: ADMIN_EMAIL, role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));

type GoogleResult = { success: boolean; error?: string; data?: any };
const ok = () => jest.fn<(...args: any[]) => Promise<GoogleResult>>(async () => ({ success: true }));
const google = {
  createUser: jest.fn<(...args: any[]) => Promise<GoogleResult>>(async () => ({ success: false, error: 'not in test' })),
  updateUser: ok(),
  deleteUser: ok(),
  suspendUser: ok(),
  restoreUser: ok(),
  createGroup: jest.fn<(...args: any[]) => Promise<GoogleResult>>(async (_org: string, email: string, name: string) => ({
    success: true,
    data: { group: { id: 'g-new', email, name } },
  })),
  syncGroups: ok(),
  updateGroup: ok(),
  deleteGroup: ok(),
  addUserToGroup: ok(),
  removeUserFromGroup: ok(),
  addGmailDelegate: ok(),
  removeGmailDelegate: ok(),
  // The workspace's verified domains, read by the delegation mailbox check.
  listGoogleWorkspaceDomains: jest.fn<(...args: any[]) => Promise<any>>(async () => ({ success: true, domains: [{ domainName: 'corp.test', verified: true }] })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: google,
  GoogleWorkspaceService: class {},
}));

// Drive, for the share revoke. One file, shared with one outside address.
const drivePermissionsDelete = jest.fn<(...args: any[]) => Promise<any>>(async () => ({}));
jest.unstable_mockModule('googleapis', () => ({
  google: {
    drive: () => ({
      files: { get: async () => ({ data: { name: 'Payroll 2026' } }) },
      permissions: {
        get: async () => ({ data: { type: 'user', role: 'writer', emailAddress: 'friend@outside.test' } }),
        delete: drivePermissionsDelete,
      },
    }),
    admin: () => ({}),
    gmail: () => ({}),
    calendar: () => ({}),
  },
}));
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: class {
    async authorize(): Promise<Record<string, never>> {
      return {};
    }
  },
}));
jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ client_email: 'sa@project.test', private_key: 'unused' }),
}));

const hash = jest.fn(async () => 'hashed-password');
jest.unstable_mockModule('bcryptjs', () => ({ hash, default: { hash } }));

jest.unstable_mockModule('../services/lifecycle-log.service.js', () => ({
  lifecycleLogService: {
    logSuccess: jest.fn(async () => ({})),
    logFailure: jest.fn(async () => ({})),
    logSkipped: jest.fn(async () => ({})),
    createLog: jest.fn(async () => ({})),
  },
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: {
    capture: jest.fn(async () => ({ success: true, snapshot: { id: 'snap', snapshot: { partial: [] } } })),
    latest: jest.fn(async () => null),
    recreate: jest.fn(),
    list: jest.fn(async () => []),
  },
}));
jest.unstable_mockModule('../lib/initial-password-store.js', () => ({
  storeInitialPassword: jest.fn(async () => undefined),
}));
jest.unstable_mockModule('../services/dynamic-group.service.js', () => ({
  dynamicGroupService: {},
  DynamicGroupField: {},
  DynamicGroupOperator: {},
  RuleLogic: {},
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) },
}));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({
  syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) },
}));

const { REQUIRED_SECURITY_EVENTS, activityTracker } = await import('../services/activity-tracker.service.js');
type RequiredSecurityEvent = typeof REQUIRED_SECURITY_EVENTS[number];

const { default: organizationRouter } = await import('../routes/organization.routes.js');
const { default: accessGroupsRouter } = await import('../routes/access-groups.routes.js');
const { default: googleWorkspaceRouter } = await import('../routes/google-workspace.routes.js');
const { default: externalSharingRouter } = await import('../routes/external-sharing.routes.js');
const { userOnboardingService } = await import('../services/user-onboarding.service.js');
const { userOffboardingService } = await import('../services/user-offboarding.service.js');

function api() {
  const app: Express = express();
  app.use(express.json());
  app.use('/api/v1/organization/access-groups', accessGroupsRouter);
  app.use('/api/v1/organization', organizationRouter);
  app.use('/api/v1/google-workspace', googleWorkspaceRouter);
  app.use('/api/v1/external-sharing', externalSharingRouter);
  return request(app);
}

beforeEach(() => {
  events = [];
  googleConnected = false;
  person = {
    id: PERSON_ID,
    email: 'pat@corp.test',
    first_name: 'Pat',
    last_name: 'Lee',
    role: 'user',
    status: 'active',
    is_active: true,
    google_workspace_id: null,
    microsoft_365_id: null,
    reporting_manager_id: null,
  };
  drivePermissionsDelete.mockClear();
  drivePermissionsDelete.mockImplementation(async () => ({}));
  for (const call of Object.values(google)) call.mockClear();

  mockQuery.mockReset();
  mockQuery.mockImplementation(async (text: string, params: any[] = []) => {
    // The stored Google binding: corp.test, so the delegation mailbox is inside it.
    if (text.includes('SELECT admin_email, domain FROM gw_credentials')) return { rows: [{ admin_email: 'admin@corp.test', domain: 'corp.test' }] };
    if (text.includes('INSERT INTO security_events')) {
      events.push({
        organizationId: params[0],
        userId: params[1],
        actorId: params[2],
        actorEmail: params[3],
        type: params[5],
        severity: params[6],
        title: params[7],
        description: params[8],
        metadata: JSON.parse(params[9]),
      });
      return { rows: [] };
    }
    if (text.includes('helios_audit_write(')) return { rows: [{ id: 'audit-row' }] };

    if (text.includes('service_account_key')) return { rows: googleConnected ? [{ service_account_key: 'x' }] : [] };
    if (text.includes('admin_email')) return { rows: googleConnected ? [{ admin_email: ADMIN_EMAIL }] : [] };
    if (text.includes('FROM organizations')) return { rows: [{ id: ORG_ID, domain: 'corp.test' }] };

    // Groups
    if (text.includes('FROM groups g LEFT JOIN helios_group_details d')) {
      return { rows: [{ id: GROUP_ID, name: 'Finance', description: null, email: 'finance@corp.test', external_source: null, external_id: null }] };
    }
    if (text.includes('INSERT INTO groups')) return { rows: [{ id: GROUP_ID }] };
    if (text.includes('UPDATE groups SET')) return { rows: [{ id: GROUP_ID, name: params[0] ?? 'Finance' }] };
    if (text.includes('helios_add_group_member')) return { rows: [{ changed: true }] };
    if (text.includes('helios_remove_group_member')) return { rows: [{ changed: true }] };
    if (text.includes('FROM group_members gm') && text.includes('person_directory')) {
      return { rows: [{ membership_source: 'assigned', email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee' }] };
    }

    // People
    if (text.includes("role = 'admin'") && text.includes('id != $2')) return { rows: [{ count: '1' }] };
    // People on core (organization.routes.ts reads person_directory, writes through the libraries)
    if (text.includes('SELECT id FROM person_directory WHERE lower(email)')) return { rows: [] };
    if (text.includes('INSERT INTO people')) return { rows: [{ id: NEW_PERSON_ID }], rowCount: 1 };
    if (text.includes('FROM person_directory WHERE id = $1') && params[0] === NEW_PERSON_ID) {
      return { rows: [{ ...person, id: NEW_PERSON_ID, email: 'new@corp.test', created_at: new Date().toISOString() }] };
    }
    if (text.includes('FROM person_directory WHERE id = $1')) return { rows: [person] };
    if (text.includes('helios_delete_person')) return { rows: [{ done: true }], rowCount: 1 };
    if (text.includes('SELECT id FROM organization_users WHERE email')) return { rows: [] };
    if (text.includes('SELECT id FROM organization_users WHERE LOWER(email)')) return { rows: [] };
    if (text.includes('INSERT INTO organization_users')) {
      return { rows: [{ ...person, id: NEW_PERSON_ID, email: 'new@corp.test', created_at: new Date().toISOString() }] };
    }
    if (text.includes('UPDATE organization_users')) return { rows: [person], rowCount: 1 };
    if (text.includes('FROM organization_users WHERE id = $1')) return { rows: [person] };
    return { rows: [], rowCount: 0 };
  });
});

const offboardingConfig = {
  userId: PERSON_ID,
  userEmail: 'pat@corp.test',
  driveAction: 'keep',
  emailAction: 'keep',
  emailForwardDurationDays: 30,
  calendarDeclineFutureMeetings: false,
  calendarTransferMeetingOwnership: false,
  removeFromAllGroups: false,
  removeFromSharedDrives: false,
  revokeOauthTokens: false,
  revokeAppPasswords: false,
  signOutAllDevices: false,
  resetPassword: false,
  removeSignature: false,
  setOffboardingSignature: false,
  wipeMobileDevices: false,
  accountAction: 'keep_active',
  deleteAccount: false,
  deleteAfterDays: 90,
  licenseAction: 'keep',
  notifyManager: false,
  notifyItAdmin: false,
  notifyHr: false,
  notificationEmailAddresses: [],
} as any;

/** One real admin action for each event type on the list. */
const actions: Record<RequiredSecurityEvent, () => Promise<unknown>> = {
  'user.created': () =>
    api().post('/api/v1/organization/users')
      .send({ email: 'new@corp.test', firstName: 'New', lastName: 'Person', password: 'password123', role: 'user' })
      .expect(201),
  'user.suspended': () =>
    api().patch(`/api/v1/organization/users/${PERSON_ID}/status`).send({ status: 'suspended' }).expect(200),
  'user.activated': () => {
    person = { ...person, status: 'suspended', is_active: false };
    return api().patch(`/api/v1/organization/users/${PERSON_ID}/status`).send({ status: 'active' }).expect(200);
  },
  'user.deleted': () => {
    person = { ...person, google_workspace_id: 'g-1' };
    return api().delete(`/api/v1/organization/users/${PERSON_ID}`).send({ googleAction: 'delete' }).expect(200);
  },
  'user.onboarded': () =>
    userOnboardingService.executeOnboarding(
      ORG_ID,
      {
        email: 'new@corp.test',
        firstName: 'New',
        lastName: 'Person',
        groupIds: [],
        sharedDriveAccess: [],
        calendarSubscriptions: [],
        sendWelcomeEmail: false,
      } as any,
      { triggeredBy: 'user', triggeredByUserId: ADMIN_ID }
    ),
  'user.offboarded': () =>
    userOffboardingService.executeOffboarding(ORG_ID, offboardingConfig, {
      triggeredBy: 'user',
      triggeredByUserId: ADMIN_ID,
    }),
  'group.created': () =>
    api().post('/api/v1/google-workspace/groups')
      .send({ organizationId: ORG_ID, email: 'finance@corp.test', name: 'Finance' })
      .expect(200),
  'group.updated': () =>
    api().put(`/api/v1/organization/access-groups/${GROUP_ID}`).send({ name: 'Finance and Payroll' }).expect(200),
  'group.deleted': () => api().delete(`/api/v1/organization/access-groups/${GROUP_ID}`).expect(204),
  'group.member_added': () =>
    api().post(`/api/v1/organization/access-groups/${GROUP_ID}/members`).send({ userId: PERSON_ID }).expect(201),
  'group.member_removed': () =>
    api().delete(`/api/v1/organization/access-groups/${GROUP_ID}/members/${PERSON_ID}`).expect(204),
  'share.revoked': () => {
    googleConnected = true;
    return api().post('/api/v1/external-sharing/revoke').send({ fileId: 'file-9', permissionId: 'p-out' }).expect(200);
  },
  'delegation.added': () =>
    api().post('/api/v1/organization/delegations')
      .send({ mailbox: 'shared@corp.test', delegateEmail: 'pat@corp.test' })
      .expect(200),
  'delegation.removed': () =>
    api().delete('/api/v1/organization/delegations')
      .send({ mailbox: 'shared@corp.test', delegateEmail: 'pat@corp.test' })
      .expect(200),
};

async function eventFrom(type: RequiredSecurityEvent): Promise<SecurityEventRow> {
  await actions[type]();
  const written = events.filter((e) => e.type === type);
  expect(written).toHaveLength(1);
  return written[0];
}

describe('the Security Events page records every action on the pinned list', () => {
  it('has an action here for every type on the list, and nothing else', () => {
    expect(Object.keys(actions).sort()).toEqual([...REQUIRED_SECURITY_EVENTS].sort());
  });

  it.each([...REQUIRED_SECURITY_EVENTS])('%s is written when its action is performed', async (type) => {
    const event = await eventFrom(type);
    expect(event.organizationId).toBe(ORG_ID);
    expect(event.actorId).toBe(ADMIN_ID);
    expect(event.title).toBeTruthy();
    // The page shows the description: an event without one says nothing.
    expect(event.description).toBeTruthy();
  });
});

describe('what each new event says', () => {
  it('a person deleted in Google: names the person and what happened to the Google account', async () => {
    const event = await eventFrom('user.deleted');
    expect(google.deleteUser).toHaveBeenCalledWith(ORG_ID, 'g-1');
    expect(event).toMatchObject({ userId: PERSON_ID, severity: 'warning', title: 'User deleted' });
    expect(event.description).toBe(`User was deleted by ${ADMIN_EMAIL}. Their Google account was deleted`);
    expect(event.metadata).toMatchObject({ userEmail: 'pat@corp.test', googleAction: 'delete' });
  });

  it('a person deleted but kept in Google says so', async () => {
    person = { ...person, google_workspace_id: 'g-1' };
    await api().delete(`/api/v1/organization/users/${PERSON_ID}`).send({ googleAction: 'keep' }).expect(200);
    expect(events.map((e) => e.description)).toEqual([`User was deleted by ${ADMIN_EMAIL}. Their Google account was kept`]);
  });

  it('an onboarding run: names the new person, and any step that failed', async () => {
    // Google is not connected here, so the run reports that one step as failed.
    const event = await eventFrom('user.onboarded');
    expect(event).toMatchObject({ userId: NEW_PERSON_ID, severity: 'warning', title: 'Onboarding run' });
    expect(event.description).toBe('Onboarding of new@corp.test finished with 1 failed step: create_google_account');
    expect(event.metadata.stepsCompleted).toContain('create_helios_user');
    expect(event.metadata.success).toBe(false);
  });

  it('a run that stopped on an error says so, rather than "finished"', async () => {
    await activityTracker.trackLifecycleRun(
      ORG_ID,
      'onboarded',
      { email: 'new@corp.test' },
      { success: false, stepsCompleted: ['validate_config'], stepsFailed: [], stepsSkipped: [] },
      ADMIN_ID
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'user.onboarded',
      severity: 'warning',
      description: 'Onboarding of new@corp.test stopped with an error before it finished',
    });
  });

  it('an offboarding run: names the person leaving', async () => {
    const event = await eventFrom('user.offboarded');
    expect(event).toMatchObject({ userId: PERSON_ID, severity: 'warning', title: 'Offboarding run' });
    expect(event.description).toBe('Offboarding of pat@corp.test finished');
  });

  it('an external share revoked: names the file and who lost access', async () => {
    const event = await eventFrom('share.revoked');
    expect(drivePermissionsDelete).toHaveBeenCalledTimes(1);
    expect(event).toMatchObject({ severity: 'info', title: 'External share revoked', actorEmail: ADMIN_EMAIL });
    expect(event.description).toBe(
      `${ADMIN_EMAIL} removed access to Payroll 2026 (file-9), shared with friend@outside.test as writer`
    );
  });

  it('a group created: names the group', async () => {
    const event = await eventFrom('group.created');
    expect(event).toMatchObject({ severity: 'info', title: 'Group created' });
    expect(event.description).toBe(`Group Finance, by ${ADMIN_EMAIL}`);
    expect(event.metadata).toMatchObject({ groupId: 'g-new', email: 'finance@corp.test' });
  });

  it('a group member added: names the group and the member', async () => {
    const event = await eventFrom('group.member_added');
    expect(event.description).toBe(`Group Finance, member pat@corp.test, by ${ADMIN_EMAIL}`);
  });

  it('a mail delegation added: names the mailbox and the delegate', async () => {
    const event = await eventFrom('delegation.added');
    expect(event).toMatchObject({ severity: 'warning', title: 'Mail delegation added' });
    expect(event.description).toBe(`${ADMIN_EMAIL} gave pat@corp.test access to the mailbox shared@corp.test`);
    expect(event.metadata).toEqual({ mailbox: 'shared@corp.test', delegateEmail: 'pat@corp.test' });
  });

  it('a mail delegation removed: names the mailbox and the delegate', async () => {
    const event = await eventFrom('delegation.removed');
    expect(event).toMatchObject({ severity: 'info', title: 'Mail delegation removed' });
    expect(event.description).toBe(`${ADMIN_EMAIL} removed the access pat@corp.test had to the mailbox shared@corp.test`);
  });
});

describe('no event for a change that did not happen', () => {
  it('a mail delegation Google refuses', async () => {
    google.addGmailDelegate.mockImplementationOnce(async () => ({ success: false, error: 'Delegation denied' }));
    await api().post('/api/v1/organization/delegations')
      .send({ mailbox: 'shared@corp.test', delegateEmail: 'pat@corp.test' })
      .expect(400);
    expect(events).toEqual([]);
  });

  it('a share Google refuses to remove', async () => {
    googleConnected = true;
    drivePermissionsDelete.mockImplementationOnce(async () => {
      throw new Error('The caller does not have permission');
    });
    await api().post('/api/v1/external-sharing/revoke').send({ fileId: 'file-9', permissionId: 'p-out' }).expect(400);
    expect(events).toEqual([]);
  });

  it('a delete Google refuses', async () => {
    person = { ...person, google_workspace_id: 'g-1' };
    google.deleteUser.mockImplementationOnce(async () => ({ success: false, error: 'Not Authorized' }));
    await api().delete(`/api/v1/organization/users/${PERSON_ID}`).send({ googleAction: 'delete' }).expect(502);
    expect(events).toEqual([]);
  });
});

/**
 * Changes to a group, to its members and to mail delegation are written to the
 * audit log by name: the request first (and the change is refused when that
 * row cannot be written), the outcome after, both under one request id.
 *
 * The real routers and the real audit service run through supertest; only the
 * database, Google and sign-in are stand-ins. The audit rows are read from the
 * INSERT the service sends.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
import { mailboxesAt } from './helpers/mailbox-account.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '22222222-2222-4222-8222-222222222222';
const GROUP_ID = '33333333-3333-4333-8333-333333333333';
const MEMBER_ID = '44444444-4444-4444-8444-444444444444';
const NEW_GROUP_ID = '55555555-5555-4555-8555-555555555555';

type AuditRow = {
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  targetIdentifier: string | null;
  organizationId: string;
  requestId: string | null;
  outcome: string;
  errorMessage: string | null;
  changesBefore: any;
  changesAfter: any;
};

/** Everything that happened, in order: audit rows, database changes, Google calls. */
let sequence: string[] = [];
let auditRows: AuditRow[] = [];
/** Calls to the database member functions, with the actor and request id the route handed them. */
let dbCalls: Array<{ fn: string; actorId: string | null; requestId: string | null }> = [];
/** Refuse to store an audit row with this action. */
let failAuditAction: string | null = null;
let group: Record<string, any>;

const mockQuery = jest.fn<(text: string, params?: any[]) => Promise<{ rows: any[] }>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/mailbox-account.js', () => mailboxesAt('pat@corp.test'));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: (work: () => Promise<unknown>) => work() },
}));

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: ADMIN_ID, email: 'admin@corp.test', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    // What middleware/auth.ts records for a session.
    req.auditActor = { actorType: 'account', actorId: req.user.userId, actorEmail: req.user.email };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));

type GoogleResult = { success: boolean; error?: string };
function googleCall(name: string) {
  return jest.fn<(...args: any[]) => Promise<GoogleResult>>(async () => {
    sequence.push(`google:${name}`);
    return { success: true };
  });
}
const google = {
  updateGroup: googleCall('updateGroup'),
  deleteGroup: googleCall('deleteGroup'),
  addUserToGroup: googleCall('addUserToGroup'),
  removeUserFromGroup: googleCall('removeUserFromGroup'),
  addGmailDelegate: googleCall('addGmailDelegate'),
  removeGmailDelegate: googleCall('removeGmailDelegate'),
  // The workspace's verified domains, read by the delegation mailbox check.
  listGoogleWorkspaceDomains: jest.fn<(...args: any[]) => Promise<any>>(async () => ({ success: true, domains: [{ domainName: 'corp.test', verified: true }] })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: google,
  GoogleWorkspaceService: class {},
}));

jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({
  activityTracker: {
    track: jest.fn(async () => undefined),
    trackGroupChange: jest.fn(async () => undefined),
    trackUserChange: jest.fn(async () => undefined),
  },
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

const { default: accessGroupsRouter } = await import('../routes/access-groups.routes.js');
const { default: organizationRouter } = await import('../routes/organization.routes.js');

function buildApp(): Express {
  const app = express();
  app.use(express.json());
  app.use('/api/v1/organization/groups', accessGroupsRouter);
  app.use('/api/v1/organization', organizationRouter);
  return app;
}

function parse(value: unknown): any {
  return typeof value === 'string' ? JSON.parse(value) : value ?? null;
}

beforeEach(() => {
  sequence = [];
  auditRows = [];
  dbCalls = [];
  failAuditAction = null;
  group = {
    id: GROUP_ID,
    name: 'Finance',
    description: 'Finance team',
    email: 'finance@corp.test',
    external_source: null,
    external_id: null,
  };
  for (const call of Object.values(google)) call.mockClear();

  mockQuery.mockReset();
  mockQuery.mockImplementation(async (text: string, params: any[] = []) => {
    // The stored Google binding: corp.test, so the delegation mailbox is inside it.
    if (text.includes('SELECT admin_email, domain FROM gw_credentials')) return { rows: [{ admin_email: 'admin@corp.test', domain: 'corp.test' }] };
    if (text.includes('helios_audit_write(')) {
      // AUDIT_WRITE_SQL: org, actor type, actor id, actor email, actor ip,
      // action, category, target type, target id, target name, changes
      // before, changes after, outcome, context (_audit), flagged.
      const context = parse(params[13]) ?? {};
      const row: AuditRow = {
        actorId: params[2],
        actorEmail: params[3],
        action: params[5],
        targetType: params[7],
        targetId: params[8],
        targetIdentifier: params[9],
        organizationId: params[0],
        requestId: context.request_id ?? null,
        outcome: params[12],
        errorMessage: context.error ?? null,
        changesBefore: parse(params[10]),
        changesAfter: parse(params[11]),
      };
      if (row.action === failAuditAction) throw new Error('audit table is not writable');
      auditRows.push(row);
      sequence.push(`audit:${row.action}`);
      return { rows: [{ id: `audit-${auditRows.length}` }] };
    }
    if (text.includes('FROM groups g LEFT JOIN helios_group_details d')) {
      return { rows: [group] };
    }
    if (text.includes('FROM person_directory WHERE id = $1')) {
      return { rows: [{ id: MEMBER_ID, email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee' }] };
    }
    if (text.includes('FROM group_members gm JOIN person_directory pd')) {
      return { rows: [{ membership_source: group.external_source ? 'synced' : 'assigned', email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee' }] };
    }
    if (text.includes('INSERT INTO groups')) {
      sequence.push('db:create group');
      return { rows: [{ id: NEW_GROUP_ID }] };
    }
    if (text.includes('UPDATE groups SET')) {
      sequence.push('db:update group');
      return { rows: [] };
    }
    // The member functions write their own outcome row (helios_group_audit) in
    // the database; that row is proven against a real database in
    // db/groups-on-core.db.test.ts. Here only what the route hands them is
    // recorded: no audit row is made up.
    const fn = [
      ['helios_add_group_member', 'db:add member', 'group_member.add'],
      ['helios_remove_group_member', 'db:remove member', 'group_member.remove'],
      ['helios_delete_group', 'db:delete group', 'group.delete'],
    ].find(([name]) => text.includes(name!));
    if (fn) {
      sequence.push(fn[1]!);
      const actorId = fn[0] === 'helios_add_group_member' ? params[2] : params[fn[0] === 'helios_remove_group_member' ? 2 : 1];
      const context = JSON.parse(params[params.length - 1]);
      dbCalls.push({ fn: fn[0]!, actorId: actorId ?? null, requestId: context.request_id ?? null });
      return { rows: [{ changed: true, done: true }] };
    }
    return { rows: [] };
  });
});

/**
 * A change whose outcome row the database writes: the request row is there,
 * and the database function was handed the same actor and request id.
 */
function handedOver(action: string, fn: string): AuditRow {
  const requested = auditRows.find((r) => r.action === `${action}.requested`);
  expect(requested).toBeDefined();
  expect(requested!.requestId).toBeTruthy();
  expect(requested!.actorId).toBe(ADMIN_ID);
  expect(auditRows.find((r) => r.action === action)).toBeUndefined();
  const call = dbCalls.find((c) => c.fn === fn);
  expect(call).toEqual({ fn, actorId: ADMIN_ID, requestId: requested!.requestId });
  return requested!;
}

/** The request row and the outcome row of one change, and that they belong together. */
function pair(action: string): { requested: AuditRow; outcome: AuditRow } {
  const requested = auditRows.find((r) => r.action === `${action}.requested`);
  const outcome = auditRows.find((r) => r.action === action);
  expect(requested).toBeDefined();
  expect(outcome).toBeDefined();
  expect(requested!.requestId).toBeTruthy();
  expect(outcome!.requestId).toBe(requested!.requestId);
  for (const row of [requested!, outcome!]) {
    expect(row.organizationId).toBe(ORG_ID);
    expect(row.actorId).toBe(ADMIN_ID);
    expect(row.actorEmail).toBe('admin@corp.test');
  }
  expect(requested!.outcome).toBe('success');
  return { requested: requested!, outcome: outcome! };
}

describe('group changes are written to the audit log by name', () => {
  it('create: names the new group and its address', async () => {
    const res = await request(buildApp())
      .post('/api/v1/organization/groups')
      .send({ name: 'Finance', email: 'finance@corp.test', description: 'Finance team' });

    expect(res.status).toBe(201);
    expect(sequence).toEqual(['audit:group.create.requested', 'db:create group', 'audit:group.create']);
    const { requested, outcome } = pair('group.create');
    expect(requested.targetType).toBe('group');
    expect(requested.targetIdentifier).toBe('Finance (finance@corp.test)');
    expect(outcome).toMatchObject({ outcome: 'success', targetType: 'group', targetId: NEW_GROUP_ID });
  });

  it('update: names the group and records what changed', async () => {
    const res = await request(buildApp())
      .put(`/api/v1/organization/groups/${GROUP_ID}`)
      .send({ name: 'Finance and Payroll' });

    expect(res.status).toBe(200);
    expect(sequence).toEqual(['audit:group.update.requested', 'db:update group', 'audit:group.update']);
    const { requested, outcome } = pair('group.update');
    expect(requested).toMatchObject({
      targetType: 'group',
      targetId: GROUP_ID,
      targetIdentifier: 'Finance (finance@corp.test)',
    });
    expect(requested.changesBefore).toMatchObject({ name: 'Finance', requested: { name: 'Finance and Payroll' } });
    expect(outcome.outcome).toBe('success');
    expect(outcome.changesAfter).toEqual({ name: { from: 'Finance', to: 'Finance and Payroll' } });
  });

  it('delete: names the group, and the request is recorded before Google is asked', async () => {
    group = { ...group, external_source: 'google_workspace', external_id: 'g-123' };

    const res = await request(buildApp()).delete(`/api/v1/organization/groups/${GROUP_ID}`);

    expect(res.status).toBe(204);
    expect(sequence).toEqual([
      'audit:group.delete.requested',
      'google:deleteGroup',
      'db:delete group',
    ]);
    const requested = handedOver('group.delete', 'helios_delete_group');
    expect(requested).toMatchObject({
      targetType: 'group',
      targetId: GROUP_ID,
      targetIdentifier: 'Finance (finance@corp.test)',
    });
  });

  it('delete refused by Google: the outcome is a failure with the reason, and nothing is deleted here', async () => {
    group = { ...group, external_source: 'google_workspace', external_id: 'g-123' };
    google.deleteGroup.mockImplementationOnce(async () => ({ success: false, error: 'Not authorised' }));

    const res = await request(buildApp()).delete(`/api/v1/organization/groups/${GROUP_ID}`);

    expect(res.status).toBe(502);
    expect(sequence).toEqual(['audit:group.delete.requested', 'audit:group.delete']);
    const { outcome } = pair('group.delete');
    expect(outcome.outcome).toBe('failure');
    expect(outcome.errorMessage).toContain('Not authorised');
  });

  it('add member: names the group address and the member', async () => {
    const res = await request(buildApp())
      .post(`/api/v1/organization/groups/${GROUP_ID}/members`)
      .send({ userId: MEMBER_ID });

    expect(res.status).toBe(201);
    expect(sequence).toEqual(['audit:group_member.add.requested', 'db:add member']);
    const requested = handedOver('group_member.add', 'helios_add_group_member');
    expect(requested).toMatchObject({
      targetType: 'group',
      targetId: GROUP_ID,
      targetIdentifier: 'Finance (finance@corp.test), member pat@corp.test',
    });
    expect(requested.changesBefore).toMatchObject({ memberId: MEMBER_ID, memberEmail: 'pat@corp.test' });
  });

  it('add member that Google does not accept is a failure, with why, and nothing changes here', async () => {
    group = { ...group, external_source: 'google_workspace', external_id: 'g-123' };
    google.addUserToGroup.mockImplementationOnce(async () => ({ success: false, error: 'Not Authorized' }));

    const res = await request(buildApp())
      .post(`/api/v1/organization/groups/${GROUP_ID}/members`)
      .send({ userId: MEMBER_ID });

    expect(res.status).toBe(502);
    expect(google.addUserToGroup).toHaveBeenCalledTimes(1);
    expect(sequence).toEqual(['audit:group_member.add.requested', 'audit:group_member.add']);
    const { outcome } = pair('group_member.add');
    expect(outcome.outcome).toBe('failure');
    expect(outcome.errorMessage).toBe('Not Authorized');
  });

  it('remove member: names the group address and the member', async () => {
    const res = await request(buildApp())
      .delete(`/api/v1/organization/groups/${GROUP_ID}/members/${MEMBER_ID}`);

    expect(res.status).toBe(204);
    expect(sequence).toEqual([
      'audit:group_member.remove.requested',
      'db:remove member',
    ]);
    const requested = handedOver('group_member.remove', 'helios_remove_group_member');
    expect(requested).toMatchObject({
      targetType: 'group',
      targetId: GROUP_ID,
      targetIdentifier: 'Finance (finance@corp.test), member pat@corp.test',
    });
  });

  it.each([
    ['create', 'group.create', () => request(buildApp()).post('/api/v1/organization/groups').send({ name: 'Finance' })],
    ['update', 'group.update', () => request(buildApp()).put(`/api/v1/organization/groups/${GROUP_ID}`).send({ name: 'X' })],
    ['delete', 'group.delete', () => request(buildApp()).delete(`/api/v1/organization/groups/${GROUP_ID}`)],
    ['add member', 'group_member.add', () => request(buildApp()).post(`/api/v1/organization/groups/${GROUP_ID}/members`).send({ userId: MEMBER_ID })],
    ['remove member', 'group_member.remove', () => request(buildApp()).delete(`/api/v1/organization/groups/${GROUP_ID}/members/${MEMBER_ID}`)],
  ])('%s is refused, and nothing changes, when the request cannot be recorded', async (_name, action, send) => {
    group = { ...group, external_source: 'google_workspace', external_id: 'g-123' };
    failAuditAction = `${action}.requested`;

    const res = await send();

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).toContain('could not be recorded in the audit log');
    expect(sequence).toEqual([]);
    for (const call of Object.values(google)) expect(call).not.toHaveBeenCalled();
  });

  it('a database error after the request is recorded as a failure', async () => {
    const answer = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation(async (text: string, params?: any[]) => {
      if (text.includes('helios_add_group_member')) throw new Error('connection lost');
      return answer(text, params);
    });

    const res = await request(buildApp())
      .post(`/api/v1/organization/groups/${GROUP_ID}/members`)
      .send({ userId: MEMBER_ID });

    expect(res.status).toBe(500);
    const { outcome } = pair('group_member.add');
    expect(outcome.outcome).toBe('failure');
    // The reason stored is the one the admin was given, not database text.
    expect(outcome.errorMessage).toBe('Failed to add member');
    expect(auditRows.filter((r) => r.action === 'group_member.add')).toHaveLength(1);
  });
});

describe('mail delegation changes are written to the audit log by name', () => {
  const body = { mailbox: 'shared@corp.test', delegate_email: 'pat@corp.test' };
  // What the audit log stores keeps its names: entries are never rewritten.
  const recorded = { mailbox: 'shared@corp.test', delegateEmail: 'pat@corp.test' };

  it('add: names the mailbox and the delegate, request first', async () => {
    const res = await request(buildApp()).post('/api/v1/organization/delegations').send(body);

    expect(res.status).toBe(200);
    expect(sequence).toEqual([
      'audit:mail_delegate.add.requested',
      'google:addGmailDelegate',
      'audit:mail_delegate.add',
    ]);
    expect(google.addGmailDelegate).toHaveBeenCalledWith(ORG_ID, 'shared@corp.test', 'pat@corp.test');
    const { requested, outcome } = pair('mail_delegate.add');
    expect(requested).toMatchObject({
      targetType: 'mail_delegation',
      targetIdentifier: 'shared@corp.test, delegate pat@corp.test',
    });
    expect(requested.changesBefore).toEqual(recorded);
    expect(outcome.outcome).toBe('success');
  });

  it('remove: names the mailbox and the delegate, request first', async () => {
    const res = await request(buildApp()).delete('/api/v1/organization/delegations').send(body);

    expect(res.status).toBe(200);
    expect(sequence).toEqual([
      'audit:mail_delegate.remove.requested',
      'google:removeGmailDelegate',
      'audit:mail_delegate.remove',
    ]);
    expect(google.removeGmailDelegate).toHaveBeenCalledWith(ORG_ID, 'shared@corp.test', 'pat@corp.test');
    const { requested, outcome } = pair('mail_delegate.remove');
    expect(requested).toMatchObject({
      targetType: 'mail_delegation',
      targetIdentifier: 'shared@corp.test, delegate pat@corp.test',
    });
    expect(outcome.outcome).toBe('success');
  });

  it('a change Google refuses is recorded as a failure with the reason', async () => {
    google.addGmailDelegate.mockImplementationOnce(async () => ({ success: false, error: 'This user is already a delegate' }));

    const res = await request(buildApp()).post('/api/v1/organization/delegations').send(body);

    expect(res.status).toBe(400);
    const { outcome } = pair('mail_delegate.add');
    expect(outcome).toMatchObject({ outcome: 'failure', errorMessage: 'This user is already a delegate' });
  });

  it.each([
    ['add', 'post' as const, 'mail_delegate.add'],
    ['remove', 'delete' as const, 'mail_delegate.remove'],
  ])('%s is refused, and Google is not asked, when the request cannot be recorded', async (_name, method, action) => {
    failAuditAction = `${action}.requested`;

    const res = await request(buildApp())[method]('/api/v1/organization/delegations').send(body);

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('could not be recorded in the audit log');
    expect(google.addGmailDelegate).not.toHaveBeenCalled();
    expect(google.removeGmailDelegate).not.toHaveBeenCalled();
    expect(sequence).toEqual([]);
  });
});

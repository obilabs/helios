/**
 * The Groups routes on core groups. The database is a stand-in that answers
 * by the SQL it is sent; member changes go through lib/group-members.ts,
 * which calls the database functions (helios_add_group_member and the rest),
 * so what is checked is which function is called with what, and that a
 * Google group is changed in Google first. The functions themselves run
 * against a real database in db/groups-on-core.db.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import request from 'supertest';
import express, { Express } from 'express';
import { errorReply, parseCoreReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);

const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: (work: () => Promise<unknown>) => work() },
}));

const google = {
  updateGroup: jest.fn<(...args: any[]) => Promise<any>>(),
  deleteGroup: jest.fn<(...args: any[]) => Promise<any>>(),
  addUserToGroup: jest.fn<(...args: any[]) => Promise<any>>(),
  removeUserFromGroup: jest.fn<(...args: any[]) => Promise<any>>(),
  pullGroupMembers: jest.fn<(...args: any[]) => Promise<any>>(),
  getGroupMemberEmails: jest.fn<(...args: any[]) => Promise<any>>(),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: google }));

const trackGroupChange = jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue(undefined);
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackGroupChange } }));

// The audit rows the routes write themselves are in
// audited-access-changes.routes.test.ts; here the service is a stand-in.
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit-id'), logRequired: jest.fn(async () => 'audit-id') },
  AuditActions: {
    GROUP_CREATE: 'group.create', GROUP_UPDATE: 'group.update', GROUP_DELETE: 'group.delete',
    GROUP_MEMBER_ADD: 'group_member.add', GROUP_MEMBER_REMOVE: 'group_member.remove',
  },
}));

const rules = {
  getRules: jest.fn<(...args: any[]) => Promise<any>>(),
  addRule: jest.fn<(...args: any[]) => Promise<any>>(),
  updateRule: jest.fn<(...args: any[]) => Promise<any>>(),
  deleteRule: jest.fn<(...args: any[]) => Promise<any>>(),
  evaluateRules: jest.fn<(...args: any[]) => Promise<any>>(),
  applyRules: jest.fn<(...args: any[]) => Promise<any>>(),
  setMembershipType: jest.fn<(...args: any[]) => Promise<any>>(),
};
jest.unstable_mockModule('../services/dynamic-group.service.js', () => ({ dynamicGroupService: rules }));

jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'admin-1', email: 'admin@example.com', organizationId: 'org-1', role: 'admin', permissions: ['admin:full'] };
    // What middleware/auth.ts records for a session.
    req.auditActor = { actorType: 'account', actorId: req.user.userId, actorEmail: req.user.email };
    next();
  },
}));

const { default: accessGroupsRoutes } = await import('../routes/access-groups.routes.js');

const GROUP = '33333333-3333-4333-8333-333333333333';
const PERSON = '44444444-4444-4444-8444-444444444444';
const heliosGroup: Record<string, unknown> = { id: GROUP, name: 'Engineering', email: null, description: null, membership_type: 'assigned',
  rule_logic: 'and', refresh_interval_minutes: null, external_source: null, external_id: null, group_type: 'helios', synced_at: null };
const googleGroup = { ...heliosGroup, name: 'Sales', email: 'sales@example.com', external_source: 'google_workspace', external_id: 'gw-1', group_type: 'google_group' };
const msGroup = { ...heliosGroup, name: 'Ops', external_source: 'microsoft_365', external_id: 'ms-1' };

let group: any;
let member: any;
const T = new Date('2026-12-01T10:00:00Z');
/** The group as core's item columns read it. */
const coreGroup = (g: any): Record<string, unknown> => ({
  id: g.id, name: g.name, description: g.description, email: g.email, membership_type: g.membership_type,
  rule_logic: g.rule_logic, refresh_interval_minutes: g.refresh_interval_minutes, last_evaluated_at: null,
  is_system: false, builtin_key: null, external_source: g.external_source, external_id: g.external_id,
  created_at: T, updated_at: T, member_count: 2,
});
/** A member as core's item columns read it. */
const coreMember = (): Record<string, unknown> => ({
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', group_id: GROUP, person_id: PERSON, person_name: 'Pat Lee',
  person_type: 'staff', membership_source: member?.membership_source ?? 'assigned', rule_matched_at: null, created_at: T,
});
function answer(): void {
  mockQuery.mockImplementation(async (text: string) => {
    const sql = String(text);
    if (sql.includes('AS member_count')) return { rows: group ? [coreGroup(group)] : [] };
    if (sql.includes('JOIN people p ON p.id = gm.person_id')) return { rows: [coreMember()] };
    if (sql.includes('FROM groups g LEFT JOIN helios_group_details d') && sql.includes('member_count')) {
      return { rows: group ? [{ ...group, member_count: 2 }] : [] };
    }
    if (sql.includes('FROM groups g LEFT JOIN helios_group_details d')) return { rows: group ? [group] : [] };
    if (sql.includes('FROM person_directory WHERE id = $1')) {
      return { rows: [{ id: PERSON, email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee' }] };
    }
    if (sql.includes('FROM group_members gm JOIN person_directory pd')) return { rows: member ? [member] : [] };
    if (sql.includes('FROM group_members gm')) return { rows: [{ id: 'm1', user_id: PERSON, membership_source: 'assigned', role: 'member' }] };
    if (sql.includes('INSERT INTO groups')) return { rows: [{ id: GROUP }] };
    if (sql.includes('helios_add_group_member')) return { rows: [{ changed: true }] };
    if (sql.includes('helios_remove_group_member')) return { rows: [{ changed: true }] };
    if (sql.includes('helios_delete_group')) return { rows: [{ done: true }] };
    if (sql.includes('count(*)::int AS count FROM group_members')) return { rows: [{ count: 3 }] };
    return { rows: [], rowCount: 0 };
  });
}
const sent = (fn: string) => mockQuery.mock.calls.filter(([t]) => String(t).includes(fn));

describe('Groups routes on core groups', () => {
  let app: Express;
  beforeEach(() => {
    jest.clearAllMocks();
    mockQuery.mockReset();
    group = heliosGroup;
    member = { membership_source: 'assigned', email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee' };
    answer();
    app = express();
    app.use(express.json());
    app.use('/g', accessGroupsRoutes);
  });

  describe('reading', () => {
    it('lists the organization\'s groups, leaving out Microsoft 365 groups (they have their own page)', async () => {
      const res = await request(app).get('/g').expect(200);
      expect(parseCoreReply('groups.list', res.body).data).toHaveLength(1);
      const [sql, params] = mockQuery.mock.calls[0]!;
      expect(String(sql)).toMatch(/external_source IS DISTINCT FROM 'microsoft_365'/);
      expect(params).toEqual(['org-1', 101, 0]);
    });

    it('a group with its members, their role and how they joined', async () => {
      const res = await request(app).get(`/g/${GROUP}`).expect(200);
      expect(parseCoreReply('groups.get', res.body).data.name).toBe('Engineering');
      // Members are core's list beside the group; their address and Google role are on /members/details.
      const members = await request(app).get(`/g/${GROUP}/members`).expect(200);
      expect(parseCoreReply('groups.members.list', members.body).data[0]).toMatchObject({ person_id: PERSON, membership_source: 'assigned' });
      const details = await request(app).get(`/g/${GROUP}/members/details`).expect(200);
      expect(details.body.data[0]).toMatchObject({ role: 'member' });
    });

    it('404 for a group of another organization or none', async () => {
      group = null;
      await request(app).get(`/g/${GROUP}`).expect(404);
    });
  });

  describe('create, change, delete', () => {
    it('creates a Helios group with its details', async () => {
      const res = await request(app).post('/g').send({ name: 'Finance' }).expect(201);
      parseCoreReply('groups.create', res.body);
      expect(sent('INSERT INTO groups')[0]![1]).toEqual(['org-1', 'Finance', null, null, 'admin-1']);
      expect(sent('INSERT INTO helios_group_details')).toHaveLength(1);
    });

    it('a name already taken is 409', async () => {
      mockQuery.mockImplementation(async (text: string) => {
        if (String(text).includes('INSERT INTO groups')) {
          throw Object.assign(new Error('duplicate'), { code: '23505', constraint: 'groups_organization_name_key' });
        }
        return { rows: [] };
      });
      await request(app).post('/g').send({ name: 'Finance' }).expect(409);
    });

    it('a name is required', async () => {
      await request(app).post('/g').send({}).expect(400);
    });

    it('a Google group is changed in Google first; a refusal changes nothing', async () => {
      group = googleGroup;
      google.updateGroup.mockResolvedValue({ success: false, error: 'Not Authorized' });
      await request(app).put(`/g/${GROUP}`).send({ name: 'Sales EMEA' }).expect(502);
      expect(sent('UPDATE groups SET')).toHaveLength(0);

      google.updateGroup.mockResolvedValue({ success: true });
      const changed = await request(app).put(`/g/${GROUP}`).send({ name: 'Sales EMEA' }).expect(200);
      parseCoreReply('groups.update', changed.body);
      expect(google.updateGroup).toHaveBeenCalledWith('org-1', 'gw-1', { name: 'Sales EMEA' });
      expect(sent('UPDATE groups SET')).toHaveLength(1);
    });

    it('a Microsoft 365 group is changed from its own page: 409, nothing changed', async () => {
      group = msGroup;
      await request(app).put(`/g/${GROUP}`).send({ name: 'x' }).expect(409);
      await request(app).delete(`/g/${GROUP}`).expect(409);
      await request(app).post(`/g/${GROUP}/members`).send({ userId: PERSON }).expect(409);
      await request(app).delete(`/g/${GROUP}/members/${PERSON}`).expect(409);
      await request(app).post(`/g/${GROUP}/rules`).send({ field: 'department', operator: 'equals', value: 'x' }).expect(409);
      await request(app).put(`/g/${GROUP}/rules/r1`).send({ value: 'y' }).expect(409);
      await request(app).delete(`/g/${GROUP}/rules/r1`).expect(409);
      await request(app).put(`/g/${GROUP}/membership-type`).send({ membershipType: 'assigned' }).expect(409);
      await request(app).post(`/g/${GROUP}/apply-rules`).expect(409);
      expect(sent('UPDATE groups SET')).toHaveLength(0);
      expect(sent('helios_add_group_member').length + sent('helios_delete_group').length).toBe(0);
    });

    it('delete goes through the audited delete; a Google group is deleted in Google first', async () => {
      await request(app).delete(`/g/${GROUP}`).expect(204);
      expect(sent('helios_delete_group')[0]![1]![0]).toBe(GROUP);
      expect(google.deleteGroup).not.toHaveBeenCalled();

      mockQuery.mockClear();
      group = googleGroup;
      google.deleteGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
      await request(app).delete(`/g/${GROUP}`).expect(502);
      expect(sent('helios_delete_group')).toHaveLength(0);
    });
  });

  describe('members', () => {
    it('adds a person to a Helios group as assigned, through the audited function', async () => {
      const res = await request(app).post(`/g/${GROUP}/members`).send({ userId: PERSON }).expect(201);
      expect(parseCoreReply('groups.members.add', res.body).data).toMatchObject({ group_id: GROUP, person_id: PERSON });
      expect(sent('helios_add_group_member')[0]![1]!.slice(0, 5)).toEqual([GROUP, PERSON, 'admin-1', 'assigned', null]);
      expect(google.addUserToGroup).not.toHaveBeenCalled();
      expect(trackGroupChange).toHaveBeenCalledWith('org-1', GROUP, 'admin-1', 'admin@example.com', 'member_added', expect.anything());
    });

    it('adds to a Google group in Google first, then records a synced member with the role', async () => {
      group = googleGroup;
      google.addUserToGroup.mockResolvedValue({ success: true });
      await request(app).post(`/g/${GROUP}/members`).send({ userId: PERSON, role: 'manager' }).expect(201);
      expect(google.addUserToGroup).toHaveBeenCalledWith('org-1', 'pat@example.com', 'gw-1', 'MANAGER');
      expect(sent('helios_add_group_member')[0]![1]!.slice(0, 5)).toEqual([GROUP, PERSON, 'admin-1', 'synced', 'manager']);
    });

    it('when Google refuses the add, nothing is changed in Helios', async () => {
      group = googleGroup;
      google.addUserToGroup.mockResolvedValue({ success: false, error: 'Not Authorized' });
      const res = await request(app).post(`/g/${GROUP}/members`).send({ userId: PERSON }).expect(502);
      expect(errorReply.parse(res.body).error.message).toMatch(/Nothing was changed/);
      expect(sent('helios_add_group_member')).toHaveLength(0);
    });

    it('a userId is required', async () => {
      await request(app).post(`/g/${GROUP}/members`).send({}).expect(400);
    });

    it('removes a member through the audited removal', async () => {
      await request(app).delete(`/g/${GROUP}/members/${PERSON}`).expect(204);
      expect(sent('helios_remove_group_member')[0]![1]!.slice(0, 3)).toEqual([GROUP, PERSON, 'admin-1']);
      expect(sent('DELETE FROM group_members')).toHaveLength(0);
    });

    it('removing someone who is not a member is 404 and changes nothing', async () => {
      member = null;
      await request(app).delete(`/g/${GROUP}/members/${PERSON}`).expect(404);
      expect(sent('helios_remove_group_member')).toHaveLength(0);
    });

    it('a synced member of a Google group is removed in Google first; an assigned one is not sent to Google', async () => {
      group = googleGroup;
      member = { ...member, membership_source: 'synced' };
      google.removeUserFromGroup.mockResolvedValue({ success: false, error: 'Backend Error' });
      await request(app).delete(`/g/${GROUP}/members/${PERSON}`).expect(502);
      expect(sent('helios_remove_group_member')).toHaveLength(0);

      member = { ...member, membership_source: 'assigned' };
      google.removeUserFromGroup.mockClear();
      await request(app).delete(`/g/${GROUP}/members/${PERSON}`).expect(204);
      expect(google.removeUserFromGroup).not.toHaveBeenCalled();
      expect(sent('helios_remove_group_member')).toHaveLength(1);
    });
  });

  describe('rules', () => {
    it('lists the rules as core rules (the group\'s settings are on the group)', async () => {
      rules.getRules.mockResolvedValue([{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', groupId: GROUP, field: 'department_id',
        operator: 'equals', value: 'd1', sortOrder: 0, createdAt: T, updatedAt: T }]);
      const res = await request(app).get(`/g/${GROUP}/rules`).expect(200);
      expect(parseCoreReply('groups.rules.list', res.body).data[0]).toMatchObject({ field: 'department_id', value: 'd1' });
    });

    it('adds a rule on a listed field', async () => {
      rules.addRule.mockResolvedValue({ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', groupId: GROUP, field: 'department_id',
        operator: 'equals', value: 'd1', sortOrder: 0, createdAt: T, updatedAt: T });
      const res = await request(app).post(`/g/${GROUP}/rules`).send({ field: 'department_id', operator: 'equals', value: 'd1' }).expect(201);
      parseCoreReply('groups.rules.create', res.body);
      expect(rules.addRule).toHaveBeenCalledWith(GROUP, expect.objectContaining({ field: 'department_id' }), 'admin-1');
    });

    it('refuses a field or operator not on the list, and missing fields', async () => {
      await request(app).post(`/g/${GROUP}/rules`).send({ field: 'password_hash', operator: 'equals', value: 'x' }).expect(400);
      await request(app).post(`/g/${GROUP}/rules`).send({ field: 'department' }).expect(400);
      expect(rules.addRule).not.toHaveBeenCalled();
    });

    it('a group from Google or Microsoft 365 cannot have rules', async () => {
      group = googleGroup;
      await request(app).post(`/g/${GROUP}/rules`).send({ field: 'department', operator: 'equals', value: 'x' }).expect(409);
      await request(app).put(`/g/${GROUP}/membership-type`).send({ membershipType: 'dynamic' }).expect(409);
      expect(rules.addRule).not.toHaveBeenCalled();
      expect(rules.setMembershipType).not.toHaveBeenCalled();
    });

    it('deletes a rule; an unknown rule is 404', async () => {
      rules.getRules.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }]);
      rules.deleteRule.mockResolvedValue(true);
      await request(app).delete(`/g/${GROUP}/rules/r1`).expect(204);
      rules.deleteRule.mockResolvedValue(false);
      await request(app).delete(`/g/${GROUP}/rules/r2`).expect(404);
    });

    it('previews who matches', async () => {
      rules.evaluateRules.mockResolvedValue({ matchingUserIds: [PERSON], matchingUserCount: 1 });
      const res = await request(app).post(`/g/${GROUP}/evaluate`).send({}).expect(200);
      expect(res.body.data.matchingUserCount).toBe(1);
    });

    it('applies the rules of a dynamic group only', async () => {
      await request(app).post(`/g/${GROUP}/apply-rules`).expect(400);
      group = { ...heliosGroup, membership_type: 'dynamic' };
      rules.applyRules.mockResolvedValue({ added: 1, removed: 0, unchanged: 2 });
      const res = await request(app).post(`/g/${GROUP}/apply-rules`).expect(200);
      expect(res.body.data).toMatchObject({ added: 1, removed: 0, unchanged: 2 });
      expect(rules.applyRules).toHaveBeenCalledWith(GROUP, 'admin-1', expect.anything());
    });

    it('membership type: assigned or dynamic, and/or, minutes', async () => {
      await request(app).put(`/g/${GROUP}/membership-type`).send({ membershipType: 'static' }).expect(400);
      await request(app).put(`/g/${GROUP}/membership-type`).send({ membershipType: 'dynamic', ruleLogic: 'AND' }).expect(400);
      await request(app).put(`/g/${GROUP}/membership-type`).send({ membershipType: 'dynamic', refreshIntervalMinutes: -5 }).expect(400);
      const res = await request(app).put(`/g/${GROUP}/membership-type`).send({ membershipType: 'dynamic', ruleLogic: 'or', refreshIntervalMinutes: 60 }).expect(200);
      parseCoreReply('groups.update', res.body);
      expect(rules.setMembershipType).toHaveBeenCalledWith(GROUP, 'dynamic', { ruleLogic: 'or', refreshIntervalMinutes: 60 });
    });
  });

  describe('Google Workspace', () => {
    it('reads a Google group\'s members from Google', async () => {
      group = googleGroup;
      google.pullGroupMembers.mockResolvedValue({ success: true, added: 2, removed: 1, unchanged: 3, notInHelios: 1 });
      const res = await request(app).post(`/g/${GROUP}/sync/google`).expect(200);
      expect(google.pullGroupMembers).toHaveBeenCalledWith('org-1', GROUP, 'gw-1');
      expect(res.body.data.message).toMatch(/2 added, 1 removed, 1 member\(s\) not in Helios/);
    });

    it('a Helios group has nothing to read from Google', async () => {
      await request(app).post(`/g/${GROUP}/sync/google`).expect(400);
      expect(google.pullGroupMembers).not.toHaveBeenCalled();
    });

    it('a failed read from Google is 502', async () => {
      group = googleGroup;
      google.pullGroupMembers.mockResolvedValue({ success: false, error: 'Backend Error' });
      await request(app).post(`/g/${GROUP}/sync/google`).expect(502);
    });

    it('sync status counts members in Helios and in Google', async () => {
      group = googleGroup;
      google.getGroupMemberEmails.mockResolvedValue({ success: true, members: ['a', 'b'] });
      const res = await request(app).get(`/g/${GROUP}/sync/status`).expect(200);
      expect(res.body.data).toMatchObject({ externalSource: 'google_workspace', heliosMemberCount: 3, googleMemberCount: 2, syncAvailable: true });
    });

    it('a Helios group has no sync', async () => {
      const res = await request(app).get(`/g/${GROUP}/sync/status`).expect(200);
      expect(res.body.data).toMatchObject({ syncAvailable: false, googleMemberCount: null });
    });
  });

  it('a database error is 500', async () => {
    mockQuery.mockRejectedValue(new Error('connection lost'));
    await request(app).get('/g').expect(500);
  });
});

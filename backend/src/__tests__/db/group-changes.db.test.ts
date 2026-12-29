/**
 * Group changes against a real database (CI "Seed Schema Contract" job).
 * Skipped unless HELIOS_DB_TESTS=1 and DB_* name that database.
 *
 * Google Workspace is a fake admin client (createAdminClient); everything
 * else is real: the group functions, the audit log and the routes.
 *
 *   - A Google group sync reads every page of groups and of members, and a
 *     read that fails part-way removes nothing.
 *   - The role given to a Google group member is the role sent to Google.
 *   - The Google and Microsoft 365 member routes write an outcome row for
 *     every change the provider accepts, and removal needs groups:delete.
 *   - Rule and membership-type changes, and applying rules, are held to the
 *     target rule for every person they would add or remove, need
 *     groups:delete to remove anyone, and are in the audit log.
 *   - A system (mail-forwarding) group's members are not changed by a route.
 */
import { jest, describe, it, expect, beforeAll, afterAll, afterEach } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express, { Express, Router } from 'express';
import request from 'supertest';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(60_000);

const org = randomUUID();
const tag = org.slice(0, 8);
const domain = `gchanges-${tag}.example`;

jest.unstable_mockModule('../../lib/auth.js', () => ({
  reloadAuth: jest.fn(),
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        if (!id) return null;
        return { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } };
      },
    },
  },
}));

const { db } = await import('../../database/connection.js');
const gm = await import('../../lib/group-members.js');
const { googleWorkspaceService } = await import('../../services/google-workspace.service.js');
const { microsoftGraphService } = await import('../../services/microsoft-graph.service.js');

type Page<T> = { items?: T[]; next?: string; fail?: boolean };

/** A fake Directory API client: pages of groups and of members per group, and recorded writes. */
function fakeAdmin(opts: {
  groups?: Array<Page<any>>;
  members?: Record<string, Array<Page<any>>>;
  existing?: Set<string>;
}) {
  const calls = { insert: [] as any[], patch: [] as any[], remove: [] as any[], groupPages: 0, memberPages: 0 };
  const page = <T>(pages: Array<Page<T>>, token: string | undefined, key: 'groups' | 'members') => {
    const i = token ? Number(token.replace('p', '')) : 0;
    const p = pages[i];
    if (!p || p.fail) throw new Error('backend error on page ' + i);
    return { data: { [key]: p.items ?? [], nextPageToken: p.next } };
  };
  const admin = {
    groups: {
      list: async (params: { pageToken?: string }) => {
        calls.groupPages++;
        return page(opts.groups ?? [{}], params.pageToken, 'groups');
      },
    },
    members: {
      list: async (params: { groupKey: string; pageToken?: string }) => {
        calls.memberPages++;
        return page(opts.members?.[params.groupKey] ?? [{}], params.pageToken, 'members');
      },
      insert: async (params: any) => {
        calls.insert.push(params);
        if (opts.existing?.has(params.requestBody.email)) throw new Error('Member already exists.');
        return { data: {} };
      },
      patch: async (params: any) => {
        calls.patch.push(params);
        return { data: {} };
      },
      delete: async (params: any) => {
        calls.remove.push(params);
        return { data: {} };
      },
    },
  };
  return { admin, calls };
}

run('Group changes (real database)', () => {
  const ids = { owner: '', admin: '', tech: '', ana: '', ben: '', cleo: '' };
  const email = (name: string) => `${name}@${domain}`;
  let groupsApi: Express;
  let googleApi: Express;
  let microsoftApi: Express;

  async function person(name: string, account = false): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email)
       VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [id, org, name, email(name)],
    );
    if (account) {
      const { createAccount } = await import('../../lib/accounts.js');
      await createAccount({ personId: id, organizationId: org, email: email(name), status: 'active' });
    }
    return id;
  }

  async function group(name: string, extra: { source?: string; externalId?: string; dynamic?: boolean; old?: boolean } = {}): Promise<string> {
    const r = await db.query(
      `INSERT INTO groups (organization_id, name, membership_type, external_source, external_id, email)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [org, `${name} ${tag}`, extra.dynamic ? 'dynamic' : 'assigned', extra.source ?? null, extra.externalId ?? null,
       extra.externalId ? `${extra.externalId}@${domain}` : null],
    );
    if (extra.old) await db.query(`UPDATE groups SET created_at = now() - interval '1 hour' WHERE id = $1`, [r.rows[0].id]);
    return r.rows[0].id;
  }

  const members = async (groupId: string) =>
    (await db.query('SELECT person_id FROM group_members WHERE group_id = $1', [groupId])).rows
      .map((r: { person_id: string }) => r.person_id).sort();
  const groupExists = async (groupId: string) =>
    (await db.query('SELECT count(*)::int AS n FROM groups WHERE id = $1', [groupId])).rows[0].n === 1;
  const auditRows = async (action: string, where: string, args: unknown[]) =>
    (await db.query(
      `SELECT action, outcome, target_id, changes_before, changes_after FROM audit_logs
        WHERE organization_id = $1 AND action = $2 AND ${where} ORDER BY chain_seq`,
      [org, action, ...args],
    )).rows;
  const as = (who: string) => ({ Cookie: `session=${who}` });
  const useAdmin = (admin: unknown) =>
    jest.spyOn(googleWorkspaceService as any, 'createAdminClient').mockImplementation(() => admin);

  beforeAll(async () => {
    const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
    const { bootstrapOwner } = await import('../../lib/accounts.js');
    await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Group changes test', $2)`, [org, domain]);
    await db.query('SELECT core_create_built_in_roles($1)', [org]);
    await syncBuiltInRoles(db, org);
    ids.owner = await person('owner', true);
    await bootstrapOwner(ids.owner, org);
    ids.admin = await person('admin', true);
    await setBuiltInRole(ids.admin, 'admin', ids.owner);
    ids.tech = await person('tech', true);
    await setBuiltInRole(ids.tech, 'technician', ids.admin);
    ids.ana = await person('ana');
    ids.ben = await person('ben');
    ids.cleo = await person('cleo');
    // A Google connection whose key is never used: the admin client is faked.
    await db.query(
      `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain)
       VALUES ($1, $2, $3, $4)`,
      [org, JSON.stringify({ client_email: `sa@${domain}`, private_key: 'unused' }), email('admin'), domain],
    );

    const mount = async (path: string) => {
      const { default: router } = (await import(path)) as { default: Router };
      const app = express();
      app.use(express.json());
      app.use('/r', router);
      return app;
    };
    groupsApi = await mount('../../routes/access-groups.routes.js');
    googleApi = await mount('../../routes/google-workspace.routes.js');
    microsoftApi = await mount('../../routes/microsoft.routes.js');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await db.close();
  });

  describe('Google group sync reads every page', () => {
    it('groups and members on a second page are kept and synced', async () => {
      const kept = await group('Second page group', { source: 'google_workspace', externalId: `p2-${tag}`, old: true });
      const { admin } = fakeAdmin({
        groups: [
          { items: [{ id: `p1-${tag}`, name: `Page one ${tag}`, email: `p1-${tag}@${domain}` }], next: 'p1' },
          { items: [{ id: `p2-${tag}`, name: `Second page group ${tag}`, email: `p2-${tag}@${domain}` }] },
        ],
        members: {
          [`p1-${tag}`]: [{ items: [{ email: email('ana'), role: 'MEMBER' }], next: 'p1' }, { items: [{ email: email('ben'), role: 'OWNER' }] }],
        },
      });
      useAdmin(admin);

      const result = await googleWorkspaceService.syncGroups(org);
      expect(result.success).toBe(true);
      expect(await groupExists(kept)).toBe(true);
      const p1 = (await db.query(`SELECT id FROM groups WHERE organization_id = $1 AND external_id = $2`, [org, `p1-${tag}`])).rows[0].id;
      expect(await members(p1)).toEqual([ids.ana, ids.ben].sort());
    });

    it('a page of groups that fails removes no group and no member', async () => {
      const g1 = await group('Listed', { source: 'google_workspace', externalId: `f1-${tag}`, old: true });
      const g2 = await group('Unlisted', { source: 'google_workspace', externalId: `f2-${tag}`, old: true });
      await gm.addGroupMember({ groupId: g1, personId: ids.ana, actorId: null, source: 'synced' });
      const { admin } = fakeAdmin({
        groups: [{ items: [{ id: `f1-${tag}`, name: `Listed ${tag}`, email: `f1-${tag}@${domain}` }], next: 'p1' }, { fail: true }],
        members: { [`f1-${tag}`]: [{ items: [] }] },
      });
      useAdmin(admin);

      const result = await googleWorkspaceService.syncGroups(org);
      expect(result.success).toBe(false);
      expect(await groupExists(g2)).toBe(true);
      expect(await members(g1)).toEqual([ids.ana]);
    });

    it('a page of members that fails removes no member', async () => {
      const g = await group('Members fail', { source: 'google_workspace', externalId: `m1-${tag}`, old: true });
      await gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: null, source: 'synced' });
      await gm.addGroupMember({ groupId: g, personId: ids.ben, actorId: null, source: 'synced' });
      const { admin } = fakeAdmin({
        groups: [{ items: [{ id: `m1-${tag}`, name: `Members fail ${tag}`, email: `m1-${tag}@${domain}` }] }],
        members: { [`m1-${tag}`]: [{ items: [{ email: email('ana') }], next: 'p1' }, { fail: true }] },
      });
      useAdmin(admin);

      const result = await googleWorkspaceService.syncGroups(org);
      expect(result.success).toBe(true);
      expect(await members(g)).toEqual([ids.ana, ids.ben].sort());

      // The single-group pull on the Groups page is held the same way.
      const pulled = await googleWorkspaceService.pullGroupMembers(org, g, `m1-${tag}`);
      expect(pulled.success).toBe(false);
      expect(await members(g)).toEqual([ids.ana, ids.ben].sort());
    });
  });

  describe('the member role reaches Google', () => {
    it('adding with a role sends that role, and an existing member is given it', async () => {
      const g = await group('Roles', { source: 'google_workspace', externalId: `r-${tag}` });
      const { admin, calls } = fakeAdmin({ existing: new Set([email('ben')]) });
      useAdmin(admin);

      const added = await request(groupsApi).post(`/r/${g}/members`).set(as(ids.admin)).send({ userId: ids.ana, role: 'owner' });
      expect(added.status).toBeLessThan(300);
      expect(calls.insert[0].requestBody).toEqual({ email: email('ana'), role: 'OWNER' });

      const existing = await request(groupsApi).post(`/r/${g}/members`).set(as(ids.admin)).send({ userId: ids.ben, role: 'manager' });
      expect(existing.status).toBeLessThan(300);
      expect(calls.patch[0]).toMatchObject({ memberKey: email('ben'), requestBody: { role: 'MANAGER' } });

      const roles = (await db.query(
        'SELECT person_id, role FROM helios_group_member_roles WHERE group_id = $1', [g],
      )).rows.reduce((m: Record<string, string>, r: any) => ({ ...m, [r.person_id]: r.role }), {});
      expect(roles).toEqual({ [ids.ana]: 'owner', [ids.ben]: 'manager' });
    });
  });

  describe('provider member routes', () => {
    it('Google: a change to a group Helios does not have yet is audited', async () => {
      const { admin } = fakeAdmin({});
      useAdmin(admin);
      const key = `unknown-${tag}@${domain}`;
      const r = await request(googleApi).post(`/r/groups/${encodeURIComponent(key)}/members`)
        .set(as(ids.admin)).send({ email: email('ana'), role: 'MEMBER' });
      expect(r.status).toBeLessThan(300);
      const rows = await auditRows('group_member.add', `changes_before->>'googleGroup' = $3`, [key]);
      expect(rows.map((x: any) => x.outcome)).toEqual(['success']);
    });

    it('Google: a change that leaves Helios unchanged is audited', async () => {
      const g = await group('No change', { source: 'google_workspace', externalId: `nc-${tag}` });
      await gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: null, source: 'synced', role: 'member' });
      const { admin } = fakeAdmin({});
      useAdmin(admin);
      const r = await request(googleApi).post(`/r/groups/nc-${tag}/members`)
        .set(as(ids.admin)).send({ email: email('ana') });
      expect(r.status).toBeLessThan(300);
      const rows = await auditRows('group_member.add', 'target_id = $3', [g]);
      // The earlier add (by the database) and this request's outcome row.
      expect(rows).toHaveLength(2);
      expect(rows[1].changes_after).toMatchObject({ heliosCopy: 'unchanged' });
    });

    it('Google: removing a member needs groups:delete', async () => {
      const g = await group('Remove perm', { source: 'google_workspace', externalId: `rp-${tag}` });
      await gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: null, source: 'synced' });
      const { admin, calls } = fakeAdmin({});
      useAdmin(admin);
      const r = await request(googleApi).delete(`/r/groups/rp-${tag}/members/${encodeURIComponent(email('ana'))}?organization_id=${org}`)
        .set(as(ids.tech));
      expect(r.status).toBe(403);
      expect(calls.remove).toHaveLength(0);
      expect(await members(g)).toEqual([ids.ana]);
    });

    it('Microsoft 365: a change to a group Helios does not have yet is audited, and removal needs groups:delete', async () => {
      const msGroup = (await db.query(
        `INSERT INTO ms_synced_groups (organization_id, ms_id, display_name) VALUES ($1, $2, $3) RETURNING id`,
        [org, `msg-${tag}`, `MS ${tag}`],
      )).rows[0].id;
      const msUser = (await db.query(
        `INSERT INTO ms_synced_users (organization_id, ms_id, upn) VALUES ($1, $2, $3) RETURNING id`,
        [org, `msu-${tag}`, email('ana')],
      )).rows[0].id;
      jest.spyOn(microsoftGraphService, 'initialize').mockResolvedValue(true);
      const add = jest.spyOn(microsoftGraphService, 'addGroupMember').mockResolvedValue(undefined);
      const remove = jest.spyOn(microsoftGraphService, 'removeGroupMember').mockResolvedValue(undefined);

      const r = await request(microsoftApi).post(`/r/groups/${msGroup}/members`).set(as(ids.admin)).send({ microsoft_account_id: msUser });
      expect(r.status).toBeLessThan(300);
      expect(add).toHaveBeenCalledTimes(1);
      const rows = await auditRows('group_member.add', `changes_before->>'microsoftGroup' = $3`, [`msg-${tag}`]);
      expect(rows.map((x: any) => x.outcome)).toEqual(['success']);

      const denied = await request(microsoftApi).delete(`/r/groups/${msGroup}/members/${msUser}`).set(as(ids.tech));
      expect(denied.status).toBe(403);
      expect(remove).not.toHaveBeenCalled();
    });
  });

  describe('rules are held to the target rule', () => {
    it('an admin cannot add a rule that would add the owner; the refusal is audited', async () => {
      const g = await group('Rule target', { dynamic: true });
      const r = await request(groupsApi).post(`/r/${g}/rules`).set(as(ids.admin))
        .send({ field: 'email', operator: 'equals', value: email('owner') });
      expect(r.status).toBe(403);
      expect(r.body.error?.code).toBe('owner_only');
      expect((await db.query('SELECT count(*)::int AS n FROM group_rules WHERE group_id = $1', [g])).rows[0].n).toBe(0);
      expect((await auditRows('group_rule.create', 'target_id = $3', [g])).map((x: any) => x.outcome)).toEqual(['failure']);

      const ok = await request(groupsApi).post(`/r/${g}/rules`).set(as(ids.admin))
        .send({ field: 'email', operator: 'equals', value: email('ana') });
      expect(ok.status).toBe(201);
      expect((await auditRows('group_rule.create', 'target_id = $3', [g])).map((x: any) => x.outcome)).toEqual(['failure', 'success']);
    });

    it('applying rules that would add the owner is refused for an admin', async () => {
      const g = await group('Apply target', { dynamic: true });
      await db.query(`INSERT INTO group_rules (group_id, field, operator, value) VALUES ($1, 'email', 'equals', $2)`, [g, email('owner')]);
      const r = await request(groupsApi).post(`/r/${g}/apply-rules`).set(as(ids.admin));
      expect(r.status).toBe(403);
      expect(r.body.error?.code).toBe('owner_only');
      expect(await members(g)).toEqual([]);
    });

    it('a rule change that would remove a member needs groups:delete', async () => {
      const g = await group('Rule removal', { dynamic: true });
      const rule = (await db.query(
        `INSERT INTO group_rules (group_id, field, operator, value) VALUES ($1, 'email', 'equals', $2) RETURNING id`,
        [g, email('ana')],
      )).rows[0].id;
      await gm.evaluateGroup({ groupId: g, actorId: null });
      expect(await members(g)).toEqual([ids.ana]);

      const r = await request(groupsApi).put(`/r/${g}/rules/${rule}`).set(as(ids.tech)).send({ value: email('ben') });
      expect(r.status).toBe(403);
      expect(r.body.error?.details?.permission).toBe('groups:delete');
      const kept = await db.query('SELECT value FROM group_rules WHERE id = $1', [rule]);
      expect(kept.rows[0].value).toBe(email('ana'));

      const t = await request(groupsApi).put(`/r/${g}/membership-type`).set(as(ids.admin)).send({ membershipType: 'dynamic', ruleLogic: 'or' });
      expect(t.status).toBeLessThan(300);
      expect((await auditRows('group.membership_type', 'target_id = $3', [g])).map((x: any) => x.outcome)).toEqual(['success']);
    });
  });

  describe('system groups', () => {
    it('a route does not change a mail-forwarding group\'s members', async () => {
      const g = await group('Forwarding', { source: 'google_workspace', externalId: `fw-${tag}` });
      await db.query('UPDATE groups SET is_system = true WHERE id = $1', [g]);
      await gm.addGroupMember({ groupId: g, personId: ids.ana, actorId: null, source: 'synced' });
      const { admin, calls } = fakeAdmin({});
      useAdmin(admin);

      const add = await request(groupsApi).post(`/r/${g}/members`).set(as(ids.admin)).send({ userId: ids.ben });
      expect(add.status).toBe(409);
      const remove = await request(groupsApi).delete(`/r/${g}/members/${ids.ana}`).set(as(ids.admin));
      expect(remove.status).toBe(409);
      const viaGoogle = await request(googleApi).post(`/r/groups/fw-${tag}/members`).set(as(ids.admin)).send({ email: email('cleo') });
      expect(viaGoogle.status).toBe(409);
      expect(calls.insert).toHaveLength(0);
      expect(await members(g)).toEqual([ids.ana]);
    });
  });
});

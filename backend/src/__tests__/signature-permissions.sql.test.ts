/**
 * The SQL behind Signatures > Permissions.
 *
 * The database is replaced with a recorder here, and a recorder accepts any
 * text, so these are checks on the text of each statement, not proof that it
 * runs. The proof is backend/database/tests/signature-permissions.integration.test.sql,
 * which CI runs against Postgres with the seed and every migration applied.
 * The last test in this file ties the two together: every statement the
 * service sends has to be in that file, word for word.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const query = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>>();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { signaturePermissionsService: service } = await import('../services/signature-permissions.service.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const INTEGRATION_TEST = join(HERE, '..', '..', 'database', 'tests', 'signature-permissions.integration.test.sql');

const ORG = 'org-1';
const USER = 'user-1';

const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim();

/** The statements sent since the last reset, with whitespace collapsed. */
const sent = () => query.mock.calls.map(([text]) => flat(text));

// One row that satisfies every reader in the service.
const ROW = {
  id: 'row-1',
  role: 'user',
  count: '0',
  total: '0',
  org_admins: '0',
  with_explicit: '0',
  level_admin: '0',
  level_designer: '0',
  level_campaign_manager: '0',
  level_helpdesk: '0',
  level_viewer: '0',
  level: 'viewer',
  has_permission: false,
};

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [ROW], rowCount: 1 });
});

describe('listing people with their level', () => {
  it('sorts on a column, not on a SELECT-list alias inside an expression', async () => {
    await service.getOrganizationPermissions(ORG);
    const [sql] = sent();

    const orderBy = sql.slice(sql.indexOf('ORDER BY'));
    expect(orderBy).toContain('CASE usp.effective_permission');
    // Postgres refuses `ORDER BY CASE effective_permission ...` when
    // effective_permission is only a name given in the SELECT list.
    expect(orderBy).not.toMatch(/(?<![.\w])effective_permission\b/);
  });

  it('does not compute a column under a name it then filters or sorts on', async () => {
    await service.getOrganizationPermissions(ORG, { permissionLevel: 'designer' });
    const [sql] = sent();
    expect(sql).not.toMatch(/\bAS effective_permission\b/i);
  });

  it('sends one statement whatever the options, with the options as parameters', async () => {
    await service.getOrganizationPermissions(ORG);
    await service.getOrganizationPermissions(ORG, { includeInactive: true, permissionLevel: 'helpdesk' });

    const [first, second] = sent();
    expect(second).toBe(first);
    expect(query.mock.calls[0][1]).toEqual([ORG, false, null]);
    expect(query.mock.calls[1][1]).toEqual([ORG, true, 'helpdesk']);
  });

  it('treats an empty level filter as no filter', async () => {
    await service.getOrganizationPermissions(ORG, { permissionLevel: '' as any });
    expect(query.mock.calls[0][1]).toEqual([ORG, false, null]);
  });

  it('leaves out deleted people', async () => {
    await service.getOrganizationPermissions(ORG);
    expect(sent()[0]).toContain('ou.deleted_at IS NULL');
  });
});

describe('counting people by level', () => {
  it('takes is_active and deleted_at from organization_users, which has them', async () => {
    await service.getPermissionStats(ORG);
    const [sql] = sent();

    expect(sql).toContain('FROM user_signature_permissions usp JOIN organization_users ou ON ou.id = usp.user_id');
    expect(sql).toContain('ou.is_active = true');
    expect(sql).toContain('ou.deleted_at IS NULL');
  });

  it('names no column the user_signature_permissions view lacks', async () => {
    await service.getPermissionStats(ORG);
    const [sql] = sent();

    // The view has no is_active and no role. Unqualified, or qualified with
    // the view's alias, either one fails with "column does not exist".
    expect(sql).not.toMatch(/(?<![.\w])(is_active|role)\b/);
    expect(sql).not.toMatch(/\busp\.(is_active|role|deleted_at|notes)\b/);
  });

  it('returns numbers', async () => {
    query.mockResolvedValue({
      rows: [{ ...ROW, total: '4', org_admins: '1', with_explicit: '1', level_admin: '1', level_designer: '1', level_viewer: '2' }],
      rowCount: 1,
    });
    await expect(service.getPermissionStats(ORG)).resolves.toEqual({
      total: 4,
      byLevel: { admin: 1, designer: 1, campaign_manager: 0, helpdesk: 0, viewer: 2 },
      withExplicit: 1,
      orgAdmins: 1,
    });
  });
});

describe('reading one person', () => {
  it('asks for the person inside the organisation and maps the row', async () => {
    query.mockResolvedValue({
      rows: [{
        user_id: USER, email: 'ben@example.test', first_name: 'Ben', last_name: 'Baker', role: 'user',
        is_active: true, effective_permission: 'designer', explicit_permission: 'designer',
        granted_by: 'admin-1', granter_name: 'Ada Admin', granted_at: 'then', expires_at: null,
        notes: 'note', is_org_admin: false,
      }],
      rowCount: 1,
    });

    const result = await service.getUserPermission(USER, ORG);

    expect(query.mock.calls[0][1]).toEqual([ORG, USER]);
    expect(result).toEqual({
      userId: USER, email: 'ben@example.test', firstName: 'Ben', lastName: 'Baker', role: 'user',
      isActive: true, effectivePermission: 'designer', explicitPermission: 'designer',
      grantedBy: 'admin-1', granterName: 'Ada Admin', grantedAt: 'then', expiresAt: null,
      notes: 'note', isOrgAdmin: false,
    });
  });

  it('returns null when there is no such person', async () => {
    query.mockResolvedValue({ rows: [], rowCount: 0 });
    await expect(service.getUserPermission(USER, ORG)).resolves.toBeNull();
  });
});

describe('granting a level', () => {
  it('moves the grant date and switches the grant on when it changes an existing one', async () => {
    await service.grantPermission(ORG, { userId: USER, permissionLevel: 'designer' }, 'admin-1');
    const upsert = sent().find((sql) => sql.startsWith('INSERT INTO signature_permissions'))!;

    expect(upsert).toContain('ON CONFLICT (organization_id, user_id)');
    expect(upsert).toContain('granted_at = NOW()');
    expect(upsert).toContain('is_active = true');
  });
});

describe('every statement is one CI runs against Postgres', () => {
  it('is in signature-permissions.integration.test.sql word for word', async () => {
    await service.getOrganizationPermissions(ORG, { includeInactive: true, permissionLevel: 'designer' });
    await service.getUserPermission(USER, ORG);
    await service.getPermissionStats(ORG);
    await service.getEffectivePermissionLevel(USER);
    await service.hasPermission(USER, 'designer');
    await service.grantPermission(ORG, { userId: USER, permissionLevel: 'designer' }, 'admin-1');
    await service.revokePermission(ORG, USER);
    await service.getAuditLog(ORG);
    await service.getAuditLog(ORG, { userId: USER });

    const statements = [...new Set(sent())];
    // list, one person, counts, level, has-level, grant check, grant, revoke,
    // and the history count and page, each with and without a person.
    expect(statements).toHaveLength(12);

    const integrationTest = flat(readFileSync(INTEGRATION_TEST, 'utf8'));
    const missing = statements.filter((sql) => !integrationTest.includes(`AS ${sql};`));
    expect(missing).toEqual([]);
  });
});

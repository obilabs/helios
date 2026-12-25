import { jest, describe, it, expect, beforeEach } from '@jest/globals';

// The scan must list each account's own files. Listing as the admin alone
// misses every file another user owns and has not shared with the admin.

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const ADMIN = 'admin@corp.test';

const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery },
}));

jest.unstable_mockModule('../services/gw-credentials.js', () => ({
  decodeServiceAccountKey: () => ({ client_email: 'sa@project.test', private_key: 'unused' }),
}));

// The JWT only carries the impersonated subject through to the fake Drive client.
jest.unstable_mockModule('google-auth-library', () => ({
  JWT: class {
    subject: string;
    constructor(opts: { subject: string }) {
      this.subject = opts.subject;
    }
  },
}));

type FakeFile = {
  id: string;
  name: string;
  owner: string;
  permissions: Array<{ id: string; type: string; role: string; emailAddress?: string; domain?: string }>;
};

let filesByOwner: Record<string, FakeFile[]> = {};
let failFor: Record<string, string> = {};
const listCalls: Array<{ subject: string; q: string; corpora?: string }> = [];
const deleteCalls: Array<{ subject: string; fileId: string; permissionId: string }> = [];
// Order of Google deletes and audit writes, to check the record comes first.
const sequence: string[] = [];
let deleteError: string | null = null;
let auditRequiredFails = false;
const auditRows: Array<Record<string, any>> = [];

jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  AuditActions: {
    SECURITY_SHARE_REVOKE_REQUESTED: 'security.share.revoke.requested',
    SECURITY_SHARE_REVOKE: 'security.share.revoke',
  },
  securityAudit: {
    logRequired: async (entry: Record<string, any>) => {
      if (auditRequiredFails) throw new Error('audit table unavailable');
      sequence.push(entry.action);
      auditRows.push(entry);
      return 'row-id';
    },
    log: async (entry: Record<string, any>) => {
      sequence.push(entry.action);
      auditRows.push(entry);
      return 'row-id';
    },
  },
}));

// Events for the Security Events page: one per share that was really removed.
const securityEvents: Array<Record<string, any>> = [];
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({
  activityTracker: {
    track: async (event: Record<string, any>) => {
      securityEvents.push(event);
    },
  },
}));

jest.unstable_mockModule('googleapis', () => ({
  google: {
    drive: ({ auth }: { auth: { subject: string } }) => ({
      files: {
        get: async (params: { fileId: string }) => {
          const file = Object.values(filesByOwner).flat().find(f => f.id === params.fileId);
          if (!file) throw new Error('File not found');
          return { data: { name: file.name } };
        },
        list: async (params: { q: string; corpora?: string }) => {
          listCalls.push({ subject: auth.subject, q: params.q, corpora: params.corpora });
          if (failFor[auth.subject]) throw new Error(failFor[auth.subject]);
          // An account sees the files it owns. The allDrives pass adds nothing here.
          const files = params.corpora === 'user' ? filesByOwner[auth.subject] || [] : [];
          return {
            data: {
              files: files.map(f => ({
                id: f.id,
                name: f.name,
                mimeType: 'application/vnd.google-apps.document',
                owners: [{ emailAddress: f.owner }],
                permissions: f.permissions,
              })),
            },
          };
        },
      },
      permissions: {
        delete: async (params: { fileId: string; permissionId: string }) => {
          sequence.push('google.delete');
          if (deleteError) throw new Error(deleteError);
          deleteCalls.push({ subject: auth.subject, ...params });
          return {};
        },
        get: async (params: { fileId: string; permissionId: string }) => {
          const file = Object.values(filesByOwner).flat().find(f => f.id === params.fileId);
          const perm = file?.permissions.find(p => p.id === params.permissionId);
          if (!perm) throw new Error('Permission not found');
          return { data: perm };
        },
      },
    }),
  },
}));

const ACTOR = { id: 'admin-user-id', email: ADMIN, requestId: 'req-1' };

const { driveSharingAuditService } = await import('../services/drive-sharing-audit.service.js');

function mockDatabase(users: Array<{ email: string; is_suspended: boolean }>) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('service_account_key')) return { rows: [{ service_account_key: 'x' }] };
    if (sql.includes('admin_email')) return { rows: [{ admin_email: ADMIN, domain: 'corp.test' }] };
    if (sql.includes('FROM organizations')) return { rows: [{ domain: 'corp.test' }] };
    if (sql.includes('gw_synced_users')) return { rows: users };
    return { rows: [] };
  });
}

describe('external sharing scan', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    filesByOwner = {};
    failFor = {};
    listCalls.length = 0;
    deleteCalls.length = 0;
    sequence.length = 0;
    auditRows.length = 0;
    deleteError = null;
    auditRequiredFails = false;
  });

  it('finds external shares on files owned by a user other than the admin', async () => {
    mockDatabase([
      { email: ADMIN, is_suspended: false },
      { email: 'staff@corp.test', is_suspended: false },
    ]);
    filesByOwner['staff@corp.test'] = [
      {
        id: 'file-1',
        name: 'Shared outside',
        owner: 'staff@corp.test',
        permissions: [
          { id: 'p-owner', type: 'user', role: 'owner', emailAddress: 'staff@corp.test' },
          { id: 'p-ext', type: 'user', role: 'reader', emailAddress: 'someone@gmail.com' },
        ],
      },
      {
        id: 'file-2',
        name: 'Public link',
        owner: 'staff@corp.test',
        permissions: [{ id: 'p-any', type: 'anyone', role: 'reader' }],
      },
    ];

    const result = await driveSharingAuditService.scanForExternalSharing(ORG_ID);

    expect(result.success).toBe(true);
    expect(result.shares?.map(s => s.permission_id).sort()).toEqual(['p-any', 'p-ext']);
    expect(result.summary?.shared_with_anyone).toBe(1);
    expect(result.summary?.shared_with_personal_accounts).toBe(1);
    expect(result.summary?.accounts_scanned).toBe(2);
    expect(result.summary?.accounts_not_scanned).toEqual([]);
    expect(result.summary?.truncated).toBe(false);
    expect(listCalls.filter(c => c.corpora === 'user').map(c => c.subject).sort()).toEqual([
      ADMIN,
      'staff@corp.test',
    ]);
  });

  it('uses the Workspace domains when the organization record has a different domain', async () => {
    // The Helios organization was set up as old.test; the Google Workspace and
    // every account use corp.test. Every account must still be scanned, and
    // sharing between corp.test accounts is not external.
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('service_account_key')) return { rows: [{ service_account_key: 'x' }] };
      if (sql.includes('FROM gw_credentials') && sql.includes('domain')) return { rows: [{ domain: 'corp.test', admin_email: ADMIN }] };
      if (sql.includes('admin_email')) return { rows: [{ admin_email: ADMIN, domain: 'corp.test' }] };
      if (sql.includes('FROM organizations')) return { rows: [{ domain: 'old.test' }] };
      if (sql.includes('DISTINCT') && sql.includes('gw_synced_users')) return { rows: [{ domain: 'corp.test' }] };
      if (sql.includes('gw_synced_users')) return { rows: [{ email: ADMIN, is_suspended: false }, { email: 'staff@corp.test', is_suspended: false }] };
      return { rows: [] };
    });
    filesByOwner['staff@corp.test'] = [
      {
        id: 'file-1',
        name: 'Shared inside and outside',
        owner: 'staff@corp.test',
        permissions: [
          { id: 'p-owner', type: 'user', role: 'owner', emailAddress: 'staff@corp.test' },
          { id: 'p-internal', type: 'user', role: 'writer', emailAddress: 'colleague@corp.test' },
          { id: 'p-ext', type: 'user', role: 'reader', emailAddress: 'someone@yahoo.com' },
          { id: 'p-any', type: 'anyone', role: 'reader' },
        ],
      },
    ];

    const result = await driveSharingAuditService.scanForExternalSharing(ORG_ID);

    expect(result.success).toBe(true);
    expect(result.shares?.map(s => s.permission_id).sort()).toEqual(['p-any', 'p-ext']);
    expect(listCalls.filter(c => c.corpora === 'user').map(c => c.subject).sort()).toEqual([ADMIN, 'staff@corp.test']);
  });

  it('reports suspended and failing accounts instead of returning a clean result', async () => {
    mockDatabase([
      { email: 'gone@corp.test', is_suspended: true },
      { email: 'broken@corp.test', is_suspended: false },
    ]);
    failFor['broken@corp.test'] = 'unauthorized_client';

    const result = await driveSharingAuditService.scanForExternalSharing(ORG_ID);

    expect(result.success).toBe(true);
    const notScanned = result.summary?.accounts_not_scanned?.map(a => a.email).sort();
    expect(notScanned).toEqual(['broken@corp.test', 'gone@corp.test']);
    expect(listCalls.some(c => c.subject === 'gone@corp.test')).toBe(false);
  });

  it('never impersonates an address outside the organization domain', async () => {
    mockDatabase([{ email: 'outsider@other.test', is_suspended: false }]);

    await driveSharingAuditService.scanForExternalSharing(ORG_ID);

    expect(listCalls.some(c => c.subject === 'outsider@other.test')).toBe(false);
  });

  it('marks the scan truncated when the file limit is reached', async () => {
    mockDatabase([{ email: 'staff@corp.test', is_suspended: false }]);
    filesByOwner[ADMIN] = [
      { id: 'a-1', name: 'One', owner: ADMIN, permissions: [] },
      { id: 'a-2', name: 'Two', owner: ADMIN, permissions: [] },
    ];

    const result = await driveSharingAuditService.scanForExternalSharing(ORG_ID, { maxFiles: 1 });

    expect(result.summary?.truncated).toBe(true);
    expect(result.summary?.accounts_not_scanned?.map(a => a.email)).toEqual(['staff@corp.test']);
  });

  it('revokes as the file owner, and refuses an owner outside the organization', async () => {
    mockDatabase([]);

    const ok = await driveSharingAuditService.revokeAccess(ORG_ID, 'file-1', 'p-ext', 'staff@corp.test', ACTOR);
    expect(ok.success).toBe(true);
    expect(deleteCalls).toEqual([{ subject: 'staff@corp.test', fileId: 'file-1', permissionId: 'p-ext', supportsAllDrives: true }]);

    const refused = await driveSharingAuditService.revokeAccess(ORG_ID, 'file-1', 'p-ext', 'x@other.test', ACTOR);
    expect(refused.success).toBe(false);
    expect(deleteCalls).toHaveLength(1);
  });
});

describe('removing a share is recorded (2026-12-05)', () => {
  const sharedFile = (): FakeFile => ({
    id: 'file-9',
    name: 'Payroll 2026',
    owner: 'staff@corp.test',
    permissions: [{ id: 'p-out', type: 'user', role: 'writer', emailAddress: 'friend@gmail.test' }],
  });

  beforeEach(() => {
    mockQuery.mockReset();
    filesByOwner = { 'staff@corp.test': [sharedFile()] };
    failFor = {};
    deleteCalls.length = 0;
    sequence.length = 0;
    auditRows.length = 0;
    securityEvents.length = 0;
    deleteError = null;
    auditRequiredFails = false;
    mockDatabase([]);
  });

  it('records who lost access to which file, before and after the removal', async () => {
    const result = await driveSharingAuditService.revokeAccess(ORG_ID, 'file-9', 'p-out', 'staff@corp.test', ACTOR);

    expect(result.success).toBe(true);
    expect(sequence).toEqual(['security.share.revoke.requested', 'google.delete', 'security.share.revoke']);
    const [requested, outcome] = auditRows;
    expect(requested).toMatchObject({
      organizationId: ORG_ID,
      actorId: 'admin-user-id',
      actorEmail: ADMIN,
      targetType: 'drive_permission',
      targetIdentifier: 'Payroll 2026 (file-9), shared with friend@gmail.test as writer',
      requestId: 'req-1',
      changesBefore: {
        fileId: 'file-9',
        permissionId: 'p-out',
        owner: 'staff@corp.test',
        fileName: 'Payroll 2026',
        sharedWith: 'friend@gmail.test',
        shareType: 'user',
        role: 'writer',
      },
    });
    expect(outcome).toMatchObject({ action: 'security.share.revoke', outcome: 'success', requestId: 'req-1' });
    // And one event for the Security Events page, naming the same file and holder.
    expect(securityEvents).toHaveLength(1);
    expect(securityEvents[0]).toMatchObject({
      organizationId: ORG_ID,
      actorId: 'admin-user-id',
      type: 'share.revoked',
      description: `${ADMIN} removed access to Payroll 2026 (file-9), shared with friend@gmail.test as writer`,
    });
  });

  it('names a link share as anyone with the link', async () => {
    filesByOwner['staff@corp.test'][0].permissions = [{ id: 'p-any', type: 'anyone', role: 'reader' }];
    await driveSharingAuditService.revokeAccess(ORG_ID, 'file-9', 'p-any', 'staff@corp.test', ACTOR);
    expect(auditRows[0].changesBefore).toMatchObject({ sharedWith: 'anyone with the link', shareType: 'anyone' });
  });

  it('does not remove the share when the record cannot be written', async () => {
    auditRequiredFails = true;

    const result = await driveSharingAuditService.revokeAccess(ORG_ID, 'file-9', 'p-out', 'staff@corp.test', ACTOR);

    expect(result.success).toBe(false);
    expect(result.error).toBe('Not revoked: the action could not be recorded in the audit log. Nothing was changed.');
    expect(sequence).not.toContain('google.delete');
    expect(deleteCalls).toHaveLength(0);
    expect(securityEvents).toHaveLength(0);
  });

  it('records a removal Google refused as a failure, with the reason', async () => {
    deleteError = 'The caller does not have permission';

    const result = await driveSharingAuditService.revokeAccess(ORG_ID, 'file-9', 'p-out', 'staff@corp.test', ACTOR);

    expect(result.success).toBe(false);
    expect(auditRows[1]).toMatchObject({ action: 'security.share.revoke', outcome: 'failure' });
    expect(String(auditRows[1].errorMessage)).toContain('does not have permission');
    expect(securityEvents).toHaveLength(0);
  });

  it('records each share in a bulk removal', async () => {
    filesByOwner['staff@corp.test'][0].permissions.push({ id: 'p-dom', type: 'domain', role: 'reader', domain: 'partner.test' });

    const result = await driveSharingAuditService.bulkRevokeAccess(
      ORG_ID,
      [
        { file_id: 'file-9', permission_id: 'p-out', owner_email: 'staff@corp.test' },
        { file_id: 'file-9', permission_id: 'p-dom', owner_email: 'staff@corp.test' },
      ],
      ACTOR
    );

    expect(result.success_count).toBe(2);
    expect(auditRows.map(r => [r.action, r.changesBefore.sharedWith])).toEqual([
      ['security.share.revoke.requested', 'friend@gmail.test'],
      ['security.share.revoke', 'friend@gmail.test'],
      ['security.share.revoke.requested', 'partner.test'],
      ['security.share.revoke', 'partner.test'],
    ]);
  });
});

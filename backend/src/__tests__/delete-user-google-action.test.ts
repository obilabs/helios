/**
 * Deleting a person in Helios acts in Google first, and follows the organisation's
 * deletion default when the request names no action.
 *
 * On a real tenant (2026-12-01) a bulk delete sent no action, the route read that
 * as "keep", and six people were marked deleted in Helios while four of them could
 * still sign in to Google.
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
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery, inTransaction: (work: () => unknown) => work() } }));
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
  updateUser: jest.fn<any>(async () => ({ success: true })),
  suspendUser: jest.fn<any>(async () => ({ success: true })),
  restoreUser: jest.fn<any>(async () => ({ success: true })),
  deleteUser: jest.fn<any>(async () => ({ success: true })),
  createUser: jest.fn<any>(async () => ({ success: false, error: 'not in test' })),
  undeleteUser: jest.fn<any>(async () => ({ success: true })),
  // Offboarding steps. A plain delete must call none of them.
  renameUserPrimaryEmail: jest.fn<any>(async () => ({ success: true })),
  deleteUserAlias: jest.fn<any>(async () => ({ success: true })),
  createGroup: jest.fn<any>(async () => ({ success: true })),
  addGroupMember: jest.fn<any>(async () => ({ success: true })),
  setupEmailForwarding: jest.fn<any>(async () => ({ success: true })),
  setVacationResponder: jest.fn<any>(async () => ({ success: true })),
  addGmailDelegate: jest.fn<any>(async () => ({ success: true })),
};
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: gws, GoogleWorkspaceService: class {} }));
jest.unstable_mockModule('../services/microsoft-graph.service.js', () => ({ microsoftGraphService: { setAccountEnabled: jest.fn(async () => ({ success: true })) }, chooseUpnDomain: jest.fn(() => 'example.net') }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackUserChange: jest.fn(async () => undefined) } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit'), logRequired: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/user-snapshot.service.js', () => ({
  userSnapshotService: { capture: jest.fn(async () => ({ success: true, snapshot: { id: 's' } })), latest: jest.fn(async () => null), recreate: jest.fn(), list: jest.fn(async () => []) },
}));

const { resolveDeletionAction, DEFAULT_SYNC_SETTINGS, SyncSettingsError } = await import('../lib/sync-settings.js');
const { default: organizationRouter } = await import('../routes/organization.routes.js');

const PERSON = { id: '10000000-0000-4000-8000-000000000001', email: 'leaver@example.com', role: 'user', status: 'active' };

/** storedDefault: the saved Settings > Advanced deletion default, or none saved. */
function primeDb(storedDefault: 'keep' | 'suspend' | 'delete' | null): void {
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('SELECT id, email, role, status FROM person_directory WHERE id = $1')) return { rows: [PERSON] };
    if (text.includes('SELECT google_workspace_id FROM person_directory WHERE id = $1')) return { rows: [{ google_workspace_id: '100001' }] };
    if (text.includes('helios_delete_person')) return { rows: [{ done: true }], rowCount: 1 };
    if (text.includes('SELECT value FROM organization_settings')) {
      return { rows: storedDefault ? [{ value: JSON.stringify({ ...DEFAULT_SYNC_SETTINGS, deletion_default: storedDefault }) }] : [] };
    }
    return { rows: [], rowCount: 0 };
  });
}

/** The person was deleted through core (helios_delete_person: never a DELETE of the row). */
function markedDeleted(): boolean {
  return mockQuery.mock.calls.some((c) => String(c[0]).includes('helios_delete_person'));
}

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

beforeEach(() => {
  jest.clearAllMocks();
  gws.deleteUser.mockImplementation(async () => ({ success: true }));
});

describe('resolveDeletionAction', () => {
  it('uses the organisation default when nothing is chosen', () => {
    expect(resolveDeletionAction(undefined, 'suspend')).toBe('suspend');
    expect(resolveDeletionAction('', 'delete')).toBe('delete');
  });
  it('uses the admin choice when there is one', () => {
    expect(resolveDeletionAction('keep', 'delete')).toBe('keep');
  });
  it('refuses an unknown action', () => {
    expect(() => resolveDeletionAction('archive', 'delete')).toThrow(SyncSettingsError);
  });
});

describe('DELETE /users/:id', () => {
  it('with no choice and no saved setting, deletes in Google (the product default)', async () => {
    primeDb(null);
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({});
    expect(res.status).toBe(200);
    expect(gws.deleteUser).toHaveBeenCalledWith(ORG_ID, '100001');
    expect(res.body).toHaveProperty('data');
    expect(res.body.error).toBeUndefined();
    expect(markedDeleted()).toBe(true);
    const del = mockQuery.mock.calls.find((c) => String(c[0]).includes('helios_delete_person'));
    expect(del?.[1]).toEqual(['10000000-0000-4000-8000-000000000001', 'admin-1', null]);
    expect(mockQuery.mock.calls.some((c) => /DELETE FROM (people|accounts)\b/.test(String(c[0])))).toBe(false);
  });

  // Deleting a person is only that. Keeping the address, forwarding or a
  // group on the old address are offboarding steps an admin puts in their own
  // offboarding template.
  it('does nothing in Google but the delete: no rename, no group, no forwarding', async () => {
    primeDb(null);
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'delete' });
    expect(res.status).toBe(200);
    expect(gws.deleteUser).toHaveBeenCalledTimes(1);
    for (const step of ['renameUserPrimaryEmail', 'deleteUserAlias', 'createGroup', 'addGroupMember', 'setupEmailForwarding', 'setVacationResponder', 'addGmailDelegate'] as const) {
      expect(gws[step]).not.toHaveBeenCalled();
    }
  });

  it('cancels the password setup links the person has not used', async () => {
    primeDb(null);
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'keep' });
    expect(res.status).toBe(200);
    const cancelled = mockQuery.mock.calls.filter(([text]) => String(text).includes('DELETE FROM password_setup_tokens'));
    expect(cancelled).toHaveLength(1);
    expect(String(cancelled[0][0])).toMatch(/WHERE (user_id|account_id) = \$1 AND used IS NOT TRUE/);
    expect(cancelled[0][1]).toEqual(['10000000-0000-4000-8000-000000000001', null]);
  });

  it('with no choice, follows a saved "suspend" default', async () => {
    primeDb('suspend');
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({});
    expect(res.status).toBe(200);
    expect(gws.suspendUser).toHaveBeenCalledWith(ORG_ID, '100001');
    expect(gws.deleteUser).not.toHaveBeenCalled();
  });

  it('leaves Google alone only when keep is chosen, and says so', async () => {
    primeDb(null);
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'keep' });
    expect(res.status).toBe(200);
    expect(gws.deleteUser).not.toHaveBeenCalled();
    expect(gws.suspendUser).not.toHaveBeenCalled();
    expect(res.body).toHaveProperty('data');
    expect(res.body.error).toBeUndefined();
  });

  it('changes nothing in Helios when Google refuses', async () => {
    primeDb(null);
    gws.deleteUser.mockImplementation(async () => ({ success: false, error: 'Not Authorized to access this resource/api' }));
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'delete' });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({ code: 'upstream_error', details: { google: { action: 'delete', ok: false } } });
    expect(res.body.error.message).toMatch(/Nothing was changed in Helios/);
    expect(markedDeleted()).toBe(false);
    expect(mockQuery.mock.calls.some(([text]) => String(text).includes('DELETE FROM password_setup_tokens'))).toBe(false);
  });

  it('goes by whether the account is gone, not by the words of a refusal', async () => {
    primeDb(null);
    gws.deleteUser.mockImplementation(async () => ({ success: false, error: 'Resource Not Found: userKey' }));
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'delete' });
    expect(res.status).toBe(502);
    expect(markedDeleted()).toBe(false);
  });

  it('refuses an unknown action before touching anything', async () => {
    primeDb(null);
    const res = await request(app()).delete('/api/v1/organization/users/10000000-0000-4000-8000-000000000001').send({ google_action: 'archive' });
    expect(res.status).toBe(400);
    expect(gws.deleteUser).not.toHaveBeenCalled();
    expect(markedDeleted()).toBe(false);
  });
});

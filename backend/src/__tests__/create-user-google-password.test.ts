/**
 * A person created in Google through Add User can sign in to Google.
 *
 * Until 2026-12-01 Google always got a random password that was thrown away:
 * "I will set the password" set it for Helios only, so the new hire could sign
 * in to Helios but never to Gmail.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = 'org-1';
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>>();
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async (work: () => Promise<unknown>) => work() },
}));
// People and accounts are written through the core libraries.
const createPerson = jest.fn<any>(async () => 'u-new');
const upsertPlatformAccount = jest.fn<any>(async () => 'pa-1');
const setPlatformState = jest.fn<any>(async () => 1);
jest.unstable_mockModule('../lib/person-store.js', () => ({
  createPerson, upsertPlatformAccount, setPlatformState, liftPlatformSuspension: jest.fn(async () => undefined),
  updatePerson: jest.fn(async () => true), deletePerson: jest.fn(async () => true),
  restorePerson: jest.fn(async () => true), unlinkPlatformAccount: jest.fn(async () => 1),
  requeueSignature: jest.fn(async () => undefined),
  PersonWriteError: class PersonWriteError extends Error { constructor(public code: string, m: string) { super(m); } },
}));
const createAccount = jest.fn<any>(async (a: any) => a.personId);
const setPassword = jest.fn<any>(async (): Promise<void> => undefined);
const pinnedProviderKey = jest.fn<any>(async () => 'credential');
// The real rule (lib/accounts.ts): an account core pinned to Google signs in with Google.
const settleNewAccount = jest.fn<any>(async (id: string) => ({ signsInWithGoogle: (await pinnedProviderKey(id)) === 'google' }));
const suspendAccount = jest.fn<any>(async () => true);
const reinstateAccount = jest.fn<any>(async () => ({ active: true, stopped: [] as string[] }));
const isBlocked = jest.fn<any>(async () => false);
jest.unstable_mockModule('../lib/accounts.js', () => ({
  createAccount, setPassword, pinnedProviderKey, settleNewAccount, suspendAccount, reinstateAccount, isBlocked,
  bootstrapOwner: jest.fn(), grantRole: jest.fn(), revokeRole: jest.fn(async () => 0),
}));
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
const sendPasswordSetupEmail = jest.fn<any>(async () => ({ state: 'sent', queueId: 'q' }));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail, createSetupLinkToken: jest.fn(async () => 'tok') },
}));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({ syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) } }));
const createUser = jest.fn<any>(async () => ({ success: true, userId: '100003' }));
const restoreUser = jest.fn<any>(async () => ({ success: true }));
const assignGoogleLicense = jest.fn<any>(async () => ({ success: true }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: {
    createUser,
    assignGoogleLicense,
    suspendUser: jest.fn(async () => ({ success: true })),
    restoreUser,
  },
  GoogleWorkspaceService: class {},
}));
const auditLog = jest.fn(async () => 'audit');
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: auditLog },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: { trackUserChange: jest.fn(async () => undefined) } }));
const storeInitialPassword = jest.fn<any>(async (): Promise<void> => undefined);
jest.unstable_mockModule('../lib/initial-password-store.js', () => ({
  storeInitialPassword,
  encryptInitialPassword: jest.fn(),
  decryptInitialPassword: jest.fn(),
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');
const { markGoogleAccountCreated, resetGoogleSetupState, GOOGLE_SETUP_WINDOW_MS } = await import('../lib/google-setup.js');
process.env.HELIOS_GOOGLE_SETUP_STEP_MS = '1';

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

// Made up at run time: the credential check refuses a password literal in a tracked file.
const CHOSEN = `t-${randomUUID()}`;

const BASE = { email: 'new.hire@example.com', first_name: 'New', last_name: 'Hire', role: 'user', create_in_google: true };

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('FROM person_directory WHERE id = $1')) {
      return { rows: [{ id: 'u-new', email: BASE.email, first_name: 'New', last_name: 'Hire', role: 'user' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});

describe('POST /users: password_setup_method', () => {
  it.each([['another word', 'later'], ['another case', 'ADMIN_SET'], ['a list', ['email_link']], ['a number', 1]])(
    '%s is refused with 400, and nothing is created', async (_case, method) => {
      const res = await request(app()).post('/api/v1/organization/users')
        .send({ ...BASE, password_setup_method: method, password: CHOSEN, alternate_email: 'personal@example.net' });
      expect([res.status, res.body.error]).toEqual([400, {
        code: 'invalid_request', message: "password_setup_method must be 'admin_set' or 'email_link'",
      }]);
      for (const f of [createPerson, createAccount, createUser, sendPasswordSetupEmail]) expect(f).not.toHaveBeenCalled();
    });

  it('left out, it is admin_set', async () => {
    const res = await request(app()).post('/api/v1/organization/users').send({ ...BASE, password: CHOSEN });
    expect(res.status).toBe(201);
    expect(createPerson).toHaveBeenCalledWith(expect.objectContaining({ password_setup_method: 'admin_set' }));
  });
});

describe('POST /users with Google', () => {
  it('"I will set the password": Google gets that password, to change at first sign-in', async () => {
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'admin_set', password: CHOSEN });
    expect(res.status).toBe(201);
    expect(createUser).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ password: CHOSEN, changePasswordAtNextLogin: true }));
    expect(storeInitialPassword).not.toHaveBeenCalled();
    // D-084: the admin knows it, so Helios also requires a change at first sign-in.
    expect(createAccount).toHaveBeenCalledWith(expect.objectContaining({ personId: 'u-new', status: 'active', mustChangePassword: true }));
    expect(setPassword).toHaveBeenCalledWith('u-new', CHOSEN);
  });

  it('setup link: Google gets a random password that is stored for one reveal', async () => {
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'email_link', alternate_email: 'personal@example.net' });
    expect(res.status).toBe(201);
    const sent = (createUser.mock.calls[0] as any[])[1].password as string;
    expect(sent.length).toBeGreaterThanOrEqual(16);
    expect(storeInitialPassword).toHaveBeenCalledWith(ORG_ID, BASE.email, sent, 'admin-1');
    // The person chooses their own password on the link: no forced change, no
    // password yet, and the account is invited until the link is used.
    expect(createAccount).toHaveBeenCalledWith(expect.objectContaining({ status: 'invited', mustChangePassword: false }));
    expect(setPassword).not.toHaveBeenCalled();
  });

  it('setup link: the admin who created the person is recorded as its sender', async () => {
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'email_link', alternate_email: 'personal@example.net' });
    expect(res.status).toBe(201);
    expect(sendPasswordSetupEmail).toHaveBeenCalledWith('u-new', ORG_ID, 'personal@example.net', 48, 'admin-1');
  });
});

describe('POST /users/:id/reset-password', () => {
  it('records the admin who asked for the reset as the sender of the link', async () => {
    mockQuery.mockImplementation(async (text: string) => {
      if (text.includes('FROM person_directory WHERE id = $1 AND organization_id = $2')) {
        return { rows: [{ id: '10000000-0000-4000-8000-000000000001', email: BASE.email, status: 'active', alternate_email: 'personal@example.net', google_workspace_id: null }] };
      }
      return { rows: [], rowCount: 0 };
    });
    const res = await request(app()).post('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/reset-password').send({});
    expect(res.status).toBe(200);
    expect(sendPasswordSetupEmail).toHaveBeenCalledWith('10000000-0000-4000-8000-000000000001', ORG_ID, 'personal@example.net', 24, 'admin-1');
  });
});

describe('POST /users when Google refuses the account', () => {
  // Until 2026-12-05 the Helios person was written first and kept when Google
  // refused, so a create the admin asked for in both places left a person in
  // Helios only.
  it('creates nothing in Helios, sends no email, and says nothing was created', async () => {
    createUser.mockResolvedValueOnce({ success: false, error: 'Domain not found.' });
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, email: 'nobody@example.invalid', password_setup_method: 'email_link', alternate_email: 'personal@example.net' });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('upstream_error');
    expect(res.body.error.message).toMatch(/Domain not found/);
    expect(res.body.error.message).toMatch(/Nothing was created/);
    expect(res.body.error.message).not.toContain('..');
    expect(createPerson).not.toHaveBeenCalled();
    expect(createAccount).not.toHaveBeenCalled();
    expect(sendPasswordSetupEmail).not.toHaveBeenCalled();
    expect(storeInitialPassword).not.toHaveBeenCalled();
  });

  it('when Google accepts but Helios cannot save the person, says the account is in Google', async () => {
    createPerson.mockRejectedValueOnce(new Error('database unavailable'));
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'admin_set', password: CHOSEN });
    expect(res.status).toBe(500);
    expect(res.body.error.message).toMatch(/Created in Google Workspace, but Helios could not save/);
  });

  it('when Google accepts, the new person is linked to the Google account', async () => {
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'admin_set', password: CHOSEN });
    expect(res.status).toBe(201);
    expect(upsertPlatformAccount).toHaveBeenCalledWith(expect.objectContaining({
      source: 'google_workspace', external_id: '100003', person_id: 'u-new',
    }));
    // Google is asked before the Helios person is written.
    expect(createUser.mock.invocationCallOrder[0]).toBeLessThan(createPerson.mock.invocationCallOrder[0]);
  });

  it('an account pinned to Google gets no Helios password', async () => {
    pinnedProviderKey.mockResolvedValueOnce('google');
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'admin_set', password: CHOSEN });
    expect(res.status).toBe(201);
    expect(settleNewAccount).toHaveBeenCalledWith('u-new');
    expect(setPassword).not.toHaveBeenCalled();
  });

  it('an account pinned to Google gets no setup link: it signs in with Google', async () => {
    pinnedProviderKey.mockResolvedValueOnce('google');
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'email_link', alternate_email: 'personal@example.net' });
    expect(res.status).toBe(201);
    expect(settleNewAccount).toHaveBeenCalledWith('u-new');
    // No setup email is owed, so a 201 (not 202) and no partially_applied.
    expect(sendPasswordSetupEmail).not.toHaveBeenCalled();
  });
});

describe('a new person is never listed without their Google link (2026-12-05)', () => {
  // A suspend 1.4 s after Quick Add changed Helios only: the row was written,
  // then audit rows and email, and only then the Google link. A suspend in that
  // gap found no Google id and skipped Google with no error.
  it('the Google link is written right after the person, before the account', async () => {
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'admin_set', password: CHOSEN });
    expect(res.status).toBe(201);
    expect(upsertPlatformAccount.mock.invocationCallOrder[0]).toBeGreaterThan(createPerson.mock.invocationCallOrder[0]);
    expect(upsertPlatformAccount.mock.invocationCallOrder[0]).toBeLessThan(createAccount.mock.invocationCallOrder[0]);
  });

  it('the link is finished before the audit rows and any email', async () => {
    const res = await request(app()).post('/api/v1/organization/users')
      .send({ ...BASE, password_setup_method: 'email_link', alternate_email: 'personal@example.net' });
    expect(res.status).toBe(201);
    const linked = upsertPlatformAccount.mock.invocationCallOrder[0];
    expect(linked).toBeLessThan(auditLog.mock.invocationCallOrder[0]);
    expect(linked).toBeLessThan(sendPasswordSetupEmail.mock.invocationCallOrder[0]);
  });
});

describe('PATCH /users/:id/status when Google is not ready (2026-12-05)', () => {
  const PERSON = { id: '10000000-0000-4000-8000-000000000001', email: 'new.hire@example.com', status: 'suspended', role: 'user', google_workspace_id: '100001', microsoft_365_id: null as string | null, reports_to_id: null as string | null };
  beforeEach(() => {
    mockQuery.mockImplementation(async (text: string) => {
      if (text.includes('FROM person_directory WHERE id = $1')) return { rows: [PERSON], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
  });

  it('a blocked account is not made active without an explicit unblock', async () => {
    isBlocked.mockResolvedValue(true);
    try {
      const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'active' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('account_blocked');
      expect(restoreUser).not.toHaveBeenCalled();
      expect(reinstateAccount).not.toHaveBeenCalled();

      const unblocked = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status')
        .send({ status: 'active', unblock: true });
      expect(unblocked.status).toBe(200);
      expect(reinstateAccount).toHaveBeenCalledWith('10000000-0000-4000-8000-000000000001', { unblock: true, by: 'admin-1', asked: true });
    } finally {
      isBlocked.mockResolvedValue(false);
    }
  });

  it('set active lifts the deactivation only', async () => {
    const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'active' });
    expect(res.status).toBe(200);
    expect(reinstateAccount).toHaveBeenCalledWith('10000000-0000-4000-8000-000000000001', { unblock: false, by: 'admin-1', asked: true });
  });

  it('a restore Google refuses changes nothing and says to try again', async () => {
    restoreUser.mockResolvedValueOnce({ success: false, error: 'User creation is not complete.' });
    const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'active' });
    expect(res.status).toBe(502);
    expect(res.body.error.message).toMatch(/User creation is not complete/);
    expect(res.body.error.message).toMatch(/still setting up this new account\. Nothing was changed; try again in a minute\./);
    expect(reinstateAccount).not.toHaveBeenCalled();
    expect(setPlatformState).not.toHaveBeenCalled();
  });

  it('any other refusal gets no such hint', async () => {
    restoreUser.mockResolvedValueOnce({ success: false, error: 'Not Authorized to access this resource/api' });
    const res = await request(app()).patch('/api/v1/organization/users/10000000-0000-4000-8000-000000000001/status').send({ status: 'active' });
    expect(res.status).toBe(502);
    expect(res.body.error.message).not.toMatch(/try again in a minute/);
  });
});

describe('a new Google account is still being set up (2026-12-05)', () => {
  const SETUP = { success: false, error: 'User creation is not complete.' };
  // A Google licence as the licence list gives it (its row id).
  const LICENCE_ID = 'license-1';
  beforeEach(() => {
    resetGoogleSetupState();
    const base = mockQuery.getMockImplementation()!;
    mockQuery.mockImplementation(async (text: string, params?: unknown[]) =>
      text.includes('FROM platform_licenses') && params?.[1] === LICENCE_ID
        ? { rows: [{ external_id: 'Google-Apps/1010020025' }], rowCount: 1 }
        : (base as any)(text, params));
  });

  it('the licence chosen at create waits for Google instead of failing', async () => {
    assignGoogleLicense.mockResolvedValueOnce(SETUP).mockResolvedValueOnce(SETUP).mockResolvedValueOnce({ success: true });
    const res = await request(app()).post('/api/v1/organization/users').send({ ...BASE, password: CHOSEN, license_id: LICENCE_ID });
    expect(res.status).toBe(201);
    expect(assignGoogleLicense).toHaveBeenCalledTimes(3);
  });

  it('any other licence refusal is not tried again', async () => {
    assignGoogleLicense.mockResolvedValueOnce({ success: false, error: 'No licences left' });
    await request(app()).post('/api/v1/organization/users').send({ ...BASE, password: CHOSEN, license_id: LICENCE_ID });
    expect(assignGoogleLicense).toHaveBeenCalledTimes(1);
  });

  it('the Users list says how long changes to that person are paused', async () => {
    mockQuery.mockImplementation(async (text: string) => {
      if (/SELECT[\s\S]*FROM person_directory/.test(text)) {
        return { rows: [
          { id: 'u-new', email: 'new.hire@example.com', first_name: 'New', last_name: 'Hire', role: 'user', status: 'active', is_active: true, google_workspace_id: '100003' },
          { id: 'u-old', email: 'old.hand@example.com', first_name: 'Old', last_name: 'Hand', role: 'user', status: 'active', is_active: true, google_workspace_id: '100004' },
        ] };
      }
      return { rows: [], rowCount: 0 };
    });
    markGoogleAccountCreated('New.Hire@example.com');
    // Helios's own field: on the details list, beside core's person items.
    const res = await request(app()).get('/api/v1/organization/users/details?person_type=staff');
    expect(res.status).toBe(200);
    const byId = Object.fromEntries((res.body.data as any[]).map((u) => [u.id, u]));
    expect(byId['u-new'].google_setup_remaining_ms).toBeGreaterThan(0);
    expect(byId['u-new'].google_setup_remaining_ms).toBeLessThanOrEqual(GOOGLE_SETUP_WINDOW_MS);
    expect(byId['u-old'].google_setup_remaining_ms).toBeNull();
  });
});

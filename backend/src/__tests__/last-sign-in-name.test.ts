/**
 * "Last sign-in" has one name in every reply: `last_sign_in_at` (the shared
 * vocabulary). The replies below used the older names before.
 */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = 'org-1';
const AT = '2026-12-05T10:00:00.000Z';
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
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

const { default: organizationRouter } = await import('../routes/organization.routes.js');
const { withGoogleCache, unlinkedGoogleAccount } = await import('../lib/person-details.js');
const { oauthTokenSyncService } = await import('../services/oauth-token-sync.service.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}

const OLD_NAMES = ['last_login', 'last_login_at', 'lastLogin', 'lastLoginAt']; // vocabulary-allow: the old names, quoted to refuse them

function hasNoOldName(value: unknown): void {
  const text = JSON.stringify(value);
  for (const old of OLD_NAMES) expect(text).not.toContain(`"${old}"`);
}

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue({ rows: [] });
});

describe('last_sign_in_at in replies', () => {
  it('the Users export (JSON) selects and returns last_sign_in_at', async () => {
    mockQuery.mockImplementation(async (text) =>
      /FROM person_directory/.test(text) ? { rows: [{ email: 'pat@example.com', last_sign_in_at: AT }] } : { rows: [] });
    const res = await request(app()).get('/api/v1/organization/users/export?format=json');
    expect(res.status).toBe(200);
    const sql = mockQuery.mock.calls.find(([t]) => /FROM person_directory/.test(t))![0];
    expect(sql).toMatch(/\blast_sign_in_at\b/);
    expect(sql).not.toMatch(/\bAS last_login\b/); // vocabulary-allow: the old alias, quoted to refuse it
    const body = JSON.parse(res.text);
    expect(body[0].last_sign_in_at).toBe(AT);
    hasNoOldName(body);
  });

  it('the Users export (CSV) still writes the sign-in time', async () => {
    mockQuery.mockImplementation(async (text) =>
      /FROM person_directory/.test(text) ? { rows: [{ email: 'pat@example.com', last_sign_in_at: AT }] } : { rows: [] });
    const res = await request(app()).get('/api/v1/organization/users/export?format=csv');
    expect(res.status).toBe(200);
    expect(res.text.trim().split('\n')[1]).toMatch(new RegExp(`,${AT.replace(/\./g, '\\.')}$`));
  });

  it('the administrators list answers last_sign_in_at', async () => {
    mockQuery.mockImplementation(async (text) =>
      /role = 'admin'/.test(text) ? { rows: [{ id: 'a1', email: 'admin@example.com', last_sign_in_at: AT }] } : { rows: [] });
    const res = await request(app()).get('/api/v1/organization/admins');
    expect(res.status).toBe(200);
    expect(res.body.data[0].last_sign_in_at).toBe(AT);
    hasNoOldName(res.body);
    const sql = mockQuery.mock.calls.find(([t]) => /role = 'admin'/.test(t))![0];
    expect(sql).toMatch(/\blast_sign_in_at\b/);
    expect(sql).not.toMatch(/\bAS last_login\b/); // vocabulary-allow: the old alias, quoted to refuse it
  });

  it('a Google account no person holds answers last_sign_in_at', () => {
    const view = unlinkedGoogleAccount({ id: 'g1', google_id: '1', email: 'a@example.com', last_login_time: AT });
    expect(view.last_sign_in_at).toBe(AT);
    hasNoOldName(view);
  });

  it("a person's Google block answers last_sign_in_at", async () => {
    mockQuery.mockImplementation(async (text) => {
      if (/organization_modules/.test(text)) return { rows: [{ is_enabled: true }] };
      if (/FROM gw_synced_users/.test(text)) return { rows: [{ google_id: '1', email: 'pat@example.com', last_login_time: AT, is_suspended: false }] };
      return { rows: [] };
    });
    const [out] = await withGoogleCache(ORG_ID, [{ id: 'p1', google_workspace_id: '1', platforms: ['google_workspace'] } as any], new Map());
    expect(out!.google!.last_sign_in_at).toBe(AT);
    hasNoOldName(out);
  });

  it('the 2-Step Verification list answers last_sign_in_at', async () => {
    mockQuery.mockImplementation(async (text) =>
      /FROM gw_synced_users/.test(text)
        ? { rows: [{ email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', is_enrolled_2sv: true, last_login_time: AT }] }
        : { rows: [] });
    const data = await oauthTokenSyncService.get2FAStatus(ORG_ID);
    expect(data.users[0]!.last_sign_in_at).toBe(AT);
    hasNoOldName(data);
  });
});

/**
 * First-run setup token (services/setup-token.service.ts) and its enforcement on
 * POST /organization/setup.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

// ---- mocks for the route test (registered before dynamic imports) ----
type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
// Statements run inside a transaction are noted, to show setup is one transaction.
let transactions = 0;
let inTransaction = false;
const statementsInTransaction: string[] = [];
// The target rule is tested on its own (helpers/target-rule.ts).
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../database/connection.js', () => ({
  // The real inTransaction runs the work on one connection; here the work just runs.
  db: {
    query: (text: string, params?: unknown[]) => {
      if (inTransaction) statementsInTransaction.push(text);
      return mockQuery(text, params);
    },
    inTransaction: async (work: () => Promise<unknown>) => {
      transactions++;
      inTransaction = true;
      try { return await work(); } finally { inTransaction = false; }
    },
  },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (_req: any, res: any) => res.status(401).json({ success: false }),
  optionalAuth: (_req: any, _res: any, next: any) => next(),
  requireAdmin: (_req: any, res: any) => res.status(403).json({ success: false }),
}));
// The first session is started through better-auth's own email sign-in.
const signInEmail = jest.fn<(...args: any[]) => Promise<any>>();
let googleSignInOn = false;
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { signInEmail } },
  googleSignInActive: () => googleSignInOn,
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'audit-id') },
  AuditActions: {},
}));

const { SetupTokenStore, presentedSetupToken, setupTokenStore, SETUP_TOKEN_HEADER } = await import(
  '../services/setup-token.service.js'
);
const { default: organizationRouter } = await import('../routes/organization.routes.js');

const silent = { info: (): void => undefined, warn: (): void => undefined };

describe('SetupTokenStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'helios-setup-token-'));
    file = join(dir, 'nested', 'setup-token');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('arms a random token when setup is required, logs it and writes the file', () => {
    const lines: string[] = [];
    const store = new SetupTokenStore({ filePath: file, presetToken: '', info: (m) => lines.push(m), warn: () => undefined });
    const token = store.initialize(true)!;

    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(store.isActive()).toBe(true);
    expect(lines.join('\n')).toContain(`Helios setup token: ${token}`);
    expect(readFileSync(file, 'utf8').trim()).toBe(token);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('does not arm a token (and removes a stale file) when setup is not required', () => {
    writeFileSync(join(dir, 'stale'), 'x');
    const staleFile = join(dir, 'stale');
    const store = new SetupTokenStore({ filePath: staleFile, presetToken: '', ...silent });
    expect(store.initialize(false)).toBeNull();
    expect(store.isActive()).toBe(false);
    expect(existsSync(staleFile)).toBe(false);
    expect(store.verify('anything')).toBe(false);
  });

  it('reuses the token file across restarts', () => {
    const first = new SetupTokenStore({ filePath: file, presetToken: '', ...silent }).initialize(true);
    const second = new SetupTokenStore({ filePath: file, presetToken: '', ...silent }).initialize(true);
    expect(second).toBe(first);
  });

  it('HELIOS_SETUP_TOKEN presets the value and must be long enough', () => {
    const store = new SetupTokenStore({ filePath: file, presetToken: 'preset-token-0123456789', ...silent });
    expect(store.initialize(true)).toBe('preset-token-0123456789');
    expect(() => new SetupTokenStore({ filePath: file, presetToken: 'short', ...silent }).initialize(true)).toThrow(
      /at least 16/,
    );
  });

  it('verifies only the exact token, and destroy() makes it unusable and deletes the file', () => {
    const store = new SetupTokenStore({ filePath: file, presetToken: '', ...silent });
    const token = store.initialize(true)!;

    expect(store.verify(token)).toBe(true);
    expect(store.verify(` ${token} `)).toBe(true);
    expect(store.verify(token.slice(0, -1))).toBe(false);
    expect(store.verify(`${token}x`)).toBe(false);
    expect(store.verify('')).toBe(false);
    expect(store.verify(undefined)).toBe(false);
    expect(store.verify(123)).toBe(false);

    store.destroy();
    expect(store.verify(token)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('reads the presented token from the header first, then the body', () => {
    expect(presentedSetupToken({ [SETUP_TOKEN_HEADER]: 'from-header' }, { setup_token: 'from-body' })).toBe('from-header');
    expect(presentedSetupToken({}, { setup_token: 'from-body' })).toBe('from-body');
    expect(presentedSetupToken({}, {})).toBeUndefined();
  });
});

describe('POST /organization/setup requires the setup token', () => {
  const VALID_BODY = {
    organization_name: 'Acme',
    organization_domain: 'acme.test',
    admin_email: 'admin@acme.test',
    admin_password: 'correct-horse-battery',
    admin_first_name: 'Ada',
    admin_last_name: 'Admin',
  };
  let app: Express;
  let orgExists: boolean;
  let dir: string;

  beforeEach(() => {
    signInEmail.mockReset();
    signInEmail.mockImplementation(async () => {
      const headers = new Headers();
      headers.append('Set-Cookie', 'helios.session_token=signed-value; Path=/; HttpOnly; SameSite=Lax');
      return { headers, response: { token: 'signed-value' } };
    });
    dir = mkdtempSync(join(tmpdir(), 'helios-setup-route-'));
    process.env.HELIOS_SETUP_TOKEN_FILE = join(dir, 'setup-token');
    delete process.env.HELIOS_SETUP_TOKEN;
    orgExists = false;
    googleSignInOn = false;
    transactions = 0;
    statementsInTransaction.length = 0;
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (text: string) => {
      if (text.includes('SELECT id FROM organizations LIMIT 1')) {
        return { rows: orgExists ? [{ id: 'org-1' }] : [] };
      }
      if (text.includes('INSERT INTO organizations')) {
        orgExists = true;
        return { rows: [{ id: 'org-1', name: 'Acme', domain: 'acme.test' }] };
      }
      if (text.includes('INSERT INTO people')) return { rows: [{ id: 'user-1' }], rowCount: 1 };
      // Setup syncs the built-in roles (lib/role-store.ts) before the owner grant.
      if (text.includes('SELECT id FROM roles WHERE organization_id')) return { rows: [{ id: 'role-1' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    app = express();
    app.use(express.json());
    app.use('/organization', organizationRouter);
  });

  afterEach(() => {
    setupTokenStore.destroy();
    delete process.env.HELIOS_SETUP_TOKEN_FILE;
    rmSync(dir, { recursive: true, force: true });
  });

  function arm(): string {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      return setupTokenStore.initialize(true)!;
    } finally {
      logSpy.mockRestore();
    }
  }

  it('rejects a request with no token (403) and creates nothing', async () => {
    arm();
    const res = await request(app).post('/organization/setup').send(VALID_BODY);
    expect(res.status).toBe(403);
    expect(mockQuery.mock.calls.some(([t]) => String(t).includes('INSERT'))).toBe(false);
  });

  it('rejects a wrong token (403)', async () => {
    arm();
    const res = await request(app)
      .post('/organization/setup')
      .set('X-Helios-Setup-Token', 'not-the-token-0123456789')
      .send(VALID_BODY);
    expect(res.status).toBe(403);
  });

  it('rejects every token when none is armed (403)', async () => {
    const res = await request(app).post('/organization/setup').send({ ...VALID_BODY, setup_token: 'guess-guess-guess-guess' });
    expect(res.status).toBe(403);
  });

  it('accepts the armed token, then destroys it; the endpoint is closed (409) afterwards', async () => {
    const token = arm();

    const ok = await request(app).post('/organization/setup').send({ ...VALID_BODY, setup_token: token });
    expect(ok.status).toBe(200);
    expect(ok.body.data.signed_in).toBeDefined();
    expect(setupTokenStore.isActive()).toBe(false);
    expect(existsSync(process.env.HELIOS_SETUP_TOKEN_FILE!)).toBe(false);

    const again = await request(app).post('/organization/setup').send({ ...VALID_BODY, setup_token: token });
    expect(again.status).toBe(409);
  });

  it('makes the organization, person, account, password and owner grant in one transaction', async () => {
    const token = arm();
    const res = await request(app).post('/organization/setup').send({ ...VALID_BODY, setup_token: token });
    expect(res.status).toBe(200);
    expect(res.body.data.admin).toEqual({
      id: 'user-1', email: VALID_BODY.admin_email, first_name: 'Ada', last_name: 'Admin', role: 'admin',
    });
    expect(transactions).toBe(1);
    const inTx = (needle: string) => statementsInTransaction.filter((t) => t.includes(needle));
    expect(inTx('INSERT INTO organizations')).toHaveLength(1);
    expect(inTx('INSERT INTO helios_organization_details')).toHaveLength(1);
    expect(inTx('seed_default_labels')).toHaveLength(1);
    expect(inTx('INSERT INTO people')).toHaveLength(1);
    expect(inTx('INSERT INTO accounts')).toHaveLength(1);
    expect(inTx("provider_id, provider_account_id, password")).toHaveLength(1);
    expect(inTx("r.name = 'owner'")).toHaveLength(1);
    expect(inTx('setup_completed_at = now()')).toHaveLength(1);
    // The second setup is refused inside the same transaction too.
    expect(inTx('SELECT id FROM organizations LIMIT 1')).toHaveLength(1);
    // The account is made active and verified, for the person just created.
    const account = mockQuery.mock.calls.find(([t]) => String(t).includes('INSERT INTO accounts'));
    expect(account?.[1]).toEqual(['user-1', 'org-1', VALID_BODY.admin_email, null, 'active', true, false, null]);
    // The password is stored hashed, never as typed.
    const password = mockQuery.mock.calls.find(([t]) => String(t).includes('provider_id, provider_account_id, password'));
    expect(String((password?.[1] as unknown[])[1])).toMatch(/^\$2[aby]\$12\$/);
    // No sign-in provider is touched while Sign in with Google is off.
    expect(mockQuery.mock.calls.some(([t]) => String(t).includes('helios_ensure_google_provider'))).toBe(false);
  });

  it('with Sign in with Google on, adds Google as a sign-in provider after setup', async () => {
    googleSignInOn = true;
    const token = arm();
    const res = await request(app).post('/organization/setup').send({ ...VALID_BODY, setup_token: token });
    expect(res.status).toBe(200);
    const provider = mockQuery.mock.calls.find(([t]) => String(t).includes('helios_ensure_google_provider'));
    expect(provider?.[1]).toEqual(['org-1']);
    // After the setup transaction, in a transaction of its own.
    const texts = mockQuery.mock.calls.map(([t]) => String(t));
    expect(texts.findIndex((t) => t.includes('helios_ensure_google_provider')))
      .toBeGreaterThan(texts.findIndex((t) => t.includes('setup_completed_at = now()')));
    expect(transactions).toBe(2);
  });

  it('ends signed in by the session cookie, with no access token in the reply', async () => {
    const token = arm();
    const res = await request(app).post('/organization/setup').send({ ...VALID_BODY, setup_token: token });

    expect(res.status).toBe(200);
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(cookies.some((c) => /^helios\.session_token=signed-value;.*HttpOnly/i.test(c))).toBe(true);
    expect(signInEmail).toHaveBeenCalledTimes(1);
    expect(signInEmail.mock.calls[0][0]).toMatchObject({
      body: { email: VALID_BODY.admin_email, password: VALID_BODY.admin_password },
      returnHeaders: true,
    });
    expect(res.body.data.signed_in).toBe(true);
    expect(res.body.data).not.toHaveProperty('token');
    expect(JSON.stringify(res.body)).not.toMatch(/eyJ/);
  });

  it('still completes when the first session cannot be started (sign in on the page instead)', async () => {
    signInEmail.mockRejectedValue(new Error('sign-in refused'));
    const token = arm();
    const res = await request(app).post('/organization/setup').send({ ...VALID_BODY, setup_token: token });
    expect(res.status).toBe(200);
    expect(res.body.data.signed_in).toBe(false);
    expect(res.headers['set-cookie'] ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/session_token/)]));
  });

  it('answers 409 once an organization exists, even with a valid token', async () => {
    const token = arm();
    orgExists = true;
    const res = await request(app).post('/organization/setup').set('X-Helios-Setup-Token', token).send(VALID_BODY);
    expect(res.status).toBe(409);
  });
});

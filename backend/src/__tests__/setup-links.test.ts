/**
 * Password setup links.
 *
 *  - Only the SHA-256 of a link's token is stored, and the link is looked up
 *    by that hash.
 *  - The token is in the link's fragment and travels to the API in a request
 *    body, never in an address, and no part of it is logged.
 *  - A link is refused for a person who is suspended, locked or deleted, and
 *    an account that signs in with Google never gets a Helios password.
 *  - A new link cancels the earlier ones the person has not used.
 *  - Who sent the link is recorded.
 *  - Choosing a password does not sign the person in: no token, no session.
 *
 * The real service and the real routes run here against a small in-memory
 * stand-in for the two tables they touch.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { createHash, randomUUID } from 'node:crypto';

process.env['JWT_SECRET'] = process.env['JWT_SECRET'] || `test-${randomUUID()}-${randomUUID()}`;

interface LinkRow { id: string; account_id: string; token_hash: string; expires_at: Date; used: boolean; created_by: string | null }
/** A person with a Helios account (an account's id is its person's id). */
interface PersonRow {
  id: string; email: string; first_name: string; last_name: string;
  /** accounts.status */
  account_status: string;
  /** people.deleted_at */
  deleted_at: Date | null;
  organization_id: string; google_workspace_id: string | null;
  /** The sign-in method the account is pinned to. */
  provider: string;
  /** auth_accounts.password (provider 'credential'). */
  password?: string;
  must_change_password?: boolean;
}

let links: LinkRow[];
let people: Map<string, PersonRow>;
/** Every SQL text and parameter list the code sent. */
let sent: Array<{ text: string; params: unknown[] }>;

const mockQuery = jest.fn(async (text: string, params: unknown[] = []): Promise<{ rows: any[]; rowCount?: number }> => {
  sent.push({ text, params });
  const sql = text.replace(/\s+/g, ' ').trim();

  if (sql.startsWith('INSERT INTO password_setup_tokens')) {
    if (!/\(account_id, token_hash, expires_at, created_by\)/.test(sql)) throw new Error(`unexpected insert: ${sql}`);
    const [account_id, token_hash, expires_at, created_by] = params as [string, string, Date, string | null];
    links.push({ id: randomUUID(), account_id, token_hash, expires_at, used: false, created_by });
    return { rows: [], rowCount: 1 };
  }
  if (sql.startsWith('DELETE FROM password_setup_tokens WHERE account_id = $1 AND used IS NOT TRUE')) {
    const [accountId, keep] = params as [string, string | null];
    const before = links.length;
    links = links.filter((l) => !(l.account_id === accountId && !l.used && (keep === null || l.token_hash !== keep)));
    return { rows: [], rowCount: before - links.length };
  }
  if (sql.startsWith('DELETE FROM password_setup_tokens WHERE token_hash = $1 AND used IS NOT TRUE')) {
    const before = links.length;
    links = links.filter((l) => !(l.token_hash === params[0] && !l.used));
    return { rows: [], rowCount: before - links.length };
  }
  if (sql.startsWith('UPDATE password_setup_tokens SET used = true')) {
    if (!sql.includes('WHERE token_hash = $1')) throw new Error(`unexpected update: ${sql}`);
    for (const l of links) if (l.token_hash === params[0]) l.used = true;
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('FROM password_setup_tokens t')) {
    if (!sql.includes('WHERE t.token_hash = $1')) throw new Error(`unexpected lookup: ${sql}`);
    const link = links.find((l) => l.token_hash === params[0]);
    const person = link ? people.get(link.account_id) : undefined;
    return {
      rows: link && person
        ? [{ user_id: link.account_id, expires_at: link.expires_at, used: link.used, account_status: person.account_status, person_deleted_at: person.deleted_at }]
        : [],
    };
  }
  if (sql.includes('JOIN sign_in_providers')) {
    const person = people.get(params[0] as string);
    return { rows: person ? [{ key: person.provider }] : [] };
  }
  if (sql.startsWith('UPDATE auth_accounts SET password = $2')) {
    const person = people.get(params[0] as string);
    if (person) person.password = params[1] as string;
    return { rows: [], rowCount: person ? 1 : 0 };
  }
  if (sql.startsWith("UPDATE accounts SET status = 'active' WHERE id = $1 AND status = 'invited'")) {
    const person = people.get(params[0] as string);
    if (person?.account_status === 'invited') { person.account_status = 'active'; return { rows: [], rowCount: 1 }; }
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith('UPDATE accounts SET must_change_password = $2 WHERE id = $1')) {
    const person = people.get(params[0] as string);
    if (person) person.must_change_password = params[1] as boolean;
    return { rows: [], rowCount: person ? 1 : 0 };
  }
  if (sql.includes('FROM person_directory WHERE id = $1')) {
    const person = people.get(params[0] as string);
    return { rows: person ? [{ ...person, person_deleted_at: person.deleted_at }] : [] };
  }
  if (sql.includes('FROM organizations')) return { rows: [{ id: 'org-1', name: 'Example Co', domain: 'example.com' }] };
  return { rows: [], rowCount: 0 };
});
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: async <T>(work: () => Promise<T>) => work() },
}));

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.unstable_mockModule('../utils/logger.js', () => ({ logger }));
jest.unstable_mockModule('../config/public-address.js', () => ({ appUrl: () => 'https://helios.example.com' }));
const mockSendEmail = jest.fn<(req: any) => Promise<any>>();
jest.unstable_mockModule('../services/email-delivery.service.js', () => ({ sendEmail: mockSendEmail }));
jest.unstable_mockModule('pg-boss', () => ({ PgBoss: class {} }));
jest.unstable_mockModule('../lib/auth.js', () => ({
  auth: { api: { getSession: jest.fn(async () => null) } },
  googleSignInActive: () => false,
}));
const setUserPassword = jest.fn<any>(async () => ({ success: true }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: { setUserPassword } }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => 'a'), logAuth: jest.fn(async () => 'a') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../lib/last-login.js', () => ({ recordLastLogin: jest.fn(async () => undefined) }));

const { PasswordSetupService } = await import('../services/password-setup.service.js');
const { hashSetupToken, cancelUnusedSetupLinks } = await import('../lib/setup-link.js');
const { maySetPassword } = await import('../lib/session-gate.js');
const { default: authRouter } = await import('../routes/auth.routes.js');

const USER = '33333333-3333-4333-8333-333333333333';
const ADMIN = '44444444-4444-4444-8444-444444444444';
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

function person(overrides: Partial<PersonRow> = {}): PersonRow {
  return {
    id: USER, email: 'ava@example.com', first_name: 'Ava', last_name: 'Lee', account_status: 'invited',
    deleted_at: null, organization_id: 'org-1', google_workspace_id: null, provider: 'credential', ...overrides,
  };
}

/** The setup email as the outgoing queue hands it to the sender. */
function queued(createdBy: string | undefined = ADMIN) {
  return {
    id: 'job-1', organizationId: 'org-1', purpose: 'password_setup', toEmail: 'ava.home@example.org',
    subjectUserId: USER, inputs: { expiryHours: 48 }, requestedBy: createdBy ?? null, attempt: 1,
  };
}

/** Send a link (the queue's send step, where the token is minted) and return the token the email carried. */
async function sendLink(createdBy: string | undefined = ADMIN): Promise<string> {
  const sentOk = await PasswordSetupService.deliverPasswordSetupEmail(queued(createdBy));
  expect(sentOk).toEqual({ sent: true });
  const text: string = mockSendEmail.mock.calls[mockSendEmail.mock.calls.length - 1][0].text;
  const match = text.match(/#token=([0-9a-f]{64})/);
  expect(match).not.toBeNull();
  return match![1];
}

/** Everything written to the log and to the database, as one string. */
function everythingLoggedAndStored(): string {
  const logged = [logger.info, logger.warn, logger.error, logger.debug].flatMap((fn) => fn.mock.calls);
  return JSON.stringify({ logged, sent, links });
}

function app(): Express {
  return express().use(express.json()).use('/api/v1/auth', authRouter);
}

beforeEach(() => {
  jest.clearAllMocks();
  links = [];
  sent = [];
  people = new Map([[USER, person()]]);
  mockSendEmail.mockResolvedValue({ success: true });
  setUserPassword.mockImplementation(async () => ({ success: true }));
});

describe('what is stored', () => {
  it('is the SHA-256 of the token, never the token', async () => {
    const token = await sendLink();
    expect(links).toHaveLength(1);
    expect(links[0].token_hash).toBe(sha256(token));
    // The token appears in the email and nowhere else: not in any SQL
    // parameter, not in the stored row, not in the log.
    expect(everythingLoggedAndStored()).not.toContain(token);
  });

  it('uses the standard SHA-256', () => {
    // Known answer for "abc"; encode(sha256(convert_to('abc','UTF8')),'hex') in
    // Postgres is the same function.
    expect(hashSetupToken('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('records who sent the link', async () => {
    await sendLink(ADMIN);
    expect(links[0].created_by).toBe(ADMIN);
  });
});

describe('the link', () => {
  it('carries the token in the fragment, not in the query', async () => {
    const token = await sendLink();
    const req = mockSendEmail.mock.calls[0][0];
    expect(req.text).toContain(`https://helios.example.com/setup-password#token=${token}`);
    expect(req.html).toContain(`https://helios.example.com/setup-password#token=${token}`);
    expect(`${req.text}${req.html}`).not.toContain('?token=');
  });

  it('logs no part of the token when it is sent, checked or used', async () => {
    const token = await sendLink();
    await PasswordSetupService.verifyToken(token);
    await PasswordSetupService.markTokenAsUsed(token);
    const logged = JSON.stringify([logger.info, logger.warn, logger.error, logger.debug].flatMap((fn) => fn.mock.calls));
    for (let i = 0; i + 8 <= token.length; i += 1) {
      expect(logged).not.toContain(token.slice(i, i + 8));
    }
  });
});

describe('checking a link', () => {
  it('finds it by the hash of the token', async () => {
    const token = await sendLink();
    sent = [];
    expect(await PasswordSetupService.verifyToken(token)).toEqual({ valid: true, userId: USER });
    expect(sent).toHaveLength(1);
    expect(sent[0].params).toEqual([sha256(token)]);
  });

  it('refuses a token it does not know, a used one and an expired one', async () => {
    const token = await sendLink();
    expect((await PasswordSetupService.verifyToken('f'.repeat(64))).valid).toBe(false);
    // The stored hash is not itself a working token.
    expect((await PasswordSetupService.verifyToken(links[0].token_hash)).valid).toBe(false);

    links[0].expires_at = new Date(Date.now() - 1000);
    expect(await PasswordSetupService.verifyToken(token)).toEqual({ valid: false, error: 'Token expired' });

    links[0].expires_at = new Date(Date.now() + 60_000);
    await PasswordSetupService.markTokenAsUsed(token);
    expect(await PasswordSetupService.verifyToken(token)).toEqual({ valid: false, error: 'Token already used' });
  });

  it.each([
    ['suspended', { account_status: 'suspended' }],
    ['locked', { account_status: 'locked' }],
    ['deleted', { deleted_at: new Date() }],
  ] as Array<[string, Partial<PersonRow>]>)('refuses the link of a person who is %s', async (_label, state) => {
    const token = await sendLink();
    people.set(USER, person(state));
    const result = await PasswordSetupService.verifyToken(token);
    expect(result.valid).toBe(false);
    expect(result.userId).toBeUndefined();
    expect(result.error).toBe('This account is not active, so this link cannot be used. Ask your administrator.');
  });

  it.each([
    ['invited', { account_status: 'invited' }],
    ['active (a password reset)', { account_status: 'active' }],
  ] as Array<[string, Partial<PersonRow>]>)('accepts the link of a person who is %s', async (_label, state) => {
    const token = await sendLink();
    people.set(USER, person(state));
    expect((await PasswordSetupService.verifyToken(token)).valid).toBe(true);
  });

  it('applies one rule for who may set a password', () => {
    expect(maySetPassword({ account_status: 'invited', person_deleted_at: null })).toBe(true);
    expect(maySetPassword({ account_status: 'active', person_deleted_at: null })).toBe(true);
    expect(maySetPassword({ account_status: 'suspended', person_deleted_at: null })).toBe(false);
    expect(maySetPassword({ account_status: 'locked', person_deleted_at: null })).toBe(false);
    expect(maySetPassword({ account_status: 'deleted', person_deleted_at: null })).toBe(false);
    expect(maySetPassword({ account_status: 'active', person_deleted_at: '2026-12-01' })).toBe(false);
    expect(maySetPassword({ account_status: null, person_deleted_at: null })).toBe(false);
    expect(maySetPassword(undefined)).toBe(false);
  });
});

describe('cancelling links', () => {
  it('a new link cancels the earlier ones the person has not used', async () => {
    const first = await sendLink();
    const second = await sendLink();
    expect(links.map((l) => l.token_hash)).toEqual([sha256(second)]);
    expect((await PasswordSetupService.verifyToken(first)).valid).toBe(false);
    expect((await PasswordSetupService.verifyToken(second)).valid).toBe(true);
  });

  it('keeps a used link as the record of when the password was chosen', async () => {
    const first = await sendLink();
    await PasswordSetupService.markTokenAsUsed(first);
    await sendLink();
    expect(links.map((l) => l.used)).toEqual([true, false]);
  });

  it('a link that could not be sent is removed, and the earlier link still works', async () => {
    const first = await sendLink();
    mockSendEmail.mockResolvedValue({ success: false, error: { code: 'email-not-configured', message: 'x' } });
    expect(await PasswordSetupService.deliverPasswordSetupEmail(queued())).toMatchObject({ sent: false });
    expect(links.map((l) => l.token_hash)).toEqual([sha256(first)]);
    expect((await PasswordSetupService.verifyToken(first)).valid).toBe(true);
  });

  it('deleting a person cancels every link they have not used', async () => {
    await sendLink();
    expect(await cancelUnusedSetupLinks(USER)).toBe(1);
    expect(links).toHaveLength(0);
  });
});

describe('POST /auth/verify-setup-token', () => {
  it('takes the token from the request body', async () => {
    const token = await sendLink();
    const res = await request(app()).post('/api/v1/auth/verify-setup-token').send({ token });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ email: 'ava@example.com', first_name: 'Ava', last_name: 'Lee' });
  });

  it('is not served with the token in the address any more', async () => {
    const token = await sendLink();
    const res = await request(app()).get(`/api/v1/auth/verify-setup-token?token=${token}`);
    expect(res.status).toBe(404);
  });

  it('says why when the person is suspended', async () => {
    const token = await sendLink();
    people.set(USER, person({ account_status: 'suspended' }));
    const res = await request(app()).post('/api/v1/auth/verify-setup-token').send({ token });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/not active/);
  });
});

describe('POST /auth/setup-password', () => {
  const CHOSEN = `c-${randomUUID()}`;

  it('sets the password and activates an invited person, without signing them in', async () => {
    const token = await sendLink();
    const res = await request(app()).post('/api/v1/auth/setup-password').send({ token, password: CHOSEN });
    expect(res.status).toBe(200);
    expect(people.get(USER)).toMatchObject({ account_status: 'active', must_change_password: false });
    expect(people.get(USER)?.password).toMatch(/^\$2/);
    expect(links[0].used).toBe(true);

    // No bearer token, no session cookie: the person signs in on the sign-in page.
    expect(res.body.data).toEqual({ google_password_set: false, message: 'Password set successfully' });
    expect(JSON.stringify(res.body)).not.toMatch(/accessToken|refreshToken|eyJ/);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('works once', async () => {
    const token = await sendLink();
    expect((await request(app()).post('/api/v1/auth/setup-password').send({ token, password: CHOSEN })).status).toBe(200);
    const again = await request(app()).post('/api/v1/auth/setup-password').send({ token, password: `d-${randomUUID()}` });
    expect(again.status).toBe(400);
  });

  it.each([
    ['suspended', { account_status: 'suspended' }],
    ['locked', { account_status: 'locked' }],
    ['deleted', { deleted_at: new Date() }],
  ] as Array<[string, Partial<PersonRow>]>)('changes nothing for a person who is %s, and says why', async (_label, state) => {
    const token = await sendLink();
    const before = person({ ...state, google_workspace_id: 'g-1' });
    people.set(USER, { ...before });
    sent = [];
    const res = await request(app()).post('/api/v1/auth/setup-password').send({ token, password: CHOSEN });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('This account is not active, so this link cannot be used. Ask your administrator.');
    expect(people.get(USER)).toEqual(before);
    expect(setUserPassword).not.toHaveBeenCalled();
    expect(sent.some((q) => /^\s*(UPDATE|INSERT|DELETE)/i.test(q.text))).toBe(false);
    expect(links[0].used).toBe(false);
  });
});

describe('an account that signs in with Google', () => {
  it('is sent no setup link', async () => {
    people.set(USER, person({ provider: 'google' }));
    const outcome = await PasswordSetupService.deliverPasswordSetupEmail(queued());
    expect(outcome).toMatchObject({ cancelled: expect.stringMatching(/Google/) });
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(links).toHaveLength(0);
  });

  it('never gets a Helios password from a link', async () => {
    const token = await sendLink();
    people.set(USER, person({ provider: 'google', google_workspace_id: 'g-1' }));
    const res = await request(app()).post('/api/v1/auth/setup-password').send({ token, password: `e-${randomUUID()}` });
    expect(res.status).toBe(409);
    expect(people.get(USER)?.password).toBeUndefined();
    expect(setUserPassword).not.toHaveBeenCalled();
    expect(links[0].used).toBe(false);
  });
});

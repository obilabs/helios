/**
 * PUT /organization/settings and the organization's domain.
 *
 * Google sign-in matches the ID token's hosted domain against this domain, and
 * the Google sign-in rule is seeded for it. So the value is checked (a plain,
 * lower-case domain name), a change is recorded with the old and new value,
 * the old domain's Google rule is replaced in the same transaction as the
 * update, and the organization's cached impersonation domains are dropped.
 *
 * The real router and lib/organization-domain.ts run; the database, the
 * session and the audit helper are stand-ins that record what was asked.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
// Built at run time: no domain below is a real organization's.
const OLD_DOMAIN = ['old', 'example', 'com'].join('.');
const NEW_DOMAIN = ['new', 'example', 'com'].join('.');

type Q = { sql: string; params: unknown[]; inTx: boolean };
const queries: Q[] = [];
let inTx = false;
let storedDomain: string | null = OLD_DOMAIN;
// What the locked read inside the transaction finds (undefined: the same as storedDomain).
let lockedDomain: string | null | undefined;
let ableToSignIn = 1;
let googleProvider = true;
let auditWritable = true;
const audits: Array<{ change: any; outcomes: any[] }> = [];
const forget = jest.fn();

const query = jest.fn(async (sql: string, params: unknown[] = []) => {
  queries.push({ sql, params, inTx });
  if (sql.includes('FOR UPDATE')) {
    const d = lockedDomain === undefined ? storedDomain : lockedDomain;
    return { rows: [{ domain: d }] };
  }
  if (sql.includes('AS able')) return { rows: [{ able: ableToSignIn }] };
  if (sql.startsWith('SELECT domain FROM organizations')) return { rows: storedDomain === undefined ? [] : [{ domain: storedDomain }] };
  if (sql.includes('UPDATE organizations')) return { rows: [{ id: ORG_ID }] };
  if (sql.includes('FROM sign_in_providers WHERE')) return { rows: googleProvider ? [{ '?column?': 1 }] : [] };
  if (sql.includes('FROM organizations o')) return { rows: [{ id: ORG_ID, name: 'Org', domain: NEW_DOMAIN, created_at: new Date(0), updated_at: new Date(0) }] };
  return { rows: [] };
});

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: {
    query,
    inTransaction: async (work: () => Promise<unknown>) => {
      inTx = true;
      try { return await work(); } finally { inTx = false; }
    },
  },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'u-admin', email: 'admin@test.invalid', role: 'admin', permissions: ['admin:full'], organizationId: ORG_ID };
    next();
  },
  optionalAuth: (_req: any, _res: any, next: any) => next(),
}));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../lib/audited-change.js', () => ({
  AUDIT_REFUSAL: 'Not changed: the action could not be recorded in the audit log.',
  auditRequestId: () => 'req-1',
  beginAudit: async (_req: unknown, change: any) => {
    if (!auditWritable) return null;
    const entry = { change, outcomes: [] as any[] };
    audits.push(entry);
    return { done: async (outcome: string, result: unknown) => { entry.outcomes.push({ outcome, result }); } };
  },
  closeAuditOnFinish: (): void => undefined,
}));
jest.unstable_mockModule('../lib/google-delegation-subject.js', () => ({
  delegationSubject: jest.fn(),
  personSubject: jest.fn(),
  inWorkspaceDomains: jest.fn(),
  userClient: jest.fn(),
  storedDelegationSettings: jest.fn(),
  getAllowedImpersonationDomains: jest.fn(),
  __resetImpersonationDomainCache: jest.fn(),
  GoogleSubjectRefused: class extends Error {},
  forgetAllowedImpersonationDomains: forget,
}));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({
  securityAudit: { log: jest.fn(async () => undefined), logRequired: jest.fn(async () => 'audit') },
  AuditActions: new Proxy({}, { get: (_t, k) => String(k).toLowerCase() }),
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({
  activityTracker: { track: jest.fn(async () => undefined), trackGroupChange: jest.fn(async () => undefined), trackUserChange: jest.fn(async () => undefined) },
}));
jest.unstable_mockModule('../services/dynamic-group.service.js', () => ({
  dynamicGroupService: {}, DynamicGroupField: {}, DynamicGroupOperator: {}, RuleLogic: {},
}));
jest.unstable_mockModule('../services/password-setup.service.js', () => ({
  PasswordSetupService: { sendPasswordSetupEmail: jest.fn(async () => ({ state: 'sent', queueId: 'q' })) },
}));
jest.unstable_mockModule('../services/sync-scheduler.service.js', () => ({
  syncScheduler: { manualSync: jest.fn(async () => ({ success: true })) },
}));

const { default: organizationRouter } = await import('../routes/organization.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  a.use('/api/v1/organization', organizationRouter);
  return a;
}
const put = (body: unknown) => request(app()).put('/api/v1/organization/settings').send(body as object);
const updates = () => queries.filter((q) => q.sql.includes('UPDATE organizations'));
const ruleDeletes = () => queries.filter((q) => q.sql.includes('DELETE FROM sign_in_domains'));
const seeds = () => queries.filter((q) => q.sql.includes('helios_ensure_google_provider'));

beforeEach(() => {
  queries.length = 0;
  audits.length = 0;
  storedDomain = OLD_DOMAIN;
  lockedDomain = undefined;
  ableToSignIn = 1;
  googleProvider = true;
  auditWritable = true;
  forget.mockReset();
});

describe('PUT /organization/settings: the domain is checked', () => {
  it.each([
    ['an address', `name@${NEW_DOMAIN}`],
    ['a link with a scheme and path', `https://${NEW_DOMAIN}/about`],
    ['a scheme only', `http://${NEW_DOMAIN}`],
    ['words with spaces', 'not a domain'],
    ['a single label', 'localhost'],
    ['a trailing dot', `${NEW_DOMAIN}.`],
    ['blank after trimming', '   '],
    ['a number', 42],
  ])('refuses %s with 400 validation_failed naming the field, and changes nothing', async (_label, value) => {
    const res = await put({ domain: value });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.details.fields).toEqual([expect.objectContaining({ field: 'domain' })]);
    expect(updates()).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('stores the domain trimmed and lower-cased', async () => {
    const res = await put({ domain: `  ${NEW_DOMAIN.toUpperCase()}  ` });
    expect(res.status).toBe(200);
    expect(updates()[0].params).toEqual([NEW_DOMAIN, ORG_ID]);
  });
});

describe('PUT /organization/settings: a domain change', () => {
  it('is recorded first with the old value, and closed with the new one', async () => {
    const res = await put({ domain: NEW_DOMAIN });
    expect(res.status).toBe(200);
    expect(audits).toHaveLength(1);
    expect(audits[0].change).toMatchObject({
      action: 'settings.organization_domain.update',
      targetType: 'organization',
      targetId: ORG_ID,
      changesBefore: { domain: OLD_DOMAIN },
    });
    expect(audits[0].outcomes).toEqual([{ outcome: 'success', result: { changesAfter: { domain: NEW_DOMAIN } } }]);
  });

  it('is refused, with nothing changed, when it cannot be recorded', async () => {
    auditWritable = false;
    const res = await put({ domain: NEW_DOMAIN });
    expect(res.status).toBe(500);
    expect(updates()).toEqual([]);
    expect(ruleDeletes()).toEqual([]);
  });

  it('removes the old domain\'s Google rule and seeds the new one, in the update\'s transaction', async () => {
    await put({ domain: NEW_DOMAIN });
    expect(updates()).toHaveLength(1);
    expect(ruleDeletes()).toHaveLength(1);
    expect(ruleDeletes()[0].params).toEqual([ORG_ID, OLD_DOMAIN]);
    expect(seeds()).toHaveLength(1);
    for (const q of [...updates(), ...ruleDeletes(), ...seeds()]) expect(q.inTx).toBe(true);
    // The rule goes after the update, so the seed reads the new domain.
    const order = queries.map((q) => q.sql);
    expect(order.findIndex((s) => s.includes('UPDATE organizations')))
      .toBeLessThan(order.findIndex((s) => s.includes('helios_ensure_google_provider')));
  });

  it('does not seed a rule when Sign in with Google was never set up', async () => {
    googleProvider = false;
    await put({ domain: NEW_DOMAIN });
    expect(ruleDeletes()).toHaveLength(1);
    expect(seeds()).toEqual([]);
  });

  it('drops the organization\'s cached impersonation domains', async () => {
    await put({ domain: NEW_DOMAIN });
    expect(forget).toHaveBeenCalledWith(ORG_ID);
  });

  it('control: a name-only change writes no domain audit and leaves the rules alone', async () => {
    const res = await put({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(audits).toEqual([]);
    expect(ruleDeletes()).toEqual([]);
    expect(seeds()).toEqual([]);
    expect(forget).not.toHaveBeenCalled();
  });

  it('control: saving the same domain again changes no rule and writes no domain audit', async () => {
    const res = await put({ name: 'Org', domain: OLD_DOMAIN });
    expect(res.status).toBe(200);
    expect(audits).toEqual([]);
    expect(ruleDeletes()).toEqual([]);
  });
});

describe('PUT /organization/settings: domains that are not an organization\'s', () => {
  it.each(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'proton.me', 'GMAIL.COM '])(
    'refuses the personal email service %j with validation_failed, and changes nothing',
    async (value) => {
      const res = await put({ domain: value });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_failed');
      expect(res.body.error.message).toMatch(/personal email service/);
      expect(res.body.error.details.fields).toEqual([expect.objectContaining({ field: 'domain' })]);
      expect(updates()).toEqual([]);
      expect(ruleDeletes()).toEqual([]);
      expect(audits).toEqual([]);
    },
  );

  it('says a name with non-Latin letters is entered in its xn-- form', async () => {
    const res = await put({ domain: ['b\u00fccher', 'example'].join('.') });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
    expect(res.body.error.message).toMatch(/xn--/);
  });

  it('refuses a top-level label that ends in a hyphen', async () => {
    const res = await put({ domain: ['example', 'co-'].join('.') });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_failed');
  });

  it('control: an xn-- name is accepted', async () => {
    const res = await put({ domain: ['xn--bcher-kva', 'example'].join('.') });
    expect(res.status).toBe(200);
  });
});

describe('PUT /organization/settings: nobody who runs Helios could sign in', () => {
  it('is refused with 409 would_lock_out_admins, says what to do, and changes nothing', async () => {
    ableToSignIn = 0;
    const res = await put({ domain: NEW_DOMAIN });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('would_lock_out_admins');
    expect(res.body.error.message).toMatch(/password/);
    expect(res.body.error.message).toMatch(/domain/);
    expect(updates()).toEqual([]);
    expect(ruleDeletes()).toEqual([]);
    expect(seeds()).toEqual([]);
    expect(forget).not.toHaveBeenCalled();
    expect(audits).toHaveLength(1);
    expect(audits[0].outcomes).toEqual([{ outcome: 'blocked', result: { errorMessage: expect.any(String) } }]);
  });

  it('asks about the new domain, inside the transaction, after the row is locked', async () => {
    await put({ domain: NEW_DOMAIN });
    const ask = queries.find((q) => q.sql.includes('AS able'))!;
    expect(ask.params).toEqual([ORG_ID, NEW_DOMAIN]);
    expect(ask.inTx).toBe(true);
    const order = queries.map((q) => q.sql);
    expect(order.findIndex((s) => s.includes('FOR UPDATE'))).toBeLessThan(order.findIndex((s) => s.includes('AS able')));
  });

  it('control: a name-only change does not ask', async () => {
    ableToSignIn = 0;
    const res = await put({ name: 'Renamed' });
    expect(res.status).toBe(200);
    expect(queries.some((q) => q.sql.includes('AS able'))).toBe(false);
  });
});

describe('PUT /organization/settings: two saves at once', () => {
  it('reads the domain again, locked, inside the transaction, and replaces that domain\'s rule', async () => {
    // Another save moved the domain on between this save's first read and its transaction.
    const moved = ['moved', 'example', 'com'].join('.');
    lockedDomain = moved;
    const res = await put({ domain: NEW_DOMAIN });
    expect(res.status).toBe(200);
    const locked = queries.find((q) => q.sql.includes('FOR UPDATE'))!;
    expect(locked.inTx).toBe(true);
    expect(ruleDeletes()[0].params).toEqual([ORG_ID, moved]);
  });

  it('refuses with 409 when another save changed the domain this save meant to keep', async () => {
    lockedDomain = ['moved', 'example', 'com'].join('.');
    const res = await put({ name: 'Org', domain: OLD_DOMAIN });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('conflict');
    expect(updates()).toEqual([]);
    expect(ruleDeletes()).toEqual([]);
  });
});

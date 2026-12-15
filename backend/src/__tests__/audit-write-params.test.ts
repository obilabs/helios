/**
 * What the audit service hands helios_audit_write().
 *
 * A Google id passed as the audit target is kept as the target id: core's
 * target_id is text, so a short hex group id no longer fails the write (on a
 * real tenant on 2026-12-01 it did, when the column was a uuid). Fields core's
 * row has no column for go in changes_after._audit. A request's actor is a
 * key, never the session it rides on: a vendor key is a provider, a service
 * key an api_key.
 */
import { jest, describe, it, expect } from '@jest/globals';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { auditWriteParams } = await import('../services/security-audit.service.js');
const { auditActorOf, setAuditActor, accountActorId, hasSessionCookie } = await import('../lib/audit-actor.js');

const ORG = '3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b';
const ACCOUNT = '11111111-2222-4333-8444-555555555555';
const KEY = '99999999-8888-4777-8666-555555555555';

describe('auditWriteParams', () => {
  it('keeps a Google id as the target id, next to the name', () => {
    const p = auditWriteParams({
      action: 'group.create', organizationId: ORG, outcome: 'success', actorId: ACCOUNT,
      targetType: 'group', targetId: '03j2qqm33c5fl2k', targetIdentifier: 'sales@example.com',
    }, 'admin');
    expect(p[8]).toBe('03j2qqm33c5fl2k');
    expect(p[9]).toBe('sales@example.com');
  });

  it('puts request id, user agent, ticket, error and risk score in _audit, and drops empty ones', () => {
    const p = auditWriteParams({
      action: 'person.update', organizationId: ORG, outcome: 'failure', actorId: ACCOUNT,
      requestId: 'req-1', actorUserAgent: 'agent', ticketReference: 'T-1', errorMessage: 'refused',
      errorCode: 'E1', riskScore: 30, sessionId: '', context: { reason: 'test', empty: undefined },
    }, 'admin');
    expect(JSON.parse(p[13] as string)).toEqual({
      request_id: 'req-1', user_agent: 'agent', ticket_reference: 'T-1', error: 'refused',
      error_code: 'E1', risk_score: 30, reason: 'test',
    });
  });

  it('defaults to an account actor and never sends a non-uuid id', () => {
    const p = auditWriteParams({ action: 'x.y', organizationId: 'not-a-uuid', outcome: 'success', actorId: 'unknown' }, 'admin');
    expect([p[0], p[1], p[2]]).toEqual([null, 'account', null]);
  });

  it('opens a review when flagged', () => {
    expect(auditWriteParams({ action: 'x.y', organizationId: ORG, outcome: 'success', flagged: true }, 'admin')[14]).toBe(true);
    expect(auditWriteParams({ action: 'x.y', organizationId: ORG, outcome: 'success' }, 'admin')[14]).toBe(false);
  });
});

describe('auditActorOf', () => {
  const req = (extra: Record<string, unknown> = {}) => ({ headers: {}, ...extra }) as any;

  it('is the actor the auth middleware set, never read from req.user', () => {
    const r = req({ user: { userId: KEY, email: 'tess@acme.example' } });
    setAuditActor(r, {
      actorType: 'provider', actorId: KEY, actorEmail: 'tess@acme.example',
      context: { key_type: 'vendor', reported_name: 'Tess' },
    });
    expect(auditActorOf(r)).toEqual({
      actorType: 'provider', actorId: KEY, actorEmail: 'tess@acme.example',
      context: { key_type: 'vendor', reported_name: 'Tess' },
    });
    expect(accountActorId(r)).toBeNull();
  });

  it('a session is its account', () => {
    const r = req();
    setAuditActor(r, { actorType: 'account', actorId: ACCOUNT, actorEmail: 'a@example.com' });
    expect(auditActorOf(r)).toEqual({ actorType: 'account', actorId: ACCOUNT, actorEmail: 'a@example.com' });
    expect(accountActorId(r)).toBe(ACCOUNT);
  });

  it('one request has one actor: a later credential cannot replace it, only add detail', () => {
    const r = req();
    setAuditActor(r, { actorType: 'provider', actorId: KEY, context: { key_type: 'mtp_pairing' } });
    setAuditActor(r, { actorType: 'provider', actorId: KEY, actorEmail: 'msp@example.com', context: { reported_name: 'M' } });
    expect(auditActorOf(r)).toEqual({
      actorType: 'provider', actorId: KEY, actorEmail: 'msp@example.com',
      context: { key_type: 'mtp_pairing', reported_name: 'M' },
    });
    expect(() => setAuditActor(r, { actorType: 'account', actorId: ACCOUNT })).toThrow(/different audit actor/);
  });

  it('nothing set is the system, even with req.user', () => {
    expect(auditActorOf(req({ user: { userId: ACCOUNT } }))).toEqual({ actorType: 'system' });
  });

  it('finds a session cookie by name, in parsed cookies or the header', () => {
    expect(hasSessionCookie(req({ cookies: { 'helios.session_token': 'x' } }))).toBe(true);
    expect(hasSessionCookie(req({ headers: { cookie: 'a=1; __Secure-helios.session_token=x' } }))).toBe(true);
    expect(hasSessionCookie(req({ headers: { cookie: 'a=1' } }))).toBe(false);
  });
});

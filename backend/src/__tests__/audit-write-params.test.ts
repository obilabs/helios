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
const { auditActorOf } = await import('../lib/audit-actor.js');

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
  const req = (extra: Record<string, unknown>) => extra as any;

  it('a session is its account', () => {
    expect(auditActorOf(req({ user: { userId: ACCOUNT, email: 'a@example.com' } })))
      .toEqual({ actorType: 'account', actorId: ACCOUNT, actorEmail: 'a@example.com' });
  });

  it('a vendor key is a provider with the person it reported, even with req.user set', () => {
    const actor = auditActorOf(req({
      user: { userId: KEY, email: 'tess@acme.example' },
      apiKey: { id: KEY, type: 'vendor' },
      actorContext: { name: 'Tess', email: 'tess@acme.example', clientReference: 'T-9' },
    }));
    expect(actor).toEqual({
      actorType: 'provider', actorId: KEY, actorEmail: 'tess@acme.example',
      context: { key_type: 'vendor', reported_name: 'Tess', ticket_reference: 'T-9' },
    });
  });

  it('a service key is an api_key; an MTP pairing is a provider', () => {
    expect(auditActorOf(req({ apiKey: { id: KEY, type: 'service' } })))
      .toEqual({ actorType: 'api_key', actorId: KEY, context: { key_type: 'service' } });
    expect(auditActorOf(req({ mtpPairing: { id: KEY }, mtpActor: { email: 'msp@example.com' } })))
      .toMatchObject({ actorType: 'provider', actorId: KEY, actorEmail: 'msp@example.com' });
  });

  it('no session and no key is the system', () => {
    expect(auditActorOf(req({}))).toEqual({ actorType: 'system' });
  });
});

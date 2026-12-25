/**
 * What the app register shows, worked out from the stored Google events.
 * The rule throughout: never show an admin something as settled or safe
 * without an event that says so.
 */
import { describe, it, expect } from '@jest/globals';
import { buildRegisterSummary, type StoredEvent, type PullState } from '../lib/app-access-register.js';

const NOW = new Date('2026-11-30T12:00:00Z');
const PULLED: PullState = { last_success_at: '2026-11-30T11:55:00Z', last_attempt_at: '2026-11-30T11:55:00Z', last_error: null, covered_from: '2026-06-03T11:55:00Z', truncated: false };
const NEVER: PullState = { last_success_at: null, last_attempt_at: '2026-11-30T11:55:00Z', last_error: 'unauthorized_client', covered_from: null, truncated: false };

let n = 0;
function ev(e: Partial<StoredEvent> & Pick<StoredEvent, 'eventName' | 'occurredAt'>): StoredEvent {
  n++;
  return { source: e.eventName === 'request' || e.eventName === 'deny' ? 'token' : 'admin', actorEmail: null, clientId: null, appName: null,
    orgUnit: null, oldValue: null, newValue: null, scopes: null, scopeRisk: null, ...e, id: `e${n}` } as StoredEvent;
}
const request = (at: string, who = 'pat@example.test', clientId = 'app-1') =>
  ev({ eventName: 'request', occurredAt: at, actorEmail: who, clientId, appName: 'Example Meetings', scopes: ['openid'], scopeRisk: { openid: 'LOW' } });
const decision = (at: string, value: string, orgUnit = 'Example Org', clientId = 'app-1') =>
  ev({ eventName: 'CHANGE_APP_ACCESS', occurredAt: at, actorEmail: 'admin@example.test', clientId, appName: 'Example Meetings', orgUnit, oldValue: 'Unconfigured', newValue: value });
const setting = (at: string, value: string, orgUnit = 'Example Org') =>
  ev({ eventName: 'CHANGE_UNCONFIGURED_APPS_ACCESS', occurredAt: at, actorEmail: 'admin@example.test', orgUnit, newValue: value });

describe('workspace posture', () => {
  it('is "not checked" when Helios has never read Google’s log', () => {
    const s = buildRegisterSummary([setting('2026-11-30T10:00:00Z', "Don't Allow")], NEVER, NOW);
    expect(s.posture.status).toBe('not_checked');
  });

  it('is "not confirmed" when the log was read but shows no change', () => {
    const s = buildRegisterSummary([], PULLED, NOW);
    expect(s.posture).toMatchObject({ status: 'not_confirmed', checked_from: PULLED.covered_from });
  });

  it('takes the latest value per org unit', () => {
    const s = buildRegisterSummary([setting('2026-11-30T10:25:00Z', "Don't Allow"), setting('2026-11-30T10:28:00Z', 'Allow')], PULLED, NOW);
    expect(s.posture.status).toBe('allow');
    expect(s.posture.by_org_unit).toEqual([expect.objectContaining({ org_unit: 'Example Org', value: 'allow', changed_by: 'admin@example.test' })]);
  });

  it('is "mixed" when org units differ, never the safer one', () => {
    const s = buildRegisterSummary([setting('2026-11-01T00:00:00Z', "Don't Allow"), setting('2026-11-02T00:00:00Z', 'Allow', 'Sales')], PULLED, NOW);
    expect(s.posture.status).toBe('mixed');
    expect(s.posture.by_org_unit.map((o) => [o.org_unit, o.value])).toEqual([['Example Org', 'block'], ['Sales', 'allow']]);
  });

  it('never takes a sub-unit’s change as the whole workspace', () => {
    const s = buildRegisterSummary([setting('2026-11-01T00:00:00Z', "Don't Allow", 'Contractors')], PULLED, NOW, { orgUnits: { rootName: 'Example Org', childNames: ['Contractors', 'Sales'] } });
    expect(s.posture).toMatchObject({ status: 'partial', root_confirmed: false });
    expect(s.posture.by_org_unit[0].scope).toBe('org_unit');
  });

  it('confirms the whole workspace only from a top-level change', () => {
    const s = buildRegisterSummary([setting('2026-11-01T00:00:00Z', "Don't Allow")], PULLED, NOW, { orgUnits: { rootName: 'Example Org', childNames: ['Sales'] } });
    expect(s.posture).toMatchObject({ status: 'block', root_confirmed: true });
    expect(s.posture.by_org_unit[0].scope).toBe('workspace');
  });

  it('ignores a deleted unit for the verdict but still lists it (seen on the trial: test unit deleted)', () => {
    const s = buildRegisterSummary([
      setting('2026-11-30T13:53:00Z', 'Allow'),
      setting('2026-11-30T14:28:12Z', "Don't Allow", 'Helios Test'),
    ], PULLED, NOW, { orgUnits: { rootName: 'Example Org', childNames: ['Workspace Guests', 'Staff'] } });
    expect(s.posture).toMatchObject({ status: 'allow', root_confirmed: true });
    expect(s.posture.by_org_unit.map((o) => [o.org_unit, o.scope])).toEqual([['Example Org', 'workspace'], ['Helios Test', 'unknown']]);
  });

  it('reports a live sub-unit set differently as mixed (seen on the trial)', () => {
    const s = buildRegisterSummary([
      setting('2026-11-30T13:53:00Z', 'Allow'),
      setting('2026-11-30T14:28:12Z', "Don't Allow", 'Helios Test'),
    ], PULLED, NOW, { orgUnits: { rootName: 'Example Org', childNames: ['Helios Test'] } });
    expect(s.posture.status).toBe('mixed');
  });

  it('says not confirmed when only units that no longer exist were changed', () => {
    const s = buildRegisterSummary([setting('2026-11-01T00:00:00Z', "Don't Allow", 'Gone')], PULLED, NOW, { orgUnits: { rootName: 'Example Org', childNames: [] } });
    expect(s.posture.status).toBe('not_confirmed');
  });

  it('does not confirm the whole workspace when the org unit list could not be read', () => {
    const s = buildRegisterSummary([setting('2026-11-01T00:00:00Z', "Don't Allow")], PULLED, NOW, { orgUnits: null });
    expect(s.posture).toMatchObject({ status: 'block', root_confirmed: false });
    expect(s.posture.by_org_unit[0].scope).toBe('unknown');
  });

  it('uses refused sign-ins already grouped by the database when given', () => {
    const groups = [{ client_id: 'app-1', app_name: 'A', person_email: 'pat@example.test', reason: 'SCOPE_BLOCK', count: 7000, first_at: '2026-11-01T00:00:00.000Z', last_at: '2026-11-30T00:00:00.000Z' }];
    expect(buildRegisterSummary([], PULLED, NOW, { denyGroups: groups }).blocked_attempts).toEqual(groups);
  });

  it('shows a value it does not recognise as Google wrote it', () => {
    const s = buildRegisterSummary([setting('2026-11-01T00:00:00Z', 'Allow Sign-in Only')], PULLED, NOW);
    expect(s.posture.status).toBe('other');
    expect(s.posture.by_org_unit[0]).toMatchObject({ value: 'other', raw_value: 'Allow Sign-in Only' });
  });
});

describe('access requests', () => {
  it('waits for a decision in Google, with its age', () => {
    const s = buildRegisterSummary([request('2026-11-28T12:00:00Z')], PULLED, NOW);
    expect(s.requests).toEqual([expect.objectContaining({ client_id: 'app-1', requester: 'pat@example.test', status: 'waiting', age_days: 2, current: null })]);
  });

  it('is decided by a later decision, naming who and where', () => {
    const s = buildRegisterSummary([request('2026-11-30T10:26:00Z'), decision('2026-11-30T11:16:00Z', 'Limited')], PULLED, NOW);
    expect(s.requests[0]).toMatchObject({ status: 'decided', current: { access: 'limited', org_unit: 'Example Org', by: 'admin@example.test' } });
  });

  it('says "asked again" when someone requests an app after it was decided', () => {
    const s = buildRegisterSummary([decision('2026-11-28T07:26:00Z', 'Blocked'), request('2026-11-30T10:00:00Z')], PULLED, NOW);
    expect(s.requests[0]).toMatchObject({ status: 'asked_again', current: { access: 'blocked' } });
  });

  it('waits again when the app’s setting is removed after the request', () => {
    const s = buildRegisterSummary([request('2026-11-30T09:00:00Z'), decision('2026-11-30T10:00:00Z', 'Unconfigured')], PULLED, NOW);
    expect(s.requests[0]).toMatchObject({ status: 'waiting', current: { access: 'not_configured' } });
  });

  it('keeps one row per person per app, the latest request', () => {
    const s = buildRegisterSummary([request('2026-11-29T09:00:00Z'), request('2026-11-30T09:00:00Z'), request('2026-11-30T09:30:00Z', 'sam@example.test')], PULLED, NOW);
    expect(s.requests.map((r) => [r.requester, r.requested_at])).toEqual([
      ['sam@example.test', '2026-11-30T09:30:00.000Z'], ['pat@example.test', '2026-11-30T09:00:00.000Z'],
    ]);
  });
});

describe('app decisions', () => {
  it('lists every decided app from the log, including blocked apps nobody holds', () => {
    const s = buildRegisterSummary([decision('2026-11-28T07:26:00Z', 'Blocked', 'Example Org', 'app-2'), decision('2026-11-30T11:16:00Z', 'Limited')], PULLED, NOW);
    expect(s.app_decisions.map((d) => [d.client_id, d.access])).toEqual([['app-1', 'limited'], ['app-2', 'blocked']]);
  });

  it('keeps the latest decision per org unit, and shows unknown values as written', () => {
    const s = buildRegisterSummary([decision('2026-11-02T00:00:00Z', 'Blocked', 'Sales'), decision('2026-11-02T00:00:00Z', 'Blocked', 'Warehouse'), decision('2026-11-01T00:00:00Z', 'Blocked'), decision('2026-11-02T00:00:00Z', 'Trusted')], PULLED, NOW);
    expect(s.app_decisions.map((d) => [d.org_unit, d.access, d.raw_value])).toEqual([['Example Org', 'other', 'Trusted'], ['Sales', 'blocked', 'Blocked'], ['Warehouse', 'blocked', 'Blocked']]);
  });
});

describe('blocked attempts', () => {
  it('groups refused sign-ins by person, app and reason', () => {
    const deny = (at: string, reason: string) => ev({ eventName: 'deny', occurredAt: at, actorEmail: 'pat@example.test', clientId: 'app-1', appName: 'Example Meetings', newValue: reason });
    const s = buildRegisterSummary([deny('2026-11-30T10:26:02Z', 'SCOPE_BLOCK'), deny('2026-11-30T10:26:01Z', 'SCOPE_BLOCK'), deny('2026-11-30T10:26:03Z', 'SCOPE_BLOCK'), deny('2026-11-28T07:32:00Z', 'EXPLICIT_ADMIN_BLOCK')], PULLED, NOW);
    expect(s.blocked_attempts).toEqual([
      { client_id: 'app-1', app_name: 'Example Meetings', person_email: 'pat@example.test', reason: 'SCOPE_BLOCK', count: 3, first_at: '2026-11-30T10:26:01.000Z', last_at: '2026-11-30T10:26:03.000Z' },
      expect.objectContaining({ reason: 'EXPLICIT_ADMIN_BLOCK', count: 1 }),
    ]);
  });
});

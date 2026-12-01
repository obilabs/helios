/**
 * The register's posture once Helios can read Google's setting (Policy API):
 * the read decides, the log adds who and when, and the log wins only when it
 * records a change made after the last read. Without a read, slice 1's
 * log-only rules apply unchanged.
 */
import { describe, it, expect } from '@jest/globals';
import { buildRegisterSummary, policyCheckOf, type StoredEvent, type PullState, type PolicyReadState, type OrgUnitTree } from '../lib/app-access-register.js';
import type { GooglePolicy } from '../lib/app-access-policy.js';

const NOW = new Date('2026-12-01T12:00:00Z');
const PULLED: PullState = { lastSuccessAt: '2026-12-01T11:55:00Z', lastAttemptAt: '2026-12-01T11:55:00Z', lastError: null, coveredFrom: '2026-06-04T11:55:00Z', truncated: false };
const ROOT = '03root';
const STAFF = '03staff';
const TREE: OrgUnitTree = { rootName: 'Example Org', childNames: ['Staff'], rootId: ROOT, namesById: { [ROOT]: 'Example Org', [STAFF]: 'Staff' } };

const pol = (orgUnit: string, accessLevel?: string): GooglePolicy => ({
  type: 'ADMIN',
  policyQuery: { orgUnit: `orgUnits/${orgUnit}`, sortOrder: 1 },
  setting: { type: 'settings/api_controls.unconfigured_third_party_apps', value: accessLevel ? { accessLevel } : {} },
});
const read = (policies: GooglePolicy[], at = '2026-12-01T11:55:00Z'): PolicyReadState =>
  ({ lastAttemptAt: at, lastSuccessAt: at, lastError: null, lastErrorKind: null, policies, truncated: false });
const failed = (kind: string, lastSuccessAt: string | null = null, policies: GooglePolicy[] | null = null): PolicyReadState =>
  ({ lastAttemptAt: '2026-12-01T11:55:00Z', lastSuccessAt, lastError: 'unauthorized_client', lastErrorKind: kind, policies, truncated: false });

let n = 0;
const setting = (at: string, value: string, orgUnit = 'Example Org'): StoredEvent =>
  ({ id: `e${++n}`, source: 'admin', eventName: 'CHANGE_UNCONFIGURED_APPS_ACCESS', occurredAt: at, actorEmail: 'admin@example.test',
    clientId: null, appName: null, orgUnit, oldValue: null, newValue: value, scopes: null, scopeRisk: null });

describe('posture from Google’s settings', () => {
  it("confirms an open workspace that never changed the setting (Google's default)", () => {
    const s = buildRegisterSummary([], PULLED, NOW, { orgUnits: TREE, policy: read([]) });
    expect(s.posture).toMatchObject({ status: 'allow', source: 'policy', rootConfirmed: true, readAt: '2026-12-01T11:55:00.000Z' });
    expect(s.posture.byOrgUnit).toEqual([expect.objectContaining({ orgUnit: 'Example Org', scope: 'workspace', isDefault: true, changedBy: null, changedAt: null })]);
  });

  it('confirms a closed workspace and adds who closed it from the log', () => {
    const s = buildRegisterSummary([setting('2026-11-30T10:26:00Z', "Don't Allow")], PULLED, NOW, { orgUnits: TREE, policy: read([pol(ROOT, 'BLOCK_ALL')]) });
    expect(s.posture).toMatchObject({ status: 'block', source: 'policy', rootConfirmed: true });
    expect(s.posture.byOrgUnit[0]).toMatchObject({ rawValue: "Don't Allow", changedBy: 'admin@example.test', changedAt: '2026-11-30T10:26:00.000Z' });
  });

  it('does not borrow who/when from a log entry that disagrees with the setting', () => {
    const s = buildRegisterSummary([setting('2026-11-30T10:26:00Z', 'Allow')], PULLED, NOW, { orgUnits: TREE, policy: read([pol(ROOT, 'BLOCK_ALL')]) });
    expect(s.posture.byOrgUnit[0]).toMatchObject({ value: 'block', changedBy: null, changedAt: null });
  });

  it('reads "partial" when only a sub-unit is closed and "mixed" when the top level is set and a unit differs', () => {
    expect(buildRegisterSummary([], PULLED, NOW, { orgUnits: TREE, policy: read([pol(STAFF, 'BLOCK_ALL')]) }).posture.status).toBe('partial');
    const mixed = buildRegisterSummary([], PULLED, NOW, { orgUnits: TREE, policy: read([pol(ROOT, 'BLOCK_ALL'), pol(STAFF, 'ALLOW_SIGN_IN_ONLY')]) });
    expect(mixed.posture.status).toBe('mixed');
    expect(mixed.posture.byOrgUnit.map((o) => [o.orgUnit, o.scope, o.value])).toEqual([['Example Org', 'workspace', 'block'], ['Staff', 'org_unit', 'sign_in_only']]);
  });

  it('decides even when the log has never been read', () => {
    const never: PullState = { ...PULLED, lastSuccessAt: null, coveredFrom: null };
    expect(buildRegisterSummary([], never, NOW, { orgUnits: TREE, policy: read([pol(ROOT, 'BLOCK_ALL')]) }).posture.status).toBe('block');
  });

  it('lets the log win when it records a change after the last read', () => {
    const s = buildRegisterSummary([setting('2026-12-01T11:58:00Z', 'Allow')], PULLED, NOW, { orgUnits: TREE, policy: read([pol(ROOT, 'BLOCK_ALL')]) });
    expect(s.posture).toMatchObject({ source: 'log', status: 'allow', readAt: null });
  });

  it('falls back to the log when the top level is unknown', () => {
    const noRoot: OrgUnitTree = { rootName: null, childNames: ['Staff'] };
    const s = buildRegisterSummary([], PULLED, NOW, { orgUnits: noRoot, policy: read([pol(ROOT, 'BLOCK_ALL')]) });
    expect(s.posture).toMatchObject({ source: 'log', status: 'not_confirmed', rootConfirmed: false });
    expect(buildRegisterSummary([], PULLED, NOW, { orgUnits: null, policy: read([pol(ROOT, 'BLOCK_ALL')]) }).posture.source).toBe('log');
  });

  it('keeps slice 1 behaviour when there is no read at all', () => {
    const s = buildRegisterSummary([], PULLED, NOW, { orgUnits: TREE });
    expect(s.posture).toMatchObject({ source: 'log', status: 'not_confirmed', policyCheck: { status: 'not_read' } });
  });

  it('uses the last good read when the latest attempt failed, and reports the failure', () => {
    const state = failed('error', '2026-12-01T10:55:00Z', [pol(ROOT, 'BLOCK_ALL')]);
    const s = buildRegisterSummary([], PULLED, NOW, { orgUnits: TREE, policy: state });
    expect(s.posture).toMatchObject({ source: 'policy', status: 'block', readAt: '2026-12-01T10:55:00.000Z', policyCheck: { status: 'error' } });
  });
});

describe('policy read status', () => {
  it('names what to fix after a failed read', () => {
    expect(policyCheckOf(null).status).toBe('not_read');
    expect(policyCheckOf(failed('scope_missing'))).toMatchObject({ status: 'scope_missing', error: 'unauthorized_client' });
    expect(policyCheckOf(failed('api_disabled')).status).toBe('api_disabled');
    expect(policyCheckOf(failed('something_new')).status).toBe('error');
  });

  it('is ok when the last attempt succeeded, even after an earlier failure', () => {
    const s: PolicyReadState = { ...read([]), lastError: 'old', lastErrorKind: 'scope_missing' };
    expect(policyCheckOf(s)).toMatchObject({ status: 'ok', error: null });
  });
});

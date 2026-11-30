import { describe, it, expect } from 'vitest';
import { postureText, requestStatusText, rejectionText, accessText, riskSummary, who } from './appRegisterText';

const ou = (value: 'allow' | 'block' | 'other', rawValue: string, orgUnit = 'Example Org') =>
  ({ orgUnit, value, rawValue, changedBy: 'admin@example.test', changedAt: '2026-11-30T10:28:26Z' });

describe('postureText', () => {
  it('never reads as safe before Helios has looked', () => {
    const t = postureText('not_checked', [], null, 'unauthorized_client');
    expect(t.tone).toBe('neutral');
    expect(t.title).toBe('Not checked yet');
    expect(t.detail).toContain('unauthorized_client');
  });

  it('treats "no change seen" as probably open, because Google’s default is open', () => {
    const t = postureText('not_confirmed', [], '2026-06-03T00:00:00Z', null);
    expect(t.tone).toBe('warning');
    expect(t.title).toMatch(/probably open/i);
  });

  it('names who opened or closed it and where', () => {
    expect(postureText('allow', [ou('allow', 'Allow')], null, null)).toMatchObject({ tone: 'warning', title: 'Any third-party app can connect' });
    const closed = postureText('block', [ou('block', "Don't Allow")], null, null);
    expect(closed.tone).toBe('ok');
    expect(closed.detail).toContain('Example Org');
    expect(closed.detail).toContain('admin@example.test');
  });

  it('shows an unrecognised value as Google wrote it, and mixed org units as a warning', () => {
    expect(postureText('other', [ou('other', 'Sign-in only')], null, null).title).toBe('Set to "Sign-in only"');
    const mixed = postureText('mixed', [ou('block', "Don't Allow"), ou('allow', 'Allow', 'Sales')], null, null);
    expect(mixed.tone).toBe('warning');
    expect(mixed.detail).toContain('Sales: "Allow"');
  });
});

describe('requestStatusText', () => {
  const current = { clientId: 'c', appName: 'App', orgUnit: 'Example Org', access: 'limited' as const, rawValue: 'Limited', by: 'admin@example.test', at: '2026-11-30T11:16:06Z' };
  it('says where the decision is made while waiting', () => {
    expect(requestStatusText('waiting', null)).toBe('Waiting for a decision in Google');
  });
  it('names the decision, the org unit and who made it', () => {
    expect(requestStatusText('decided', current)).toMatch(/^Decided: Limited in Example Org by admin@example.test/);
    expect(requestStatusText('asked_again', { ...current, access: 'blocked', rawValue: 'Blocked' })).toMatch(/^Asked again after the decision \(Blocked in Example Org/);
  });
});

describe('small labels', () => {
  it('explains Google’s refusal reasons and keeps unknown ones', () => {
    expect(rejectionText('SCOPE_BLOCK')).toBe('App not approved (workspace setting)');
    expect(rejectionText('EXPLICIT_ADMIN_BLOCK')).toBe('App blocked by an admin');
    expect(rejectionText('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });
  it('shows unknown access values as written', () => {
    expect(accessText({ access: 'other', rawValue: 'Trusted' })).toBe('Trusted');
  });
  it('summarises Google’s risk for the permissions requested', () => {
    expect(riskSummary({ a: 'LOW', b: 'LOW', c: 'HIGH' })).toBe('2 low, 1 high');
    expect(riskSummary(null)).toBe('');
  });
  it('says so when Google gives no actor', () => {
    expect(who(null)).toBe('Unknown or system');
  });
});

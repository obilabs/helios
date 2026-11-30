import { describe, it, expect } from 'vitest';
import { postureText, requestStatusText, rejectionText, accessText, riskSummary, who, plural } from './appRegisterText';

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
    const closed = postureText('block', [{ ...ou('block', "Don't Allow"), scope: 'workspace' as const }], null, null, true);
    expect(closed.tone).toBe('ok');
    expect(closed.detail).toContain('Example Org');
    expect(closed.detail).toContain('admin@example.test');
  });

  it('is green only when the whole workspace is confirmed closed', () => {
    const top = { ...ou('block', "Don't Allow"), scope: 'workspace' as const };
    expect(postureText('block', [top], null, null, true).tone).toBe('ok');
    const unconfirmed = postureText('block', [ou('block', "Don't Allow", 'Contractors')], null, null, false);
    expect(unconfirmed.tone).toBe('neutral');
    expect(unconfirmed.title).toBe('Only approved apps in Contractors');
  });

  it('treats sign-in only at the top level as closed for anything beyond sign-in', () => {
    const top = { orgUnit: 'Example Org', scope: 'workspace' as const, value: 'sign_in_only' as const, rawValue: 'Allow Sign in with Google only', changedBy: 'admin@example.test', changedAt: '2026-11-30T14:00:00Z' };
    const t = postureText('sign_in_only', [top], null, null, true);
    expect(t).toMatchObject({ tone: 'ok', title: 'Only sign-in apps connect without approval' });
    expect(postureText('sign_in_only', [top], null, null, false).tone).toBe('neutral');
  });

  it('warns when only some org units were changed', () => {
    const t = postureText('partial', [{ ...ou('block', "Don't Allow", 'Contractors'), scope: 'org_unit' as const }], null, null);
    expect(t.tone).toBe('warning');
    expect(t.detail).toContain("Google's default");
  });

  it('marks a unit Google no longer has', () => {
    const t = postureText('mixed', [
      { ...ou('allow', 'Allow'), scope: 'workspace' as const },
      { ...ou('block', "Don't Allow", 'Sales'), scope: 'org_unit' as const },
      { ...ou('block', "Don't Allow", 'Old Unit'), scope: 'unknown' as const },
    ], null, null, true);
    expect(t.detail).toContain('Old Unit (no longer in Google)');
    expect(t.detail).not.toContain('Sales (no longer');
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
  it('counts in words that agree', () => {
    expect(plural(1, 'day', 'days')).toBe('1 day');
    expect(plural(3, 'day', 'days')).toBe('3 days');
  });
  it('says so when Google gives no actor', () => {
    expect(who(null)).toBe('Unknown or system');
  });
});

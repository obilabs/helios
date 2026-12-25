import { describe, it, expect } from 'vitest';
import { postureText, policyCheckText, requestStatusText, rejectionText, accessText, riskSummary, who, plural } from './appRegisterText';

const ou = (value: 'allow' | 'block' | 'other', rawValue: string, orgUnit = 'Example Org') =>
  ({ org_unit: orgUnit, value, raw_value: rawValue, changed_by: 'admin@example.test', changed_at: '2026-11-30T10:28:26Z' });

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

  it('quotes the setting in the words Google used, whatever they are', () => {
    const top = { ...ou('block', 'A new wording'), scope: 'workspace' as const };
    for (const [status, confirmed] of [['allow', false], ['block', false], ['block', true], ['sign_in_only', true], ['sign_in_only', false]] as const) {
      expect(postureText(status, [top], null, null, confirmed).detail).toContain('Set to "A new wording"');
    }
  });

  it('is green only when the whole workspace is confirmed closed', () => {
    const top = { ...ou('block', "Don't Allow"), scope: 'workspace' as const };
    expect(postureText('block', [top], null, null, true).tone).toBe('ok');
    const unconfirmed = postureText('block', [ou('block', "Don't Allow", 'Contractors')], null, null, false);
    expect(unconfirmed.tone).toBe('neutral');
    expect(unconfirmed.title).toBe('Only approved apps in Contractors');
  });

  it('treats sign-in only at the top level as closed for anything beyond sign-in', () => {
    const top = { org_unit: 'Example Org', scope: 'workspace' as const, value: 'sign_in_only' as const, raw_value: 'Allow Sign in with Google only', changed_by: 'admin@example.test', changed_at: '2026-11-30T14:00:00Z' };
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
  const current = { client_id: 'c', app_name: 'App', org_unit: 'Example Org', access: 'limited' as const, raw_value: 'Limited', by: 'admin@example.test', at: '2026-11-30T11:16:06Z' };
  it('says where the decision is made while waiting', () => {
    expect(requestStatusText('waiting', null)).toBe('Waiting for a decision in Google');
  });
  it('names the decision, the org unit and who made it', () => {
    expect(requestStatusText('decided', current)).toMatch(/^Decided: Limited in Example Org by admin@example.test/);
    expect(requestStatusText('asked_again', { ...current, access: 'blocked', raw_value: 'Blocked' })).toMatch(/^Asked again after the decision \(Blocked in Example Org/);
  });
});

describe('small labels', () => {
  it('explains Google’s refusal reasons and keeps unknown ones', () => {
    expect(rejectionText('SCOPE_BLOCK')).toBe('App not approved (workspace setting)');
    expect(rejectionText('EXPLICIT_ADMIN_BLOCK')).toBe('App blocked by an admin');
    expect(rejectionText('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });
  it('shows unknown access values as written', () => {
    expect(accessText({ access: 'other', raw_value: 'Trusted' })).toBe('Trusted');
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

describe("postureText from Google's settings (Policy API)", () => {
  const FROM = { source: 'policy' as const, readAt: '2026-12-01T11:55:00Z' };
  const top = (value: 'allow' | 'block' | 'sign_in_only', rawValue: string, extra: object = {}) =>
    ({ org_unit: 'Example Org', scope: 'workspace' as const, value, raw_value: rawValue, changed_by: null, changed_at: null, ...extra });

  it("says plainly that Google's default lets any app connect, and when it was read", () => {
    const t = postureText('allow', [top('allow', 'Allow', { is_default: true })], null, null, true, FROM);
    expect(t).toMatchObject({ tone: 'warning', title: 'Any third-party app can connect' });
    expect(t.detail).toContain("Google's default");
    expect(t.detail).toContain("Read from Google's settings on");
    expect(t.detail).not.toMatch(/probably|check it in google/i);
  });

  it('never prints an empty "by ... on" when the log has no change for the setting', () => {
    const t = postureText('block', [top('block', "Don't Allow")], null, null, true, FROM);
    expect(t.tone).toBe('ok');
    expect(t.detail).not.toContain('Unknown or system');
    expect(t.detail).not.toMatch(/ on \./);
    expect(t.detail).toContain('Example Org');
  });

  it('names who changed it when the log agrees', () => {
    const t = postureText('block', [top('block', "Don't Allow", { changed_by: 'admin@example.test', changed_at: '2026-11-30T10:26:00Z' })], null, null, true, FROM);
    expect(t.detail).toContain('admin@example.test');
  });

  it('lists the units set differently, marking groups, partial coverage and the default', () => {
    const units = [
      top('allow', 'Allow', { is_default: true }),
      { org_unit: 'Staff', scope: 'org_unit' as const, value: 'block' as const, raw_value: "Don't Allow", changed_by: null, changed_at: null },
      { org_unit: 'Group 01abc', scope: 'group' as const, value: 'block' as const, raw_value: "Don't Allow", changed_by: null, changed_at: null },
    ];
    const partial = postureText('partial', units, null, null, true, FROM);
    expect(partial.tone).toBe('warning');
    expect(partial.detail).toContain(`Staff: "Don't Allow"`);
    expect(partial.detail).toContain('Group 01abc (group)');
    expect(partial.detail).not.toContain('Example Org');
    expect(partial.detail).not.toMatch(/log shows no change/);
    const mixed = postureText('mixed', units, null, null, true, FROM);
    expect(mixed.detail).toContain("Example Org: \"Allow\" (Google's default)");
  });
});

describe('policyCheckText', () => {
  it('says nothing when the read is fine or was never tried', () => {
    expect(policyCheckText('ok', null, 'policy', '2026-12-01T11:55:00Z')).toBeNull();
    expect(policyCheckText('not_read', null, 'log', null)).toBeNull();
    expect(policyCheckText('not_connected', null, 'log', null)).toBeNull();
  });

  it('asks for the scope, and says the register falls back to the log meanwhile', () => {
    const t = policyCheckText('scope_missing', 'unauthorized_client', 'log', null);
    expect(t).toMatchObject({ kind: 'scope' });
    expect(t?.detail).toMatch(/domain-wide delegation/);
    expect(t?.detail).toMatch(/admin log, which shows only changes/);
  });

  it('points at the Cloud Identity API when it is off', () => {
    expect(policyCheckText('api_disabled', null, 'log', null)?.detail).toMatch(/Cloud Identity API/);
  });

  it('says a failed read shows the last good one', () => {
    const t = policyCheckText('error', 'Backend Error', 'policy', '2026-12-01T10:55:00Z');
    expect(t).toMatchObject({ kind: 'error' });
    expect(t?.detail).toContain('Google said: Backend Error');
    expect(t?.detail).toMatch(/shows the last read/);
  });
});

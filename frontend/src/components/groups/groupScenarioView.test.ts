import { describe, expect, it } from 'vitest';
import type { CreateFromScenarioResult, GroupScenario } from '../../hooks/queries/useGroupScenarios';
import { outcomeView, parseList, parseMembers, scenarioOptions, scopeView } from './groupScenarioView';

const SCOPE = 'https://www.googleapis.com/auth/apps.groups.settings';

function scenario(over: Partial<GroupScenario>): GroupScenario {
  return {
    key: 'k', name: 'N', summary: '', user_story: '', what_happens: [], outside_senders_see: '', members_see: '',
    settings: {}, member_delivery: {}, suggested_aliases: [], manual_steps: [], kb_api_notes: [], email_checklist: [],
    accepts_external_mail: false, source: 'builtin', disabled: false, base_key: null, settings_detail: [],
    member_delivery_detail: [], needs_settings_scope: true, ...over,
  };
}

function result(over: Partial<CreateFromScenarioResult>): CreateFromScenarioResult {
  return {
    outcome: 'verified', scenario_key: 'k', group: { id: 'g', email: 'team@example.com' }, steps: [], mismatches: [],
    warnings: [], manual_steps: [], email_checklist: [], ...over,
  };
}

describe('scopeView', () => {
  it('only an authorised scope allows settings; unknown and loading never do', () => {
    expect(scopeView({ google_configured: true, settings_scope: { state: 'authorised', scope: SCOPE } }, false).canApplySettings).toBe(true);
    const missing = scopeView({ google_configured: true, settings_scope: { state: 'not_authorised', scope: SCOPE } }, false);
    expect(missing.canApplySettings).toBe(false);
    expect(missing.message).toMatch(/can't be applied/);
    expect(missing.message).toMatch(/plain group/);
    expect(scopeView({ google_configured: true, settings_scope: { state: 'unknown', scope: SCOPE } }, false).canApplySettings).toBe(false);
    expect(scopeView(undefined, true).canApplySettings).toBe(false);
    expect(scopeView(undefined, false).canApplySettings).toBe(false);
    expect(scopeView({ google_configured: false, settings_scope: null }, false).message).toMatch(/not connected/);
  });
});

describe('scenarioOptions', () => {
  it('hides disabled scenarios and marks settings scenarios unusable without the scope', () => {
    const list = [scenario({ key: 'a' }), scenario({ key: 'b', disabled: true }), scenario({ key: 'c', needs_settings_scope: false })];
    const noScope = scopeView({ google_configured: true, settings_scope: { state: 'not_authorised', scope: SCOPE } }, false);
    expect(scenarioOptions(list, noScope).map((o) => [o.scenario.key, o.usable])).toEqual([['a', false], ['c', true]]);
  });
});

describe('outcomeView', () => {
  it('only verified reads as success', () => {
    expect(outcomeView(result({ outcome: 'verified' })).tone).toBe('success');
    const mismatch = outcomeView(result({ outcome: 'mismatch', mismatches: [{ area: 'settings', field: 'x', expected: 'a', actual: null }] }));
    expect(mismatch.tone).toBe('warning');
    expect(mismatch.message).toMatch(/1 value/);
    expect(outcomeView(result({ outcome: 'partial' })).tone).toBe('error');
  });
});

describe('form parsing', () => {
  it('parses aliases and members, and reports unreadable member lines', () => {
    expect(parseList('a@example.com, b@example.com\nc@example.com')).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
    expect(parseMembers('owner@example.com OWNER\n\nstaff@example.com\nbad line\nx@example.com ADMIN')).toEqual({
      members: [{ email: 'owner@example.com', role: 'OWNER' }, { email: 'staff@example.com', role: 'MEMBER' }],
      problems: ['"bad line": not an email address', '"x@example.com ADMIN": role must be OWNER, MANAGER or MEMBER'],
    });
  });
});

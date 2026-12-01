import { describe, it, expect } from 'vitest';
import {
  defaultSelection, toggleFeature, selectedScopes, delegationLink, selectionSummary, grantStatusText, shortScope,
  type PermissionFeature,
} from './googlePermissions';

const A = 'https://www.googleapis.com/auth/';
const FEATURES: PermissionFeature[] = [
  { id: 'core', name: 'Connect and sync', does: 'Users and groups.', withoutIt: null, required: true,
    scopes: [{ scope: `${A}admin.directory.user`, reason: 'r' }, { scope: `${A}admin.directory.group`, reason: 'r' }] },
  { id: 'vault', name: 'Vault holds', does: 'Holds.', withoutIt: 'No holds.', required: false, scopes: [{ scope: `${A}ediscovery`, reason: 'r' }] },
  { id: 'drive', name: 'Drive sharing', does: 'Sharing.', withoutIt: 'No audit.', required: false,
    scopes: [{ scope: `${A}drive`, reason: 'r' }, { scope: `${A}drive.readonly`, reason: 'r' }] },
];

describe('permission selection', () => {
  it('ticks every feature by default, so one paste turns everything on', () => {
    const sel = defaultSelection(FEATURES);
    expect(selectedScopes(FEATURES, sel)).toEqual([`${A}admin.directory.user`, `${A}admin.directory.group`, `${A}ediscovery`, `${A}drive`, `${A}drive.readonly`]);
    expect(selectionSummary(FEATURES, sel)).toBe('All 3 features: 5 permissions. Every Helios feature will work.');
  });

  it('drops a feature’s permissions when it is unticked, and names what was left out', () => {
    const sel = toggleFeature(FEATURES, defaultSelection(FEATURES), 'vault');
    expect(selectedScopes(FEATURES, sel)).not.toContain(`${A}ediscovery`);
    expect(selectionSummary(FEATURES, sel)).toBe('4 permissions. Left out: Vault holds.');
    expect(selectedScopes(FEATURES, toggleFeature(FEATURES, sel, 'vault'))).toContain(`${A}ediscovery`);
  });

  it('never drops the required feature, even from an empty selection', () => {
    const sel = toggleFeature(FEATURES, defaultSelection(FEATURES), 'core');
    expect(sel.has('core')).toBe(true);
    expect(selectedScopes(FEATURES, new Set())).toEqual([`${A}admin.directory.user`, `${A}admin.directory.group`]);
  });

  it('fills Google’s delegation page with exactly the ticked permissions', () => {
    const link = delegationLink('1234567890', selectedScopes(FEATURES, new Set(['core'])));
    const url = new URL(link);
    expect(url.origin + url.pathname).toBe('https://admin.google.com/ac/owl/domainwidedelegation');
    expect(url.searchParams.get('clientIdToAdd')).toBe('1234567890');
    expect(url.searchParams.get('clientScopeToAdd')).toBe(`${A}admin.directory.user,${A}admin.directory.group`);
    expect(url.searchParams.get('overwriteClientId')).toBe('false');
  });
});

describe('grant status wording', () => {
  it('never says "on" before a check', () => {
    expect(grantStatusText({ status: 'not_checked', missing: [] })).toBe('Not checked yet');
    expect(grantStatusText({ status: 'unknown', missing: [] })).toBe('Could not check');
    expect(grantStatusText({ status: 'granted', missing: [] })).toBe('On');
    expect(grantStatusText({ status: 'missing', missing: ['a'] })).toBe('Off: 1 permission not granted');
    expect(grantStatusText({ status: 'missing', missing: ['a', 'b'] })).toBe('Off: 2 permissions not granted');
  });

  it('shows scopes in their short form', () => {
    expect(shortScope(`${A}admin.directory.user`)).toBe('admin.directory.user');
  });
});

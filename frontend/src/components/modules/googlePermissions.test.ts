import { describe, it, expect } from 'vitest';
import {
  defaultSelection, toggleFeature, selectedScopes, delegationLink, selectionSummary, grantStatusText, shortScope,
  selectedApis, enableApisLink, permissionSummary,
  type PermissionFeature, type PermissionStatus,
} from './googlePermissions';

const A = 'https://www.googleapis.com/auth/';
const ADMIN = { id: 'admin.googleapis.com', name: 'Admin SDK API' };
const VAULT = { id: 'vault.googleapis.com', name: 'Google Vault API' };
const DRIVE = { id: 'drive.googleapis.com', name: 'Google Drive API' };
const FEATURES: PermissionFeature[] = [
  { id: 'core', name: 'Connect and sync', does: 'Users and groups.', without_it: null, required: true, api: ADMIN,
    scopes: [{ scope: `${A}admin.directory.user`, reason: 'r' }, { scope: `${A}admin.directory.group`, reason: 'r' }] },
  { id: 'vault', name: 'Vault holds', does: 'Holds.', without_it: 'No holds.', required: false, api: VAULT, scopes: [{ scope: `${A}ediscovery`, reason: 'r' }] },
  { id: 'drive', name: 'Drive sharing', does: 'Sharing.', without_it: 'No audit.', required: false, api: DRIVE,
    scopes: [{ scope: `${A}drive`, reason: 'r' }, { scope: `${A}drive.readonly`, reason: 'r' }] },
];

describe('permission selection', () => {
  it('leaves an opt-in feature unticked and says it is optional', () => {
    const MAIL = { id: 'gmail.googleapis.com', name: 'Gmail API' };
    const withMail: PermissionFeature[] = [...FEATURES, { id: 'mail_search', name: 'Mail Search', does: 'Finds mail.', without_it: 'No search.', required: false, opt_in: true, api: MAIL, scopes: [{ scope: `${A}gmail.modify`, reason: 'r' }] }];
    const sel = defaultSelection(withMail);
    expect(sel.has('mail_search')).toBe(false);
    expect(selectedScopes(withMail, sel)).not.toContain(`${A}gmail.modify`);
    expect(selectionSummary(withMail, sel)).toBe('All 3 standard features: 5 permissions. Optional and off: Mail Search.');
    expect(selectedScopes(withMail, toggleFeature(withMail, sel, 'mail_search'))).toContain(`${A}gmail.modify`);
    expect(grantStatusText({ status: 'not_chosen', missing: [`${A}gmail.modify`] })).toBe('Off: optional, not chosen');
  });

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

describe('Google APIs', () => {
  it('lists the APIs of the ticked features once each, the required one always in', () => {
    expect(selectedApis(FEATURES, defaultSelection(FEATURES))).toEqual([ADMIN, VAULT, DRIVE]);
    expect(selectedApis(FEATURES, new Set())).toEqual([ADMIN]);
    expect(selectedApis([...FEATURES, { ...FEATURES[1], id: 'vault2' }], new Set(['vault', 'vault2']))).toEqual([ADMIN, VAULT]);
  });

  it('builds one link that turns on every listed API, on the key project when known', () => {
    expect(enableApisLink(['admin.googleapis.com', 'vault.googleapis.com'], 'my-project'))
      .toBe('https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com,vault.googleapis.com&project=my-project');
    expect(enableApisLink(['admin.googleapis.com'])).toBe('https://console.cloud.google.com/flows/enableapi?apiid=admin.googleapis.com');
  });

  it('says which API is off, and why features are off', () => {
    expect(grantStatusText({ status: 'api_off', missing: [], api: { name: 'Groups Settings API' } })).toBe('Off: Groups Settings API is turned off');
    const base: PermissionStatus = { features: [], checked_at: '2026-12-01T00:00:00Z', missing: [], apis_off: [], project_id: null, enable_apis_link: null };
    const f = (status: 'granted' | 'missing' | 'api_off') => ({ id: status, name: status, does: '', without_it: null, required: false, status, scopes: [], missing: [], api: { ...ADMIN, enabled: true, checked: true } });
    expect(permissionSummary({ ...base, checked_at: null })).toMatch(/^Not checked yet/);
    expect(permissionSummary({ ...base, features: [f('granted')] })).toBe('Every feature Helios has is on.');
    expect(permissionSummary({ ...base, features: [f('api_off')], apis_off: [{ id: 'g', name: 'Groups Settings API' }] }))
      .toBe('1 feature is off: the Groups Settings API is turned off.');
    expect(permissionSummary({ ...base, features: [f('missing'), f('api_off')], missing: ['a', 'b'], apis_off: [ADMIN, VAULT] }))
      .toBe('2 features are off: 2 permissions are not granted and 2 Google APIs are turned off.');
  });
});

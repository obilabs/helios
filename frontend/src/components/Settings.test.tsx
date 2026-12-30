/**
 * Settings > Advanced: the sync settings. While the server says they need saving
 * again (`needs_saving`), the page says so, starts with nothing chosen and saves
 * only a complete set; otherwise it shows and saves the stored ones.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { fakeApi, ok, renderPage, type FakeReply } from '../test/renderPage';

vi.mock('../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ isEnabled: () => true }) }));
vi.mock('./settings/TrackingSettings', () => ({ TrackingSettings: () => null }));
vi.mock('./settings/FeatureFlagsSettings', () => ({ FeatureFlagsSettings: () => null }));
vi.mock('./settings/RelayAccessSettings', () => ({ RelayAccessSettings: () => null }));
vi.mock('./settings/EntityLabelSettings', () => ({ EntityLabelSettings: () => null }));
vi.mock('./integrations/ApiKeyList', () => ({ ApiKeyList: () => null }));
vi.mock('./LicenseLimitsSection', () => ({ LicenseLimitsSection: () => null }));
vi.mock('./modules/GooglePermissionsPanel', () => ({ GooglePermissionsPanel: () => null }));

const { Settings } = await import('./Settings');

const PATH = '/api/v1/organization/sync-settings';
const OWNERS = { job_title: 'google', department: 'helios', manager: 'google', mobile_phone: 'google', work_phone: 'google', location: 'google' }; // vocabulary-allow: the ownership field's own name
const CHOSEN = { interval_seconds: 3600, auto_sync_enabled: false, deletion_default: 'suspend', field_ownership: OWNERS };
const NEEDS_SAVING = { interval_seconds: null, auto_sync_enabled: null, deletion_default: null, field_ownership: null, needs_saving: true };

beforeEach(() => localStorage.clear());

async function open(settings: object, save: FakeReply = ok({ ...CHOSEN, needs_saving: false })) {
  localStorage.setItem('helios_settings_tab', 'advanced');
  const api = fakeApi({
    [`GET ${PATH}`]: ok(settings),
    [`PUT ${PATH}`]: save,
    'GET /api/v1/google-workspace/module-status/org-1': ok({ isEnabled: false, userCount: 0, lastSync: null, configuration: null }),
    'GET /api/v1/microsoft/status': ok({ isConfigured: false, isActive: false, syncStatus: 'not_configured', lastSyncAt: null, stats: { users: 0, groups: 0, licenses: 0 } }),
  });
  const { user } = renderPage(<Settings organizationName="Acme" domain="example.com" organizationId="org-1" />, { permissions: ['admin:full'] });
  await screen.findByText('Data Synchronization');
  await waitFor(() => expect(api.called(`GET ${PATH}`)).toBe(true));
  return { api, user, saves: () => api.calls.filter((c) => c.method === 'PUT').map((c) => c.body) };
}

const choice = (name: string) => screen.getByRole('combobox', { name });
const saveButton = () => screen.getByRole('button', { name: 'Save Settings' });

describe('the sync settings', () => {
  it('need saving again: a notice, nothing chosen, and a save only of a complete set', async () => {
    const { user, saves } = await open(NEEDS_SAVING);
    expect(await screen.findByRole('alert')).toHaveTextContent('The sync settings have to be saved again.');

    const NAMES = ['Automatic sync interval', 'Automatic synchronization', 'Default action when a user is deleted',
      ...['Job title', 'Department', 'Manager', 'Mobile phone', 'Work phone', 'Location'].map((f) => `Owner of ${f}`)];
    const PICKS = ['3600', 'off', 'suspend', 'google', 'helios', 'google', 'google', 'google', 'google'];
    for (const name of NAMES) expect([name, (choice(name) as HTMLSelectElement).value]).toEqual([name, '']);
    for (const [i, name] of NAMES.entries()) {
      expect([name, (saveButton() as HTMLButtonElement).disabled]).toEqual([name, true]);
      await user.selectOptions(choice(name), PICKS[i]);
    }
    await user.click(saveButton());
    await waitFor(() => expect(saves()).toEqual([CHOSEN]));
    await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Automatic synchronization' })).not.toBeInTheDocument());
    expect(screen.getByRole('checkbox', { name: 'Enable automatic synchronization' })).not.toBeChecked();
    expect(screen.queryByText(/have to be saved again/)).not.toBeInTheDocument();
  });

  it('a refused save says why and the notice stays', async () => {
    const { user } = await open(NEEDS_SAVING, { status: 400, body: { error: { code: 'invalid_request', message: 'Missing: deletion_default' } } });
    await screen.findByText(/have to be saved again/);
    for (const list of screen.getAllByRole('combobox')) await user.selectOptions(list, (list as HTMLSelectElement).options[1].value);
    await user.click(saveButton());
    expect(await screen.findByText(/Missing: deletion_default/)).toBeInTheDocument();
    expect(screen.getByText(/have to be saved again/)).toBeInTheDocument();
  });

  it('that can be read are shown as stored, with no notice, and one change is enough', async () => {
    const { user, saves } = await open({ ...CHOSEN, needs_saving: false });
    await waitFor(() => expect(choice('Automatic sync interval')).toHaveValue('3600'));
    expect(choice('Default action when a user is deleted')).toHaveValue('suspend');
    expect(choice('Owner of Department')).toHaveValue('helios');
    expect(screen.queryByText(/have to be saved again/)).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Choose...' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: 'Enable automatic synchronization' }));
    await user.click(saveButton());
    await waitFor(() => expect(saves()).toEqual([{ ...CHOSEN, auto_sync_enabled: true }]));
  });
});

describe('a Google sync', () => {
  const sync = async (notLinked: string[]) => {
    localStorage.setItem('helios_settings_tab', 'modules');
    fakeApi({
      [`GET ${PATH}`]: ok(CHOSEN),
      'GET /api/v1/google-workspace/module-status/org-1': ok({ is_enabled: true, platform_account_count: 2, last_sync: null, configuration: null }),
      'GET /api/v1/microsoft/status': ok({ is_configured: false }),
      'POST /api/v1/google-workspace/sync-now': ok({ message: 'Done', stats: { total_users: 2 }, not_linked: notLinked }),
    });
    const { user } = renderPage(<Settings organizationName="Acme" domain="example.com" organizationId="org-1" />, { permissions: ['admin:full'] });
    await user.click(await screen.findByRole('button', { name: 'Sync Now' }));
    expect(await screen.findByText('Total users: 2')).toBeInTheDocument();
  };
  const LINE = /^Not linked, because their addresses belong to more than one person or their person has another account now: /;

  it('names the accounts it left alone', async () => {
    await sync(['a@example.com', 'b@example.com']);
    expect(screen.getByText(LINE)).toHaveTextContent('a@example.com, b@example.com. Link each one from the person\'s Connections tab.');
  });

  it('says nothing of it when there are none', async () => {
    await sync([]);
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

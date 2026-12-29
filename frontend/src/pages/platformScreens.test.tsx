/**
 * The screens that show and change Google Workspace and Microsoft 365: the
 * migration plan, organizational units, groups, the Settings cards, the two
 * setup wizards, the permissions panel and creating a person's Google account.
 * Each reads a reply written out as the server sends it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import Migration from './Migration';
import { OrgUnits } from './OrgUnits';
import { Groups } from './Groups';
import { useGroups } from '../hooks/queries/useGroups';
import { Settings } from '../components/Settings';
import { UserSlideOut } from '../components/UserSlideOut';
import { GroupSlideOut } from '../components/GroupSlideOut';
import GoogleWorkspaceWizard from '../components/modules/GoogleWorkspaceWizard';
import Microsoft365Wizard from '../components/modules/Microsoft365Wizard';
import { fakeApi, ok, page, refuse, renderPage, type FakeRoute } from '../test/renderPage';

vi.mock('../contexts/FeatureFlagsContext', () => ({ useFeatureFlags: () => ({ isEnabled: () => true, flags: {}, isLoading: false }) }));

const GW = '/api/v1/google-workspace';
const MS = '/api/v1/microsoft';
const ORG = '/api/v1/organization';
const AT = '2026-12-01T12:00:00Z';
const ADMIN = { permissions: ['admin:full'] };
beforeEach(() => localStorage.clear());

describe('Migration', () => {
  const target = (source: string, over: object = {}) => ({
    source_microsoft_365_id: source, source_upn: null, source_email: `${source}@corp.test`, source_name: `Name ${source}`, target_google_email: `${source}@corp.test`, target_exists: true,
    transfer: { mail: true, drive: false, calendar: false, contacts: false }, destination_type: 'mailbox', source_mailbox_purpose: null, status: 'ready', ...over,
  });
  const PLAN = { organization_id: 'org-1', generated_at: AT, targets: [
    target('ann'), target('team', { target_exists: false, destination_type: 'group' }), target('gone', { target_google_email: null, target_exists: false, status: 'unmapped' }),
  ] };
  const VALIDATION = { ok: false, unmapped: ['gone@corp.test'], missing_destination: ['team', 'b', 'c'], ready_count: 5 };
  const STATUS = {
    window_days: 60, summary: { total: 40, failures: 2, by_name: { CREATE_FILE: 40 }, window_start: AT, window_end: AT, pages_fetched: 30, truncated: true },
    by_user: [{ user: 'ann@corp.test', execution_id: 'e1', total: 38, failures: 0, by_name: { CREATE_GMAIL_MESSAGE: 38 }, first_activity: AT, last_activity: AT }], failures: [], events: [],
  };
  const open = (plan: object, more: Record<string, FakeRoute> = {}) => {
    const api = fakeApi({ [`GET ${MS}/migration/plan`]: ok({ plan: PLAN, validation: VALIDATION, saved_plan_outdated: false, ...plan }), [`GET ${MS}/migration/status`]: ok(STATUS), ...more });
    return { api, ...renderPage(<Migration />, ADMIN) };
  };
  const card = (label: string) => screen.getByText(label).previousElementSibling?.textContent;

  it('shows the plan, what is ready and the progress Google reports', async () => {
    open({});
    const row = async (email: string) => within((await screen.findAllByText(email))[0].closest('tr')!);
    expect((await row('ann@corp.test')).getByText('ready')).toBeInTheDocument();
    expect((await row('ann@corp.test')).getByText('Name ann')).toBeInTheDocument();
    expect((await row('team@corp.test')).getByText('needs provisioning')).toBeInTheDocument();
    expect((await row('team@corp.test')).getByText('Shared inbox, new mail only')).toBeInTheDocument();
    expect((await row('gone@corp.test')).getByText('unmapped')).toBeInTheDocument();
    expect([card('Sources'), card('Ready'), card('Need provisioning'), card('Unmapped')]).toEqual(['3', '5', '3', '1']);
    expect(await screen.findByText('Mail 38')).toBeInTheDocument();
    expect(screen.getByText('CREATE_FILE')).toBeInTheDocument();
    expect(screen.getByText(/\(30 pages\)/)).toHaveTextContent('raise max_pages for an exact total');
    expect(screen.getByText(new Date(AT).toLocaleString())).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a dry run says how many accounts it would create', async () => {
    const { user } = open({}, { [`POST ${MS}/migration/provision`]: ok({ execute: false, created: 0, would_create: 4, results: [] }) });
    await user.click(await screen.findByRole('button', { name: /Preview provisioning/ }));
    expect(await screen.findByText('Would create 4')).toBeInTheDocument();
  });

  // What the server answers: a dry run lists, a run creates.
  const preview = (results: object[]) => ({ execute: false, created: 0, would_create: results.length, results });
  const PROVISION = `POST ${MS}/migration/provision`;
  const TO_CREATE = preview([
    { source: 'ann@corp.test', target: 'ann@corp.test', action: 'exists' },
    { source: 'ben@corp.test', target: 'ben@new.test', action: 'would-create-mailbox' },
    { source: 'desk@corp.test', target: 'desk@new.test', action: 'would-create-delegated' },
    { source: 'team@corp.test', target: 'team@new.test', action: 'would-create-group' },
    { source: 'gone@corp.test', action: 'skipped-unmapped' },
  ]);
  const provisionCalls = (api: ReturnType<typeof fakeApi>) => api.calls.filter((call) => call.key === PROVISION).map((call) => call.url.split('?')[1] ?? 'dry run');

  it('provisioning first lists every account and group the server would create, and creates nothing on Cancel', async () => {
    const { api, user } = open({}, { [PROVISION]: ok(TO_CREATE) });
    await user.click(await screen.findByRole('button', { name: /Provision destinations/ }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'ben@new.testPersonal account, from ben@corp.test',
      'desk@new.testShared inbox, full history, from desk@corp.test',
      'team@new.testShared inbox, new mail only, from team@corp.test',
    ]);
    expect(dialog.getByText(/This creates 2 real Google accounts\. Each one uses a licence\. This creates 1 Google group\./)).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(provisionCalls(api)).toEqual(['dry run']);
  });

  it('Continue runs the plan the confirmation listed', async () => {
    let runs = 0;
    const { api, user } = open({}, { [PROVISION]: () => ok(++runs === 1 ? TO_CREATE : { execute: true, created: 3, would_create: 0, results: [] }) });
    await user.click(await screen.findByRole('button', { name: /Provision destinations/ }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Created 3')).toBeInTheDocument();
    expect(provisionCalls(api)).toEqual(['dry run', 'execute=true']);
  });

  it('asks nothing when nothing would be created, or when the list cannot be had', async () => {
    let runs = 0;
    const { api, user } = open({}, { [PROVISION]: () => (++runs === 1 ? refuse(500, 'internal_error', 'Failed to provision migration destinations') : ok(preview([]))) });
    const button = await screen.findByRole('button', { name: /Provision destinations/ });
    await user.click(button);
    expect(await screen.findByText('Failed to provision migration destinations')).toBeInTheDocument();
    await user.click(button);
    expect(await screen.findByText('Would create 0')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(provisionCalls(api)).toEqual(['dry run', 'dry run']);
  });

  it('says how many days were searched when there is nothing', async () => {
    open({}, { [`GET ${MS}/migration/status`]: ok({ window_days: 12, by_user: [] }) });
    expect(await screen.findByText(/No migration activity in the last 12 days/)).toBeInTheDocument();
  });

  it('a plan an earlier version saved stops provisioning and the CSV until the plan is saved again', async () => {
    let failed = false;
    const { api, user } = open({ saved_plan_outdated: true }, {
      [`PUT ${MS}/migration/plan`]: () => { if (!failed) { failed = true; return refuse(500, 'internal_error', 'Failed to save migration plan'); } return ok({ plan: PLAN, validation: { ...VALIDATION, ready_count: 6 } }); },
    });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/from an earlier version of Helios/);
    expect(alert).toHaveTextContent('The choices made in it are gone: anyone who was left out, or sent to another destination, is back at the default');
    expect(alert).toHaveTextContent('can only be made again through the API (PUT /api/v1/microsoft/migration/plan)');
    const buttons = () => [/Preview provisioning/, /Provision destinations/, /Download import CSV/].map((name) => screen.getByRole('button', { name }));
    for (const button of buttons()) expect(button).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save this plan' }));
    expect(await screen.findByText('Failed to save migration plan')).toBeInTheDocument();
    for (const button of buttons()) expect(button).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save this plan' }));
    await waitFor(() => expect(screen.queryByText(/from an earlier version of Helios/)).not.toBeInTheDocument());
    for (const button of buttons()) expect(button).toBeEnabled();
    expect(card('Ready')).toBe('6');
    expect(api.calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([{ plan: PLAN }, { plan: PLAN }]);
  });
});

describe('Organizational units and groups', () => {
  it('each unit shows the Google accounts in it, under its parent', async () => {
    fakeApi({ [`GET ${GW}/org-units/org-1`]: page([
      { id: 'a', name: 'Sales', path: '/Sales', parent_path: '/', description: '', block_inheritance: false, platform_account_count: 7 },
      { id: 'b', name: 'East', path: '/Sales/East', parent_path: '/Sales', description: '', block_inheritance: false, platform_account_count: 2 },
    ]) });
    renderPage(<OrgUnits organizationId="org-1" />, ADMIN);
    const row = (name: string) => within(screen.getByText(name).closest('.org-unit-row') as HTMLElement);
    await screen.findByText('Sales');
    expect(row('Sales').getByText('7 users')).toBeInTheDocument();
    expect(row('East').getByText('2 users')).toBeInTheDocument();
    expect(screen.getByText('East').closest('.org-unit-item')!.parentElement!.closest('.org-unit-item')).toContainElement(screen.getByText('Sales'));
  });

  it.each([
    ['google_workspace', `POST ${GW}/groups`, { organization_id: 'org-1', email: 'new@corp.test', name: 'New', description: '' }],
    ['microsoft_365', `POST ${MS}/groups`, { display_name: 'New', description: '', security_enabled: true, mail_enabled: false }],
  ])('creates a group in %s', async (platform, key, body) => {
    const api = fakeApi({
      [`GET ${ORG}/groups`]: page([]), [`GET ${ORG}/groups/details`]: ok([]), [`GET ${MS}/groups`]: page([]), [`GET ${MS}/status`]: ok({ is_configured: true }),
      'GET /api/v1/group-scenarios': page([]), 'GET /api/v1/group-scenarios/status': ok({}), [key]: ok({ ms_id: 'm', group: {} }, 201),
    });
    const { user } = renderPage(<Groups organizationId="org-1" />, ADMIN);
    await user.click(await screen.findByRole('button', { name: /Create Group/ }));
    await user.selectOptions(await screen.findByTestId('create-group-platform'), platform);
    if (platform === 'google_workspace') await user.type(screen.getByPlaceholderText('group@example.com'), 'new@corp.test');
    await user.type(screen.getByPlaceholderText('My Team'), 'New');
    const buttons = screen.getAllByRole('button', { name: /^Create Group$/ });
    await user.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(api.calls.find((call) => call.key === key)?.body).toEqual(body));
  });

  it("a Google group with no kind of its own shows the one the sync stored with it", async () => {
    const row = (id: string, metadata: object) => ({ id, name: id, description: null, email: null, external_source: 'google_workspace', group_type: '', metadata, member_count: 0 });
    const groups = [row('a', { is_admin_created: true }), row('b', { is_admin_created: false })];
    fakeApi({ [`GET ${ORG}/groups`]: page(groups), [`GET ${ORG}/groups/details`]: ok(groups), [`GET ${MS}/groups`]: page([]) });
    const Kinds = () => <p>{useGroups().data?.map((group) => `${group.name} ${group.type}`).join(', ')}</p>;
    renderPage(<Kinds />, ADMIN);
    expect(await screen.findByText('a Admin, b User')).toBeInTheDocument();
  });

  it('renaming a Microsoft 365 group sends display_name', async () => {
    const api = fakeApi({
      [`GET ${ORG}/departments`]: page([]), [`GET ${ORG}/departments/details`]: ok([]),
      [`GET ${MS}/status`]: ok({ is_configured: true }), [`PATCH ${MS}/groups/g1`]: ok({ id: 'g1' }),
      [`GET ${MS}/groups/g1`]: ok({ id: 'g1', ms_id: 'm', display_name: 'Team', description: 'Old', mail: null, group_types: [], member_count: 0, last_sync_at: AT, members: [] }),
    });
    const { user } = renderPage(<GroupSlideOut groupId="g1" platform="microsoft_365" organizationId="org-1" onClose={() => undefined} />, ADMIN);
    await user.click(await screen.findByRole('button', { name: /Edit/ }));
    const name = screen.getByDisplayValue('Team');
    await user.clear(name);
    await user.type(name, 'Crew');
    await user.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(api.calls.find((call) => call.method === 'PATCH')?.body).toEqual({ display_name: 'Crew', description: 'Old' }));
  });
});

const PERMISSIONS = {
  features: [{ id: 'vault', name: 'Vault holds', does: 'Holds.', without_it: 'No holds can be placed.', required: false, status: 'missing', scopes: [], missing: ['scope-a'], api: { id: 'v', name: 'Vault API' } }],
  missing: ['scope-a'], checked_at: AT, apis_off: [{ id: 'v', name: 'Vault API' }], project_id: 'proj-1', enable_apis_link: 'https://console.cloud.google.com/flows/enableapi?apiid=v',
};
const CONNECTED = {
  is_enabled: true, is_configured: true, has_credentials: true, platform_account_count: 7, last_sync: AT, sync_status: 'completed', updated_at: AT,
  configuration: { domain: 'corp.test', admin_email: 'admin@corp.test', project_id: 'proj-1', client_email: 'helios@example.test' },
};
const OFF = { ...CONNECTED, is_enabled: false, configuration: null, platform_account_count: 0, last_sync: null };

describe('Settings', () => {
  const open = (google: object, microsoft: object, more: Record<string, FakeRoute> = {}) => {
    const api = fakeApi({
      [`GET ${ORG}/sync-settings`]: refuse(403, 'forbidden', 'No.'), [`GET ${GW}/module-status/org-1`]: ok(google), [`GET ${MS}/status`]: ok(microsoft),
      [`GET ${GW}/permissions`]: ok(PERMISSIONS), ...more,
    });
    return { api, ...renderPage(<Settings organizationName="Corp" domain="corp.test" organizationId="org-1" />, ADMIN) };
  };
  const cardOf = async (name: string) => within((await screen.findByRole('heading', { name, level: 3 })).closest('.module-card') as HTMLElement);
  const M_ON = { is_configured: true, is_active: true, sync_status: 'completed', last_sync_at: AT, sync_error: null, stats: { users: 3, groups: 2, licenses: 1 } };

  it('a connected Google Workspace and Microsoft 365 show what was synced and when', async () => {
    open(CONNECTED, M_ON);
    const google = await cardOf('Google Workspace');
    expect(await google.findByText('7 users synced')).toBeInTheDocument();
    expect(google.getByText('proj-1')).toBeInTheDocument();
    expect(google.getByText('helios@example.test')).toBeInTheDocument();
    expect(google.getByText('Enabled')).toBeInTheDocument();
    expect(google.getByTitle('Connected')).toBeInTheDocument();
    expect(google.getByText('Last synced:').parentElement).toHaveTextContent(new Date(AT).toLocaleString());
    const microsoft = await cardOf('Microsoft 365');
    expect(microsoft.getByText('3 users synced')).toBeInTheDocument();
    expect(microsoft.getByText('Sync Status: completed')).toBeInTheDocument();
    expect(microsoft.getByTitle('Connected')).toBeInTheDocument();
    expect(microsoft.getByText('Last synced:').parentElement).toHaveTextContent(new Date(AT).toLocaleString());
  });

  it('the permissions panel says what is off, what is lost, and where to turn the API on', async () => {
    open(CONNECTED, { ...M_ON, is_active: false });
    const panel = within(await screen.findByRole('region', { name: 'Google permissions' }));
    expect(await panel.findByText('Without it: No holds can be placed.')).toBeInTheDocument();
    expect(panel.getByRole('status')).toHaveTextContent(`Checked ${new Date(AT).toLocaleString()}.`);
    expect(panel.getByRole('link', { name: /Turn on Vault API in Google Cloud/ })).toHaveAttribute('href', PERMISSIONS.enable_apis_link);
    expect((await cardOf('Microsoft 365')).getByTitle('Inactive')).toBeInTheDocument();
  });

  it('Test names the organization, and shows the project and the domain', async () => {
    const { api, user } = open(CONNECTED, M_ON, { [`POST ${GW}/test-connection`]: ok({ message: 'ok', details: { project_id: 'proj-9', client_email: 'x', domain: 'other.test' } }) });
    await user.click(await screen.findByRole('button', { name: 'Test' }));
    const result = await screen.findByTestId('google-action-result');
    expect(result).toHaveTextContent('Project: proj-9');
    expect(result).toHaveTextContent('Domain: other.test');
    expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({ organization_id: 'org-1', domain: 'corp.test' });
  });

  it('with stored credentials, Enable turns the module on without the wizard; without them it opens the wizard', async () => {
    const { api, user, unmount } = open(OFF, { ...M_ON, is_configured: false }, { [`POST ${GW}/enable`]: ok({ enabled: true, sync_triggered: true }) });
    const google = await cardOf('Google Workspace');
    await google.findByRole('button', { name: /Reconfigure/ });
    await user.click(google.getByRole('button', { name: 'Enable' }));
    await waitFor(() => expect(api.calls.find((call) => call.key === `POST ${GW}/enable`)?.body).toEqual({ organization_id: 'org-1' }));
    expect((await cardOf('Microsoft 365')).getByRole('button', { name: 'Enable' })).toBeInTheDocument();
    unmount();
    open({ ...OFF, has_credentials: false }, M_ON);
    const bare = await cardOf('Google Workspace');
    await bare.findByRole('button', { name: 'Enable' });
    expect(bare.queryByRole('button', { name: /Reconfigure/ })).not.toBeInTheDocument();
  });
});

describe('Setup wizards', () => {
  const next = () => screen.getByRole('button', { name: 'Next' });

  it('Google Workspace: tests and saves what was entered, and asks before replacing a stored connection', async () => {
    localStorage.setItem('helios_organization', JSON.stringify({ organizationId: 'org-1', organizationName: 'Corp' }));
    const api = fakeApi({
      [`GET ${GW}/delegation-info`]: ok({ features: [] }), [`GET ${GW}/module-status/org-1`]: ok({ ...OFF, configuration: { domain: 'corp.test' } }),
      [`POST ${GW}/test-credentials`]: ok({ message: 'ok' }), [`POST ${GW}/setup`]: ok({ message: 'ok' }),
    });
    const { user } = renderPage(<GoogleWorkspaceWizard onClose={() => undefined} onSuccess={() => undefined} />, ADMIN);
    const key = Object.fromEntries(['type', 'project_id', 'private_key_id', 'private_key', 'client_email', 'client_id', 'auth_uri', 'token_uri'].map((name) => [name, `made-${name}`]));
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File([JSON.stringify(key)], 'key.json', { type: 'application/json' })] } });
    await waitFor(() => expect(next()).toBeEnabled());
    await user.click(next());
    expect(await screen.findByDisplayValue('corp.test')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('admin@example.com'), 'admin@corp.test');
    await user.click(next());
    await user.click(screen.getByRole('button', { name: 'Test Connection' }));
    await waitFor(() => expect(next()).toBeEnabled());
    await user.click(next());
    await user.click(screen.getByRole('button', { name: 'Complete Setup' }));
    await user.click(await screen.findByRole('button', { name: 'Yes, Overwrite' }));
    expect(await screen.findByText('Module enabled')).toBeInTheDocument();
    const body = (path: string) => api.calls.find((call) => call.key === `POST ${GW}/${path}`)?.body;
    expect(body('test-credentials')).toEqual({ service_account: key, admin_email: 'admin@corp.test', domain: 'corp.test' });
    expect(body('setup')).toEqual({ organization_id: 'org-1', organization_name: 'Corp', domain: 'corp.test', admin_email: 'admin@corp.test', credentials: key });
  });

  it('Microsoft 365: the same, and names the organization Microsoft answered with', async () => {
    const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
    const api = fakeApi({
      [`GET ${MS}/status`]: ok({ is_configured: true }), [`POST ${MS}/test`]: ok({ message: 'ok', details: { display_name: 'Contoso Ltd' } }), [`POST ${MS}/connect`]: ok({ message: 'ok' }),
    });
    const onSuccess = vi.fn();
    const { user } = renderPage(<Microsoft365Wizard onClose={() => undefined} onSuccess={onSuccess} />, ADMIN);
    await user.click(next());
    const [tenant, client] = screen.getAllByPlaceholderText(/^xxxxxxxx-/);
    fireEvent.change(tenant, { target: { value: id(1) } });
    fireEvent.change(client, { target: { value: id(2) } });
    fireEvent.change(screen.getByPlaceholderText('Enter your client secret'), { target: { value: 'made-value' } });
    await user.click(next());
    await user.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(await screen.findByText('Organization: Contoso Ltd')).toBeInTheDocument();
    await user.click(next());
    expect(screen.getByText('Contoso Ltd')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Complete Setup' }));
    await user.click(await screen.findByRole('button', { name: 'Yes, Overwrite' }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    const credentials = { microsoft_tenant_id: id(1), client_id: id(2), client_secret: 'made-value' };
    expect(api.calls.filter((call) => call.method === 'POST').map((call) => call.body)).toEqual([credentials, credentials]);
  });
});

describe("a person's Google account", () => {
  it('Create in Google Workspace sends the person and their fields', async () => {
    const api = fakeApi({
      [`GET ${ORG}/sync-settings`]: ok({}), [`GET ${MS}/status`]: ok({ is_configured: false }), [`GET ${ORG}/users/p1/groups`]: page([]), [`POST ${GW}/users`]: ok({ google_workspace_id: 'g' }, 201),
    });
    const person = {
      id: 'p1', email: 'pat@corp.test', firstName: 'Pat', lastName: 'Lee', role: 'user', isActive: true, platforms: ['local'],
      job_title_name: 'Analyst', department: 'Sales', organizationalUnit: '/Sales',
    };
    const { user } = renderPage(<UserSlideOut user={person as any} organizationId="org-1" onClose={() => undefined} />, ADMIN);
    await user.click(screen.getByRole('button', { name: 'Connections' }));
    await user.click(await screen.findByRole('button', { name: /Create in Google Workspace/ }));
    await user.click(await screen.findByRole('button', { name: 'Create' }));
    await waitFor(() => expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({
      person_id: 'p1', email: 'pat@corp.test', first_name: 'Pat', last_name: 'Lee', job_title_name: 'Analyst', department: 'Sales', org_unit_path: '/Sales',
    }));
  });
});

/**
 * The console commands that read or change Google Workspace through Helios's
 * own routes: what each prints from the reply, which rows a filter picks, and
 * what each sends. (Commands that go to Google's own API through the proxy
 * are in lib/googleApiRequests.test.ts.)
 */
import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { DeveloperConsole } from './DeveloperConsole';
import { fakeApi, ok, page, renderPage, type FakeRoute } from '../test/renderPage';

const GW = '/api/v1/google-workspace';
const USER = { id: 'i', google_id: 'g', department: null, job_title_name: null, is_admin: false, last_login_time: null, creation_time: null, last_sync_at: null };
const PAT = { ...USER, email: 'pat@corp.test', full_name: 'Pat Lee', given_name: 'Pat', family_name: 'Lee', org_unit_path: '/Sales', is_suspended: true };
const SAM = { ...USER, email: 'sam@corp.test', full_name: 'Sam Roe', given_name: 'Sam', family_name: 'Roe', org_unit_path: '/Ops', is_suspended: false };
const TEAM = { id: 'g1', name: 'Team', email: 'team@corp.test', description: 'All of us', member_count: '12', is_admin_created: true };

function open(routes: Record<string, FakeRoute>) {
  const api = fakeApi({
    'POST /api/v1/organization/audit-logs/console': ok({ recorded: true }),
    [`GET ${GW}/cached-users/org-1`]: page([PAT, SAM]), [`GET ${GW}/groups/org-1`]: page([TEAM]), ...routes,
  });
  const view = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });
  const run = async (command: string) => {
    const input = screen.getByPlaceholderText('Type a command...');
    await view.user.clear(input);
    await view.user.type(input, `${command}{Enter}`);
  };
  const sent = (key: string) => api.calls.filter((call) => call.key === key);
  return { api, run, sent };
}
/** The line of a printed table that starts with `start`, its columns apart by one space. */
const line = async (start: string) => {
  const block = await screen.findByText((_text, el) => el?.children.length === 0 && (el?.textContent ?? '').split('\n').some((l) => l.trimStart().startsWith(start)));
  return block.textContent!.split('\n').find((l) => l.trimStart().startsWith(start))!.trim().replace(/\s+/g, ' ');
};

describe('Developer console: Google Workspace lists', () => {
  it('gw users list prints the names, the unit and the state', async () => {
    const { run } = open({});
    await run('gw users list');
    expect(await line('pat@corp.test')).toBe('pat@corp.test Pat Lee /Sales suspended');
    expect(await line('sam@corp.test')).toBe('sam@corp.test Sam Roe /Ops active');
  });

  it.each(['status:suspended', 'ou:/sales', 'firstname:pat', 'lastname:lee', 'email:pat*'])('gw users list --filter=%s picks that person only', async (filter) => {
    const { run } = open({});
    await run(`gw users list --filter=${filter}`);
    expect(await line('pat@corp.test')).toContain('Pat Lee');
    expect(screen.queryByText(/sam@corp\.test/)).not.toBeInTheDocument();
  });

  it('gw groups list and gw orgunits list print their counts', async () => {
    const { run } = open({ [`GET ${GW}/org-units/org-1`]: page([
      { id: 'ou', name: 'Sales', path: '/Sales', parent_path: '/', description: '', block_inheritance: false, platform_account_count: 7 },
    ]) });
    await run('gw groups list');
    expect(await line('team@corp.test')).toBe('team@corp.test Team 12');
    await run('gw orgunits list');
    expect(await line('/Sales')).toBe('/Sales Sales 7');
  });

  it('list buildings and list resources', async () => {
    const { run, sent } = open({
      [`GET ${GW}/resources/buildings/org-1`]: page([{ building_id: 'b1', building_name: 'HQ', floor_names: ['1', '2'], address: { address_lines: ['1 Main St'] } }]),
      [`GET ${GW}/resources/calendars/org-1`]: page([
        { resource_name: 'Big room', resource_type: 'Meeting', capacity: 8, building_id: 'b1', resource_email: 'big@corp.test' }, { generated_resource_name: 'HQ-Van' },
      ]),
    });
    await run('list buildings');
    expect(await line('b1')).toBe('b1 HQ 2 1 Main St');
    await run('list resources --building=b1 --type=room');
    expect(await line('Big room')).toBe('Big room Meeting 8 b1 big@corp.test');
    expect(await line('HQ-Van')).toBe('HQ-Van Room - N/A');
    expect(sent(`GET ${GW}/resources/calendars/org-1`)[0].url).toContain('&building_id=b1&resource_type=room');
  });

  it('gw domains prints the connection', async () => {
    const status = { is_enabled: true, is_configured: true, has_credentials: true, platform_account_count: 7, last_sync: '2026-12-01T12:00:00Z', sync_status: 'completed', updated_at: null,
      configuration: { domain: 'corp.test', admin_email: 'admin@corp.test', project_id: 'proj-1', client_email: 'helios@example.test' } };
    let reply: object = status;
    const { run } = open({ [`GET ${GW}/module-status/org-1`]: () => ok(reply) });
    await run('gw domains list');
    expect(await line('Admin Email:')).toBe('Admin Email: admin@corp.test');
    expect(await line('Primary Domain:')).toBe('Primary Domain: corp.test');
    expect(await line('Project ID:')).toBe('Project ID: proj-1');
    expect(await line('Service Account:')).toBe('Service Account: helios@example.test');
    expect(await line('Last Sync:')).toBe(`Last Sync: ${new Date(status.last_sync).toLocaleString().replace(/\s+/g, ' ')}`);
    expect(await line('Synced Users:')).toBe('Synced Users: 7');
    expect(screen.queryByText(/Tip: Run "gw sync all"/)).not.toBeInTheDocument();
    reply = { ...status, platform_account_count: 0 };
    await run('gw domains list');
    expect(await screen.findByText(/Tip: Run "gw sync all"/)).toBeInTheDocument();
    reply = { ...status, is_enabled: false };
    await run('gw domains list');
    expect(await screen.findByText('Google Workspace module is not enabled')).toBeInTheDocument();
  });

  it('export groups writes each group with its number of members', async () => {
    const files: Blob[] = [];
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { files.push(blob); return 'blob:x'; }, revokeObjectURL: () => undefined }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { run } = open({});
    await run('export groups');
    expect(await screen.findByText('Exported 1 groups to CSV')).toBeInTheDocument();
    const text = await new Promise((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(files[0]); });
    expect(text).toContain('"team@corp.test","Team","All of us","12"');
  });
});

describe('Developer console: Google Workspace changes', () => {
  it('the preview of a bulk delete names each person it would delete, and deletes nobody', async () => {
    const { api, run } = open({});
    await run('gw users delete --filter=ou:/sales --dry-run');
    expect(await screen.findByText(/pat@corp\.test \(Pat Lee\)/)).toBeInTheDocument();
    expect(await screen.findByText(/\[DRY RUN\] No users were deleted/)).toBeInTheDocument();
    expect(screen.queryByText(/sam@corp\.test/)).not.toBeInTheDocument();
    expect(api.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
  });

  it('group commands name the organization organization_id', async () => {
    const MEMBERS = `${GW}/groups/team@corp.test/members`;
    const { run, sent } = open({
      [`POST ${GW}/groups`]: ok({ group: { id: 'g2' } }, 201), [`PATCH ${GW}/groups/team@corp.test`]: ok({ message: 'ok' }),
      [`POST ${MEMBERS}`]: ok({ message: 'ok' }), [`DELETE ${MEMBERS}/sam@corp.test`]: ok({ message: 'ok' }), [`DELETE ${MEMBERS}/pat@corp.test`]: ok({ message: 'ok' }),
      [`GET ${GW}/groups/team%40corp.test/members`]: page([{ email: 'pat@corp.test', role: 'MEMBER' }]),
    });
    await run('gw groups create new@corp.test --name=New');
    expect(await screen.findByText(/Group created: new@corp\.test/)).toBeInTheDocument();
    await run('gw groups update team@corp.test --name=Renamed');
    expect(await screen.findByText(/Group updated: team@corp\.test/)).toBeInTheDocument();
    await run('gw groups add-member team@corp.test sam@corp.test');
    expect(await screen.findByText(/Added sam@corp\.test to team@corp\.test/)).toBeInTheDocument();
    await run('gw groups add-member team@corp.test --filter=status:suspended --confirm');
    expect(await screen.findByText(/Added: pat@corp\.test/)).toBeInTheDocument();
    await run('gw groups remove-member team@corp.test sam@corp.test');
    expect(await screen.findByText(/Removed sam@corp\.test from team@corp\.test/)).toBeInTheDocument();
    await run('gw groups remove-member team@corp.test --filter=email:pat* --confirm');
    expect(await screen.findByText(/Removed: pat@corp\.test/)).toBeInTheDocument();
    expect(sent(`POST ${GW}/groups`)[0].body).toEqual({ organization_id: 'org-1', email: 'new@corp.test', name: 'New', description: '' });
    expect(sent(`PATCH ${GW}/groups/team@corp.test`)[0].body).toEqual({ organization_id: 'org-1', name: 'Renamed' });
    expect(sent(`POST ${MEMBERS}`).map((call) => call.body)).toEqual([
      { organization_id: 'org-1', email: 'sam@corp.test', role: 'MEMBER' }, { organization_id: 'org-1', email: 'pat@corp.test', role: 'MEMBER' },
    ]);
    for (const email of ['sam', 'pat']) expect(sent(`DELETE ${MEMBERS}/${email}@corp.test`)[0].url).toMatch(/\?organization_id=org-1$/);
  }, 60_000);

  it('every sync names the organization organization_id', async () => {
    const paths = ['sync-now', 'sync-groups', 'sync-org-units'];
    const { api, run } = open(Object.fromEntries(paths.map((path) => [`POST ${GW}/${path}`, ok({ message: 'ok' })])));
    await run('gw sync users');
    expect(await screen.findByText(/User sync completed/)).toBeInTheDocument();
    await run('gw sync groups');
    expect(await screen.findByText(/Groups sync completed/)).toBeInTheDocument();
    await run('gw sync orgunits');
    expect(await screen.findByText(/OU sync completed/)).toBeInTheDocument();
    await run('gw sync all');
    expect(await screen.findByText(/Full sync completed/)).toBeInTheDocument();
    const syncs = api.calls.filter((call) => call.key.startsWith(`POST ${GW}/sync-`));
    expect(syncs.map((call) => [call.key.split('/').pop(), call.body])).toEqual([...paths, ...paths].map((path) => [path, { organization_id: 'org-1' }]));
  }, 60_000);
});

/**
 * The console commands that read the security and module routes: `sync gw`
 * (the Google Workspace module sync), `list 2fa`, `get 2fa`, `list tokens`
 * and `revoke token`.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { DeveloperConsole } from './DeveloperConsole';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const SEC = '/api/v1/organization/security';
/** Every command the console runs is recorded in the audit log. */
const AUDIT = { 'POST /api/v1/organization/audit-logs/console': ok({ recorded: true }) };

async function run(user: ReturnType<typeof renderPage>['user'], command: string) {
  const input = screen.getByPlaceholderText('Type a command...');
  await user.clear(input);
  await user.type(input, `${command}{Enter}`);
}

describe('Developer console: security and module commands', () => {
  it('an admin syncs Google Workspace and sees the counts', async () => {
    const api = fakeApi({
      ...AUDIT,
      'POST /api/v1/modules/google-workspace/sync': ok({ success: true, platform_accounts_created: 2, platform_accounts_updated: 5, platform_accounts_removed: 1 }),
    });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, 'sync gw');
    expect(await screen.findByText('Sync completed successfully')).toBeInTheDocument();
    expect(screen.getByText(/2 created, 5 updated, 1 removed/)).toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });

  it('a sync that did not finish is said as a failure, not a success', async () => {
    fakeApi({
      ...AUDIT,
      'POST /api/v1/modules/google-workspace/sync': ok({ success: false, error: 'The sync did not finish. The module sync status records why.' }),
    });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, 'sync gw');
    expect(await screen.findByText(/Sync failed: The sync did not finish/)).toBeInTheDocument();
    expect(screen.queryByText('Sync completed successfully')).not.toBeInTheDocument();
  });

  it('each command is recorded with how long it took and how it ended', async () => {
    const api = fakeApi({ ...AUDIT, [`GET ${SEC}/oauth-apps`]: page([]) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, 'list tokens');
    await waitFor(() => expect(api.calls.filter((call) => call.key in AUDIT)).toHaveLength(1));
    await run(user, 'frobnicate');
    await waitFor(() => expect(api.calls.filter((call) => call.key in AUDIT)).toHaveLength(2));
    expect(api.calls.filter((call) => call.key in AUDIT).map((call) => call.body)).toEqual([
      { command: 'list tokens', duration_ms: expect.any(Number), result_status: 'success' },
      { command: 'frobnicate', duration_ms: expect.any(Number), result_status: 'error', error_message: 'Unknown command: frobnicate' },
    ]);
  });

  it('a refused sync gives the refusal', async () => {
    fakeApi({ ...AUDIT, 'POST /api/v1/modules/google-workspace/sync': refuse(403, 'forbidden', 'You need sync:write.') });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'sync gw');
    expect(await screen.findByText('Sync failed: You need sync:write.')).toBeInTheDocument();
  });

  it("a reader lists 2FA, reads one person's 2FA and lists tokens across every page", async () => {
    const api = fakeApi({
      ...AUDIT,
      [`GET ${SEC}/2fa-status`]: ok({ summary: { total: 5, enrolled: 4, not_enrolled: 1, percentage: 80 },
        people: [{ email: 'pat@example.com', is_enrolled_2sv: true }, { email: 'sam@example.com', is_enrolled_2sv: false }] }),
      [`GET ${SEC}/2fa-status/pat%40example.com`]: ok({ email: 'pat@example.com', two_factor: { is_enrolled: true, is_enforced: false } }),
      [`GET ${SEC}/oauth-apps`]: (call) => (call.url.includes('cursor=n2')
        ? page([{ client_id: 'c2', display_name: 'Second app', risk_level: 'low', person_count: 1, scopes: [] }])
        : page([{ client_id: 'c1', display_name: 'First app', risk_level: 'high', person_count: 3, scopes: [] }], 'n2')),
    });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'list 2fa');
    expect(await screen.findByText(/sam@example.com\s+✗ Not Enrolled/)).toBeInTheDocument();
    expect(screen.getByText(/sam@example.com/).closest('[class*="error"]')).not.toBeNull();
    expect(screen.getByText(/pat@example.com\s+✓ Enrolled/).closest('[class*="success"]')).not.toBeNull();
    expect(screen.getByText(/Total Users:\s+5/)).toBeInTheDocument();
    expect(screen.getByText(/2FA Enrolled:\s+4 \(80%\)/)).toBeInTheDocument();
    expect(screen.getByText(/Not Enrolled:\s+1$/)).toBeInTheDocument();

    await run(user, 'get 2fa pat@example.com');
    expect(await screen.findByText(/Enrolled in 2FA:\s+Yes/)).toBeInTheDocument();
    expect(screen.getByText(/2FA Enforced:\s+No/)).toBeInTheDocument();

    await run(user, 'list tokens');
    expect(await screen.findByText(/Second app/)).toBeInTheDocument();
    expect(screen.getByText(/First app/)).toBeInTheDocument();
    // The count comes from the reply's person_count: most people first.
    expect(screen.getByText(/First app\s+3 users/)).toBeInTheDocument();
    expect(screen.getByText(/Second app\s+1 users/)).toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });

  it('list 2fa shows only the people asked for', async () => {
    fakeApi({ ...AUDIT, [`GET ${SEC}/2fa-status`]: ok({ summary: { total: 2, enrolled: 1, not_enrolled: 1, percentage: 50 },
      people: [{ email: 'pat@example.com', is_enrolled_2sv: true }, { email: 'sam@example.com', is_enrolled_2sv: false }] }) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'list 2fa --enrolled');
    expect(await screen.findByText(/pat@example.com/)).toBeInTheDocument();
    expect(screen.queryByText(/sam@example.com/)).not.toBeInTheDocument();
    await run(user, 'list 2fa --not-enrolled');
    expect(await screen.findByText(/sam@example.com/)).toBeInTheDocument();
    expect(screen.getAllByText(/pat@example.com/)).toHaveLength(1);
  });

  it('list 2fa says when nobody has been read yet', async () => {
    fakeApi({ ...AUDIT, [`GET ${SEC}/2fa-status`]: ok({ summary: { total: 0, enrolled: 0, not_enrolled: 0, percentage: 0 }, people: [] }) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'list 2fa');
    expect(await screen.findByText(/No directory data yet/)).toBeInTheDocument();
  });

  it('get 2fa says when the policy enforces it', async () => {
    fakeApi({ ...AUDIT, [`GET ${SEC}/2fa-status/pat%40example.com`]: ok({ email: 'pat@example.com', two_factor: { is_enrolled: false, is_enforced: true } }) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'get 2fa pat@example.com');
    expect(await screen.findByText(/Enrolled in 2FA:\s+No/)).toBeInTheDocument();
    expect(screen.getByText(/2FA Enforced:\s+Yes/)).toBeInTheDocument();
  });

  it('list tokens: high-risk apps only, most people first, and an app without a name by its client id', async () => {
    fakeApi({
      ...AUDIT,
      [`GET ${SEC}/oauth-apps`]: page([
        { client_id: 'c1', display_name: 'Few people', risk_level: 'high', person_count: 1, scopes: [] },
        { client_id: 'c2', display_name: null, risk_level: 'high', person_count: 8, scopes: [] },
        { client_id: 'c3', display_name: 'Harmless', risk_level: 'low', person_count: 5, scopes: [] },
      ]),
    });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'list tokens --high-risk');
    const lines = (await screen.findAllByText(/\d users$/)).map((line) => line.textContent?.trim().replace(/\s+/g, ' '));
    expect(lines).toEqual([expect.stringContaining('c2 8 users'), expect.stringContaining('Few people 1 users')]);
    const risks = screen.getAllByText(/Risk: HIGH/);
    expect(risks).toHaveLength(2);
    expect(risks[0].closest('[class*="error"]')).not.toBeNull();
    await run(user, 'list tokens');
    expect((await screen.findByText(/Risk: LOW/)).closest('[class*="success"]')).not.toBeNull();
  });

  it("list tokens --user names each of a person's apps", async () => {
    fakeApi({ ...AUDIT, [`GET ${SEC}/users/pat%40example.com/oauth-tokens`]: page([
      { id: 't1', client_id: 'c1', display_name: 'Named app', scopes: ['openid'], native_app: false },
      { id: 't2', client_id: 'c2', display_name: null, scopes: [], native_app: false },
    ]) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'list tokens --user pat@example.com');
    expect(await screen.findByText('Named app')).toBeInTheDocument();
    expect(screen.getByText('c2')).toBeInTheDocument();
  });

  it.each(['show initial-password', 'gw users initial-password', 'helios users initial-password'])('%s says when the password was made', async (command) => {
    fakeApi({ ...AUDIT, 'GET /api/v1/initial-passwords/pat%40example.com': ok({
      email: 'pat@example.com', password: 'Winter-2026', created_at: '2026-12-01T12:00:00Z', previously_revealed: false,
    }) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, `${command} pat@example.com`);
    expect(await screen.findByText('Winter-2026')).toBeInTheDocument();
    expect(screen.getByText(`Created: ${new Date('2026-12-01T12:00:00Z').toLocaleString()}`)).toBeInTheDocument();
  });

  it("a person's 2FA not yet read from Google is said as unknown, not as off", async () => {
    fakeApi({ ...AUDIT, [`GET ${SEC}/2fa-status/pat%40example.com`]: ok({ email: 'pat@example.com', two_factor: { is_enrolled: null, is_enforced: null } }) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'get 2fa pat@example.com');
    expect(await screen.findByText(/Enrolled in 2FA:\s+Unknown/)).toBeInTheDocument();
    expect(screen.queryByText(/Enrolled in 2FA:\s+No/)).not.toBeInTheDocument();
  });

  it('an admin revokes a token; a refused revoke is an error, not a success', async () => {
    let refuseIt = false;
    fakeApi({
      ...AUDIT,
      [`DELETE ${SEC}/users/pat%40example.com/oauth-tokens/c1`]: () => (refuseIt
        ? refuse(500, 'revoke_failed', 'The token could not be revoked. Nothing was changed in Helios.')
        : ok({ revoked: true, email: 'pat@example.com', client_id: 'c1' })),
    });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, 'revoke token pat@example.com c1');
    expect(await screen.findByText(/Successfully revoked token from pat@example.com/)).toBeInTheDocument();

    refuseIt = true;
    await run(user, 'revoke token pat@example.com c1');
    expect(await screen.findByText(/The token could not be revoked/)).toBeInTheDocument();
  });

  it('a refused read of tokens is an error, not an empty list', async () => {
    fakeApi({ ...AUDIT, [`GET ${SEC}/oauth-apps`]: refuse(403, 'forbidden', 'You need security:read.') });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: [] });

    await run(user, 'list tokens');
    expect(await screen.findByText(/You need security:read\./)).toBeInTheDocument();
    expect(screen.queryByText(/No connected apps/i)).not.toBeInTheDocument();
  });
});

describe('Developer console: Microsoft 365 users', () => {
  it('m365 users update sends every field it was given, under Microsoft Graph\'s names', async () => {
    const PATCH = 'PATCH /api/v1/microsoft/graph/v1.0/users/pat@example.com';
    const api = fakeApi({ ...AUDIT, [PATCH]: { status: 204 } });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, 'm365 users update pat@example.com --displayName=Pat --job-title=Lead --officeLocation=HQ --mobile-phone=5550100');
    expect(await screen.findByText(/User updated: pat@example.com/)).toBeInTheDocument();
    expect(api.calls.find((call) => call.key === PATCH)?.body).toEqual({
      displayName: 'Pat',
      jobTitle: 'Lead', // vocabulary-allow: Microsoft Graph user field
      officeLocation: 'HQ',
      mobilePhone: '5550100', // vocabulary-allow: Microsoft Graph user field
    });
  });
});

describe('Developer console: people', () => {
  const PERSON = { id: 'p1', email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', created_at: '2026-12-01T12:00:00Z' };

  it.each(['get user', 'helios users get'])('%s shows the name and when the person was added', async (command) => {
    fakeApi({ ...AUDIT, 'GET /api/v1/organization/users': page([PERSON]) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, `${command} pat@example.com`);
    expect(await screen.findByText('Name: Pat Lee')).toBeInTheDocument();
    expect(screen.getByText(`Created: ${new Date(PERSON.created_at).toLocaleString()}`)).toBeInTheDocument();
  });

  it('update user sends the name under the names the API takes', async () => {
    const api = fakeApi({ ...AUDIT, 'GET /api/v1/organization/users': page([PERSON]), 'PUT /api/v1/organization/users/p1': ok(PERSON) });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['admin:full'] });

    await run(user, 'update user pat@example.com --firstName=Ada --lastName=Byron');
    expect(await screen.findByText('User updated: pat@example.com')).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({ first_name: 'Ada', last_name: 'Byron' });
  });
});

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
      'POST /api/v1/modules/google-workspace/sync': ok({ success: true, usersCreated: 2, usersUpdated: 5, usersRemoved: 1 }),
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
      [`GET ${SEC}/2fa-status`]: ok({ summary: { total: 2, enrolled: 1, notEnrolled: 1, percentage: 50 },
        users: [{ email: 'pat@example.com', isEnrolled2Sv: true }, { email: 'sam@example.com', isEnrolled2Sv: false }] }),
      [`GET ${SEC}/2fa-status/pat%40example.com`]: ok({ email: 'pat@example.com', twoFactor: { isEnrolled: true, isEnforced: false } }),
      [`GET ${SEC}/oauth-apps`]: (call) => (call.url.includes('cursor=n2')
        ? page([{ clientId: 'c2', displayName: 'Second app', riskLevel: 'low', userCount: 1, scopes: [] }])
        : page([{ clientId: 'c1', displayName: 'First app', riskLevel: 'high', userCount: 3, scopes: [] }], 'n2')),
    });
    const { user } = renderPage(<DeveloperConsole organizationId="org-1" />, { permissions: ['security:read'] });

    await run(user, 'list 2fa');
    expect(await screen.findByText(/sam@example.com/)).toBeInTheDocument();

    await run(user, 'get 2fa pat@example.com');
    expect(await screen.findByText(/Enrolled in 2FA:\s+Yes/)).toBeInTheDocument();
    expect(screen.getByText(/2FA Enforced:\s+No/)).toBeInTheDocument();

    await run(user, 'list tokens');
    expect(await screen.findByText(/Second app/)).toBeInTheDocument();
    expect(screen.getByText(/First app/)).toBeInTheDocument();
    // The count comes from the reply's userCount: most people first.
    expect(screen.getByText(/First app\s+3 users/)).toBeInTheDocument();
    expect(screen.getByText(/Second app\s+1 users/)).toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });

  it("a person's 2FA not yet read from Google is said as unknown, not as off", async () => {
    fakeApi({ ...AUDIT, [`GET ${SEC}/2fa-status/pat%40example.com`]: ok({ email: 'pat@example.com', twoFactor: { isEnrolled: null, isEnforced: null } }) });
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
        : ok({ revoked: true, email: 'pat@example.com', clientId: 'c1' })),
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

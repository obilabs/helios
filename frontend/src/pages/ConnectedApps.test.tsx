import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { ConnectedApps } from './ConnectedApps';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const APPS = 'GET /api/v1/organization/security/oauth-apps';
const app = (n: number, riskLevel = 'low', userCount = 1) => ({
  id: `id-${n}`, clientId: `client-${n}`, displayName: `App ${n}`, scopes: ['openid'], riskLevel, userCount,
  firstSeen: '2026-11-01T00:00:00Z', lastSeen: '2026-12-01T00:00:00Z',
});

/** The value shown on a stat card, found by its label. */
const card = (label: string) => screen.getByText(label).previousElementSibling?.textContent;

describe('Connected apps', () => {
  it('reads every page of apps for a reader and counts all of them', async () => {
    const api = fakeApi({
      [APPS]: (call) => (call.url.includes('cursor=p2')
        ? page([app(3, 'high', 4)])
        : page([app(1, 'high', 2), app(2, 'low', 3)], 'p2')),
    });
    renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['security:read'] });

    expect(await screen.findByText('App 3')).toBeInTheDocument();
    expect(screen.getByText('App 1')).toBeInTheDocument();
    expect(card('Connected Apps')).toBe('3');
    expect(card('Total Grants')).toBe('9');
    expect(card('High Risk Apps')).toBe('2');
    expect(api.calls.filter((c) => c.key === APPS).map((c) => c.url)).toEqual([
      expect.stringContaining('limit=500'), expect.stringContaining('cursor=p2'),
    ]);
    expect(api.unhandled).toEqual([]);
  });

  it("an admin opens an app's users and revokes it", async () => {
    const api = fakeApi({
      [APPS]: page([app(1, 'high', 2)]),
      'GET /api/v1/organization/security/oauth-apps/client-1/users': page([
        { email: 'pat@example.com', scopes: ['openid'], syncedAt: '2026-12-01T00:00:00Z' },
      ]),
      'DELETE /api/v1/organization/security/oauth-apps/client-1': ok({ complete: true, revokedCount: 1, failedCount: 0, notRevoked: [] }),
    });
    const { user } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: 'View Users' }));
    expect(await screen.findByText('pat@example.com')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Revoke from All Users/ }));
    await user.click(await screen.findByRole('button', { name: 'Revoke All' }));
    expect(await screen.findByText(/Revoked App 1 from 1 users/)).toBeInTheDocument();
    expect(api.called('DELETE /api/v1/organization/security/oauth-apps/client-1')).toBe(true);
    expect(api.unhandled).toEqual([]);
  });

  it('a sync or revoke that stopped part-way is not reported as done', async () => {
    fakeApi({
      [APPS]: page([app(1, 'high', 2)]),
      'POST /api/v1/organization/security/oauth-apps/sync': ok({ complete: false, appsFound: 0, usersProcessed: 0 }),
      'GET /api/v1/organization/security/oauth-apps/client-1/users': page([]),
      'DELETE /api/v1/organization/security/oauth-apps/client-1': ok({ complete: false, revokedCount: 0, failedCount: 0, notRevoked: [] }),
    });
    const { user } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: /Sync/ }));
    expect(await screen.findByText(/The sync did not finish/)).toBeInTheDocument();
    expect(screen.queryByText(/^Synced 0 apps/)).not.toBeInTheDocument();

    await user.click(await screen.findByRole('button', { name: 'View Users' }));
    await user.click(await screen.findByRole('button', { name: /Revoke from All Users/ }));
    await user.click(await screen.findByRole('button', { name: 'Revoke All' }));
    expect(await screen.findByText(/The revoke did not finish/)).toBeInTheDocument();
    expect(screen.queryByText(/^Revoked App 1 from 0 users/)).not.toBeInTheDocument();
  });

  it('a refused read says so: no "no apps" message and no zero counts', async () => {
    fakeApi({ [APPS]: refuse(403, 'forbidden', 'You do not have permission to view connected apps.') });
    renderPage(<ConnectedApps organizationId="org-1" />, { permissions: [] });

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('You do not have permission to view connected apps.')).toBeInTheDocument();
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('No connected apps found')).not.toBeInTheDocument();
    expect(card('Connected Apps')).toBe('-');
    expect(card('Total Grants')).toBe('-');
    expect(card('High Risk Apps')).toBe('-');
  });

  it("a failed read of an app's users is said in the dialog, not shown as nobody", async () => {
    fakeApi({
      [APPS]: page([app(1)]),
      'GET /api/v1/organization/security/oauth-apps/client-1/users': refuse(500, 'internal_error', 'The app users could not be read.'),
    });
    const { user } = renderPage(<ConnectedApps organizationId="org-1" />, { permissions: ['security:read'] });

    await user.click(await screen.findByRole('button', { name: 'View Users' }));
    expect(await screen.findByText('The app users could not be read.')).toBeInTheDocument();
  });
});

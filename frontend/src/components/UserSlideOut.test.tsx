/**
 * A person's panel. The Groups tab: adding them to a group and removing them
 * from one go to the groups API. The Security tab: their two-factor sign-in,
 * passkeys and connected apps. Settings: their stored initial password.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { UserSlideOut } from './UserSlideOut';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const ORG = '/api/v1/organization';
const PERSON = {
  id: 'p1', email: 'pat@example.com', firstName: 'Pat', lastName: 'Lee', role: 'user', isActive: true, platforms: ['local'],
};

// The panel opens on the tab it was left on.
beforeEach(() => localStorage.clear());
const TEAM = { id: 'g1', name: 'Team', email: null, external_source: null };

describe("a person's groups", () => {
  it('adds the person to a group, then removes them, through the groups API', async () => {
    let member = false;
    const api = fakeApi({
      [`GET ${ORG}/sync-settings`]: ok({}),
      'GET /api/v1/microsoft/status': ok({ is_configured: false }),
      [`GET ${ORG}/users/p1/groups`]: () => page(member ? [TEAM] : []),
      'GET /api/v1/organization/groups': page([TEAM]),
      'POST /api/v1/organization/groups/g1/members': () => { member = true; return ok({ id: 'm1' }, 201); },
      'DELETE /api/v1/organization/groups/g1/members/p1': () => { member = false; return { status: 204 }; },
    });
    const { user } = renderPage(
      <UserSlideOut user={PERSON} organizationId="org-1" onClose={() => undefined} />, { permissions: ['admin:full'] },
    );

    await user.click(screen.getByRole('button', { name: 'Groups' }));
    await user.click(await screen.findByRole('button', { name: '+ Add to Group' }));
    await user.click(await screen.findByRole('checkbox', { name: /Team/ }));
    await user.click(screen.getByRole('button', { name: 'Add to 1 Group' }));
    expect(await screen.findByText('Added to 1 group(s)')).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'POST')?.body).toEqual({ userId: 'p1', role: 'member' });

    const row = (await screen.findByText('Team')).closest('.group-item') as HTMLElement;
    await user.click(within(row).getByRole('button', { name: 'Remove' }));
    await screen.findByText('Are you sure you want to remove this user from the group?');
    const buttons = screen.getAllByRole('button', { name: 'Remove' });
    await user.click(buttons[buttons.length - 1]);
    expect(await screen.findByText('User removed from group')).toBeInTheDocument();
    expect(await screen.findByText('This user is not a member of any groups yet.')).toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });
});

describe("a person's security", () => {
  const SECURITY = `${ORG}/security/users/pat%40example.com/security`;
  const source = (is_enrolled: boolean, is_enforced?: boolean) => ({ is_enrolled, is_enforced, updated_at: '2026-12-01T12:00:00Z' });
  const day = (at: string) => new Date(at).toLocaleDateString();

  async function open(security: () => object, more = {}) {
    const api = fakeApi({
      [`GET ${ORG}/sync-settings`]: ok({}), 'GET /api/v1/microsoft/status': ok({ is_configured: false }),
      [`GET ${ORG}/users/p1/groups`]: page([]),
      [`GET ${SECURITY}`]: () => ok({ email: 'pat@example.com', passkeys: null, connected_apps: [], ...security() }), ...more,
    });
    const view = renderPage(<UserSlideOut user={PERSON} organizationId="org-1" onClose={() => undefined} />, { permissions: ['admin:full'] });
    await view.user.click(screen.getByRole('button', { name: 'Security' }));
    await screen.findByText('Two-Factor Authentication');
    return { api, ...view };
  }

  it('only the app being revoked waits', async () => {
    const said = vi.spyOn(console, 'error');
    const { user } = await open(() => ({
      two_factor: { helios: null, google: null, any_enrolled: false, all_enrolled: false },
      connected_apps: ['c1', 'c2'].map((client_id) => ({ id: client_id, client_id, display_name: client_id, scopes: [], native_app: false, last_time_used: null })),
    }), { [`DELETE ${ORG}/security/users/pat%40example.com/oauth-tokens/c1`]: ok({ revoked: true, client_id: 'c1' }) });
    // React says so when the rows of a list have no key of their own.
    expect(said).not.toHaveBeenCalled();

    const answer = globalThis.fetch;
    let release = () => undefined as void;
    const held = new Promise<void>((done) => { release = done; });
    vi.stubGlobal('fetch', async (...call: Parameters<typeof fetch>) => { if (call[1]?.method === 'DELETE') await held; return answer(...call); });
    await user.click(screen.getAllByRole('button', { name: 'Revoke' })[0]);

    const waiting = await screen.findByRole('button', { name: 'Revoking...' });
    expect(waiting).toBeDisabled();
    expect(waiting).toHaveStyle({ cursor: 'not-allowed', opacity: '0.5' });
    const other = screen.getByRole('button', { name: 'Revoke' });
    expect(other).toBeEnabled();
    expect(other).toHaveStyle({ cursor: 'pointer', opacity: '1' });
    release();
    expect(await screen.findByText('Revoked access for c1')).toBeInTheDocument();
  });

  it('shows each sign-in, the passkeys and the connected apps, and revokes the app it shows', async () => {
    let revoked = false;
    const { api, user } = await open(() => ({
      two_factor: { helios: source(false), google: source(true, true), any_enrolled: true, all_enrolled: false },
      passkeys: { count: 1, devices: [{ id: 'k1', name: 'Laptop', created_at: '2026-11-05T12:00:00Z' }] },
      connected_apps: revoked ? [] : [
        { id: 't1', client_id: 'c1', display_name: 'Example Meetings', scopes: ['openid'], native_app: true, last_time_used: '2026-11-07T12:00:00Z' },
        { id: 't2', client_id: 'c2', display_name: null, scopes: [], native_app: false, last_time_used: null },
      ],
    }), { [`DELETE ${ORG}/security/users/pat%40example.com/oauth-tokens/c1`]: () => { revoked = true; return ok({ revoked: true, client_id: 'c1' }); } });

    expect(screen.getByText('Enrolled in some sources')).toBeInTheDocument();
    expect(screen.getByText('Not Enabled')).toBeInTheDocument();
    expect(screen.getByText('Enforced by policy')).toBeInTheDocument();
    expect(screen.getByText('Enrolled')).toBeInTheDocument();
    expect(screen.getByText(`Added ${day('2026-11-05T12:00:00Z')}`)).toBeInTheDocument();
    expect(screen.getByText('Connected Apps (2)')).toBeInTheDocument();
    expect(screen.getByText('Unknown App')).toBeInTheDocument();
    expect(screen.getAllByText('Native')).toHaveLength(1);
    expect(screen.getAllByText(/^Last used/).map((line) => line.textContent)).toEqual([`Last used: ${day('2026-11-07T12:00:00Z')}`]);

    await user.click(screen.getAllByRole('button', { name: 'Revoke' })[0]);
    expect(await screen.findByText('Revoked access for Example Meetings')).toBeInTheDocument();
    expect(await screen.findByText('No third-party apps connected')).toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });

  it('says when every sign-in has two-factor, and draws it as good', async () => {
    await open(() => ({ two_factor: { helios: source(true), google: source(false, false), any_enrolled: true, all_enrolled: true } }));
    const banner = screen.getByText('Enrolled in all sources').parentElement as HTMLElement;
    expect(banner.getAttribute('style')).toMatch(/rgb\(240, 253, 244\)|#f0fdf4/);
    expect(banner.getAttribute('style')).toMatch(/rgb\(187, 247, 208\)|#bbf7d0/);
    expect(screen.getByText('Enabled').getAttribute('style')).toMatch(/background-color: rgb\(220, 252, 231\);.*color: rgb\(21, 128, 61\)/);
    expect(screen.getByText('Not Enrolled').getAttribute('style')).toMatch(/background-color: rgb\(254, 226, 226\);.*color: rgb\(220, 38, 38\)/);
    expect(screen.getByText('Optional')).toBeInTheDocument();
  });

  it('says when there is none, and leaves out an account they do not have', async () => {
    await open(() => ({ two_factor: { helios: null, google: null, any_enrolled: false, all_enrolled: false } }));
    expect(screen.getByText('Not enrolled in any 2FA')).toBeInTheDocument();
    expect(screen.queryByText('Helios (Local)')).not.toBeInTheDocument();
    expect(screen.queryByText('TOTP Authenticator')).not.toBeInTheDocument();
    expect(screen.queryByText('Enforced by policy')).not.toBeInTheDocument();
  });

  it('the Google colours follow the Google enrolment, not the Helios one', async () => {
    await open(() => ({ two_factor: { helios: source(false), google: source(true), any_enrolled: true, all_enrolled: false } }));
    expect(screen.getByText('Not Enabled').getAttribute('style')).toMatch(/background-color: rgb\(254, 226, 226\);.*color: rgb\(220, 38, 38\)/);
    expect(screen.getByText('Enrolled').getAttribute('style')).toMatch(/background-color: rgb\(220, 252, 231\);.*color: rgb\(21, 128, 61\)/);
  });
});

describe("a person's initial password", () => {
  it('is revealed with the time it was made', async () => {
    fakeApi({
      [`GET ${ORG}/sync-settings`]: ok({}), 'GET /api/v1/microsoft/status': ok({ is_configured: false }),
      'GET /api/v1/initial-passwords/pat%40example.com': ok({ email: 'pat@example.com', password: 'Winter-2026', created_at: '2026-12-01T12:00:00Z', previously_revealed: false }),
    });
    const { user } = renderPage(<UserSlideOut user={PERSON} organizationId="org-1" onClose={() => undefined} />, { permissions: ['admin:full'] });
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: 'Reveal Initial Password' }));
    expect(await screen.findByText('Winter-2026')).toBeInTheDocument();
    expect(screen.getByText(/^Created: /)).toHaveTextContent(`Created: ${new Date('2026-12-01T12:00:00Z').toLocaleString()}`);
  });
});

describe('deleting a person with a Google account', () => {
  const choice = (name: RegExp) => screen.findByRole('radio', { name });
  async function open(settings: object) {
    const api = fakeApi({
      [`GET ${ORG}/sync-settings`]: ok(settings), 'GET /api/v1/microsoft/status': ok({ isConfigured: false }),
      [`GET ${ORG}/users/p1/google-license`]: ok({ email: 'pat@example.com', licenses: [] }), [`GET ${ORG}/licenses`]: page([]),
    });
    const { user } = renderPage(
      <UserSlideOut user={{ ...PERSON, googleWorkspaceId: 'g-1' }} organizationId="org-1" onClose={() => undefined} />, { permissions: ['admin:full'] },
    );
    await user.click(screen.getByRole('button', { name: /Danger/ }));
    await user.click(await screen.findByRole('button', { name: 'Delete User' }));
    return { api, user };
  }

  it('preselects keeping the account while the sync settings need saving again', async () => {
    const { api } = await open({ interval_seconds: null, auto_sync_enabled: null, deletion_default: null, field_ownership: null, needs_saving: true });
    await vi.waitFor(() => expect(api.called(`GET ${ORG}/sync-settings`)).toBe(true));
    expect(await choice(/^Leave the Google account active/)).toBeChecked();
  });

  it('preselects the saved default otherwise', async () => {
    await open({ deletion_default: 'delete', needs_saving: false });
    await vi.waitFor(async () => expect(await choice(/^Delete in Google/)).toBeChecked());
  });
});

/**
 * The Groups tab of a person's panel: adding them to a group and removing them
 * from one go to the groups API.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { UserSlideOut } from './UserSlideOut';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const ORG = '/api/v1/organization';
const PERSON = {
  id: 'p1', email: 'pat@example.com', firstName: 'Pat', lastName: 'Lee', role: 'user', isActive: true, platforms: ['local'],
};
const TEAM = { id: 'g1', name: 'Team', email: null, external_source: null };

describe("a person's groups", () => {
  it('adds the person to a group, then removes them, through the groups API', async () => {
    let member = false;
    const api = fakeApi({
      [`GET ${ORG}/sync-settings`]: ok({}),
      'GET /api/v1/microsoft/status': ok({ isConfigured: false }),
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

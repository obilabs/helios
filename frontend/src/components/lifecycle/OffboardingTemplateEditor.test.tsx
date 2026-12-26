/**
 * The offboarding template's "release the address" options: the group name is
 * asked for only when the group option is on, starts at the default pattern,
 * and is sent with the template.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import OffboardingTemplateEditor from './OffboardingTemplateEditor';
import { fakeApi, ok, page, renderPage } from '../../test/renderPage';

const PEOPLE = '/api/v1/organization/users';
const TEMPLATES = '/api/v1/lifecycle/offboarding-templates';

describe('Offboarding template: group on a released address', () => {
  it('shows the group name only with the group option on, and saves it', async () => {
    const api = fakeApi({
      [`GET ${PEOPLE}`]: page([]),
      [`GET ${PEOPLE}/details`]: page([]),
      [`POST ${TEMPLATES}`]: (call) => ok({ id: 't-1', ...(call.body as object) }, 201),
    });
    const { user } = renderPage(<OffboardingTemplateEditor organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.type(screen.getByLabelText('Template Name *'), 'Leavers');
    await user.click(screen.getByRole('button', { name: /Email Handling/ }));
    expect(screen.queryByLabelText(/Group name/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: /Release the address/ }));
    const name = screen.getByLabelText(/Group name/) as HTMLInputElement;
    expect(name.value).toBe('{{full_name}} (offboarded)');

    await user.click(screen.getByRole('checkbox', { name: /Create a group on the old address/ }));
    expect(screen.queryByLabelText(/Group name/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /Create a group on the old address/ }));

    const again = screen.getByLabelText(/Group name/) as HTMLInputElement;
    await user.clear(again);
    await user.type(again, 'Mail for {{{{first_name}}');
    await user.click(screen.getByRole('button', { name: /Create Template/ }));

    const saved = api.calls.find((c) => c.key === `POST ${TEMPLATES}`);
    expect(saved?.body).toMatchObject({ email_release_address: true, email_release_group_enabled: true, email_release_group_name: 'Mail for {{first_name}}' });
  });
});

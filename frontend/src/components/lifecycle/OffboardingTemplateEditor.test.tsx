/**
 * The offboarding template's "release the address" options: the group name is
 * asked for only when the group option is on, starts at the default pattern,
 * and is sent with the template.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import OffboardingTemplateEditor from './OffboardingTemplateEditor';
import { cannotCombine, notCarriedOut } from '../../lib/offboardingNotCarriedOut';
import { fakeApi, ok, page, renderPage } from '../../test/renderPage';

const PEOPLE = '/api/v1/organization/users';
const TEMPLATES = '/api/v1/lifecycle/offboarding-templates';

const openAll = (container: HTMLElement) => {
  for (const header of container.querySelectorAll<HTMLButtonElement>('.section-header')) {
    if (!header.parentElement?.querySelector('.section-content')) fireEvent.click(header);
  }
};
/** The controls of what Helios does not carry out. */
const NOT_CARRIED_OUT = [
  /^Archive to Shared Drive/, /^Delete files/, /^Archive emails/, /^Stop forwarding after/, /^Set offboarding signature/, /^Remove from all Shared Drives/,
  /^Revoke app passwords/, /^Remote wipe mobile devices/, /^Suspend on last day/, /^Delete the account after/, /^Notify user's manager/, /^Notify IT/, /^Notify HR/,
];

describe('Offboarding template: what Helios does not carry out', () => {
  it('a new template has none of it, offers none of it, and says so', async () => {
    const api = fakeApi({
      [`GET ${PEOPLE}`]: page([]),
      [`GET ${PEOPLE}/details`]: page([]),
      [`POST ${TEMPLATES}`]: (call) => ok({ id: 't-1', ...(call.body as object) }, 201),
    });
    const { container, user } = renderPage(<OffboardingTemplateEditor organizationId="org-1" />, { permissions: ['admin:full'] });
    openAll(container);
    for (const name of NOT_CARRIED_OUT) {
      const control = screen.getByLabelText(name);
      expect([String(name), (control as HTMLInputElement).checked, (control as HTMLInputElement).disabled]).toEqual([String(name), false, true]);
      expect(control.closest('label')!.textContent).toMatch(/not available/i);
    }
    // Nothing to confirm without a wipe.
    expect(screen.queryByLabelText(/^Require manual confirmation/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Template Name *'), 'Leavers');
    await user.click(screen.getByRole('button', { name: /Create Template/ }));
    const body = api.calls.find((c) => c.key === `POST ${TEMPLATES}`)?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      account_action: 'suspend_immediately', email_forward_duration_days: null, revoke_app_passwords: false, wipe_mobile_devices: false, wipe_requires_confirmation: false,
      delete_account: false, notify_manager: false, notify_it_admin: false, notify_hr: false,
    });
    expect(notCarriedOut(body)).toEqual([]);
  });
});

describe('Offboarding template: a Vault hold and deleting the account now', () => {
  const BOTH = { preserve_with_vault: true, delete_account: true, delete_immediately: true };

  it('cannot go together; each alone can', () => {
    expect(cannotCombine(BOTH)).toMatch(/cannot be combined.*suspend the account.*transfer the files/);
    for (const one of Object.keys(BOTH)) expect(cannotCombine({ ...BOTH, [one]: false })).toBeNull();
  });

  it('a template that has both opens, and is not saved until one is taken off', async () => {
    const stored = { id: 't-1', name: 'Leavers', timeline: [] as unknown[], notification_email_addresses: [] as string[], ...BOTH };
    const api = fakeApi({
      [`GET ${PEOPLE}`]: page([]), [`GET ${PEOPLE}/details`]: page([]),
      [`GET ${TEMPLATES}/t-1`]: ok(stored), [`PUT ${TEMPLATES}/t-1`]: ok(stored),
    });
    const { container, user } = renderPage(<OffboardingTemplateEditor organizationId="org-1" templateId="t-1" />, { permissions: ['admin:full'] });
    await screen.findByDisplayValue('Leavers');
    await user.click(screen.getByRole('button', { name: /Save Changes/ }));
    expect(screen.getByText(cannotCombine(BOTH)!)).toBeInTheDocument();
    expect(api.called(`PUT ${TEMPLATES}/t-1`)).toBe(false);
    openAll(container);
    await user.click(screen.getByLabelText(/^Delete the account after/));
    await user.click(screen.getByRole('button', { name: /Save Changes/ }));
    expect(api.called(`PUT ${TEMPLATES}/t-1`)).toBe(true);
  });
});

describe('Offboarding template: Timeline Actions', () => {
  it('says that an offboarding does none of them, where they are set', () => {
    fakeApi({ [`GET ${PEOPLE}`]: page([]), [`GET ${PEOPLE}/details`]: page([]) });
    const { container } = renderPage(<OffboardingTemplateEditor organizationId="org-1" />, { permissions: ['admin:full'] });
    openAll(container);
    expect(screen.getByRole('button', { name: /Add Trigger Point/ }).closest('.section-content')!.textContent)
      .toMatch(/Not available yet for an offboarding you start or schedule: none of these actions are done\./);
  });
});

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

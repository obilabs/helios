/**
 * The lifecycle screens send and read the snake_case fields of
 * /api/v1/lifecycle: what each form sends, and what each list and dashboard
 * shows from a reply with the server's names. The editors are driven through
 * every control, so each saved field is one the screen really set.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import NewUserOnboarding from './NewUserOnboarding';
import UserOffboarding from './UserOffboarding';
import OnboardingTemplates from './OnboardingTemplates';
import OffboardingTemplates from './OffboardingTemplates';
import HRDashboard from './HRDashboard';
import ManagerDashboard from './ManagerDashboard';
import LifecycleAnalytics from './LifecycleAnalytics';
import OnboardingTemplateEditor from '../components/lifecycle/OnboardingTemplateEditor';
import OffboardingTemplateEditor from '../components/lifecycle/OffboardingTemplateEditor';
import type { RunResult } from '../lib/lifecycleApi';
import type { OffboardingTemplateFields, OnboardingTemplateFields } from '../lib/lifecycleTemplates';
import { fakeApi, ok, page, renderPage, type FakeApi } from '../test/renderPage';

const L = '/api/v1/lifecycle';
const ORG = '/api/v1/organization';
const ADMIN = { permissions: ['admin:full'] };
const person = (id: string, first_name: string) => ({ id, email: `${id}@example.com`, first_name, last_name: 'Lee', status: 'active', person_type: 'staff' });
const PEOPLE = {
  [`GET ${ORG}/users`]: page([person('p1', 'Pat'), person('p2', 'Sam')]),
  [`GET ${ORG}/users/details`]: page([]),
  [`GET ${ORG}/departments`]: page([{ id: 'd1', name: 'Finance' }]),
  [`GET ${ORG}/departments/details`]: ok([]),
  [`GET ${ORG}/groups`]: page([{ id: 'g1', name: 'All staff', email: 'all@example.com' }, { id: 'g2', name: 'Finance team', email: 'fin@example.com' }]),
  'GET /api/v1/microsoft/status': ok({ connected: true }),
};
const sent = (api: FakeApi, key: string) => api.calls.find((c) => c.key === key)?.body;

const ONBOARDING: OnboardingTemplateFields = {
  id: 't1', name: 'Staff', description: 'For staff', department_id: 'd1', google_license_sku: 'sku-1', google_org_unit_path: '/Staff', create_in_microsoft: true, microsoft_license_sku: 'ms-1',
  google_services: { gmail: true, drive: true, calendar: true, meet: true, chat: false, docs: true, sheets: true, slides: true },
  group_ids: ['g1'], shared_drive_access: [{ drive_id: 'sd1', drive_name: 'Team', role: 'reader' }], calendar_subscriptions: ['c1'], signature_template_id: 's1',
  default_job_title: 'Analyst', default_manager_id: 'p2', send_welcome_email: true, welcome_email_subject: 'Hi', welcome_email_body: 'Body', is_active: true, is_default: false, timeline: [],
};
const OFFBOARDING: OffboardingTemplateFields = {
  id: 't2', name: 'Leaver', description: 'For leavers', drive_action: 'transfer_user', drive_transfer_to_person_id: 'p1', drive_archive_shared_drive_id: 'sd1', drive_delete_after_days: 11,
  email_action: 'forward_user', email_forward_to_person_id: 'p1', email_forward_duration_days: 12, email_auto_reply_message: 'Gone', email_auto_reply_subject: 'Left', email_auto_reply_enabled: true,
  email_delegate_enabled: true, email_release_address: true, email_release_prefix: 'left', email_release_group_enabled: true, email_release_group_name: 'Mail', calendar_decline_future_meetings: true,
  calendar_transfer_meeting_ownership: true, calendar_transfer_to_manager: false, calendar_transfer_to_person_id: 'p1', remove_from_all_groups: true, remove_from_shared_drives: true, revoke_oauth_tokens: true,
  revoke_app_passwords: true, sign_out_all_devices: true, reset_password: true, remove_signature: true, set_offboarding_signature: true, offboarding_signature_text: 'Bye', wipe_mobile_devices: true,
  wipe_requires_confirmation: true, account_action: 'suspend_on_last_day', delete_account: true, delete_after_days: 13, license_action: 'remove_on_suspension', notify_manager: true, notify_it_admin: true,
  notify_hr: true, notification_email_addresses: ['hr@example.com'], notification_message: 'Note', is_active: true, is_default: false, timeline: [],
};

/** Open every closed section of an editor. */
function openAll(container: HTMLElement) {
  for (const header of container.querySelectorAll<HTMLButtonElement>('.section-header')) {
    if (!header.parentElement?.querySelector('.section-content')) fireEvent.click(header);
  }
}
const type = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } });
const click = (name: RegExp) => fireEvent.click(screen.getByLabelText(name));

describe('template editors', () => {
  it('the onboarding editor shows a saved template and saves each field it changes', async () => {
    const api = fakeApi({ ...PEOPLE, [`GET ${L}/onboarding-templates/t1`]: ok(ONBOARDING), [`PUT ${L}/onboarding-templates/t1`]: ok(ONBOARDING) });
    const { container, user } = renderPage(<OnboardingTemplateEditor organizationId="org-1" templateId="t1" />, ADMIN);
    await screen.findByDisplayValue('Staff');
    openAll(container);
    await screen.findByText('Finance team');
    for (const shown of ['For staff', 'Analyst', '/Staff', 'sku-1', 'ms-1', 'Hi', 'Body']) expect(screen.getByDisplayValue(shown)).toBeInTheDocument();
    expect(screen.getByLabelText(/^All staff/)).toBeChecked();

    type('description', 'd'); type('defaultJobTitle', 'Lead'); type('orgUnit', '/New'); type('license', 'sku-2'); type('msLicense', 'ms-2'); type('emailSubject', 's'); type('emailBody', 'b');
    type('department', '');
    click(/^Active \(can/); click(/^Set as default/); click(/^Finance team/);
    await user.click(screen.getByRole('button', { name: /Save|Update/ }));

    await waitFor(() => expect(sent(api, `PUT ${L}/onboarding-templates/t1`)).toBeTruthy());
    expect(sent(api, `PUT ${L}/onboarding-templates/t1`)).toEqual({
      ...ONBOARDING, description: 'd', default_job_title: 'Lead', google_org_unit_path: '/New', google_license_sku: 'sku-2', microsoft_license_sku: 'ms-2', welcome_email_subject: 's', welcome_email_body: 'b',
      department_id: '', is_active: false, is_default: true, group_ids: ['g1', 'g2'], timeline: [],
    });
  });

  it('the offboarding editor shows a saved template and saves each field it changes', async () => {
    const api = fakeApi({ ...PEOPLE, [`GET ${L}/offboarding-templates/t2`]: ok(OFFBOARDING), [`PUT ${L}/offboarding-templates/t2`]: ok(OFFBOARDING) });
    const { container, user } = renderPage(<OffboardingTemplateEditor organizationId="org-1" templateId="t2" />, ADMIN);
    await screen.findByDisplayValue('Leaver');
    openAll(container);
    await waitFor(() => expect((document.getElementById('driveTransferTo') as HTMLSelectElement).options.length).toBeGreaterThan(2));
    for (const shown of ['For leavers', 'Gone', 'Left', 'left', 'Mail']) expect(screen.getByDisplayValue(shown)).toBeInTheDocument();
    expect(screen.getByText('hr@example.com')).toBeInTheDocument();

    type('driveTransferTo', 'p2'); type('emailForwardTo', 'p2'); type('calendarTransferTo', 'p2');
    type('autoReplySubject', 's'); type('autoReplyMessage', 'm');
    fireEvent.change(screen.getByLabelText('Prefix'), { target: { value: 'old' } });
    fireEvent.change(screen.getByLabelText(/^Group name/), { target: { value: 'G' } });
    // The ones that hide another field are changed after it.
    for (const name of [
      /^Active \(can/, /^Set as default/, /^Also give the forwarding target/, /^Create a group on the old address/, /^Decline all future/, /^Remove from all groups/, /^Remove from all Shared Drives/, /^Revoke OAuth/,
      /^Revoke app passwords/, /^Sign out from all/, /^Reset password/, /^Remove email signature/, /^Set offboarding signature/, /^Require manual confirmation/, /^Remote wipe/, /^Notify user's manager/, /^Notify IT/, /^Notify HR/,
      /^Stop forwarding after 12 days/, /^Delete the account after 13 days/, /^Transfer ownership of meetings/, /^Also send an auto-reply/, /^Release the address/, /^Keep files/, /^Keep mailbox/, /^Keep active/, /^Keep licenses/,
    ]) click(name);
    await user.click(within(screen.getByText('hr@example.com')).getByRole('button'));
    await user.click(screen.getByRole('button', { name: /Save|Update/ }));

    await waitFor(() => expect(sent(api, `PUT ${L}/offboarding-templates/t2`)).toBeTruthy());
    expect(sent(api, `PUT ${L}/offboarding-templates/t2`)).toEqual({
      id: 't2', name: 'Leaver', timeline: [], description: 'For leavers', drive_archive_shared_drive_id: 'sd1', drive_delete_after_days: 11, calendar_transfer_to_manager: false,
      drive_action: 'keep', drive_transfer_to_person_id: 'p2', email_action: 'keep', email_forward_to_person_id: 'p2', email_forward_duration_days: null, email_auto_reply_message: 'm', email_auto_reply_subject: 's',
      email_auto_reply_enabled: false, email_delegate_enabled: false, email_release_address: false, email_release_prefix: 'old', email_release_group_enabled: false, email_release_group_name: 'G',
      calendar_decline_future_meetings: false, calendar_transfer_meeting_ownership: false, calendar_transfer_to_person_id: 'p2', remove_from_all_groups: false, remove_from_shared_drives: false, revoke_oauth_tokens: false,
      revoke_app_passwords: false, sign_out_all_devices: false, reset_password: false, remove_signature: false, set_offboarding_signature: false, offboarding_signature_text: 'Bye', wipe_mobile_devices: false,
      wipe_requires_confirmation: false, account_action: 'keep_active', delete_account: false, delete_after_days: 13, license_action: 'keep', notify_manager: false, notify_it_admin: false, notify_hr: false,
      notification_email_addresses: [], notification_message: 'Note', is_active: false, is_default: true,
    });
  });
});

describe('template lists', () => {
  const at = { created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };

  it('onboarding: shows the saved values; copy, default and deactivate send the new names', async () => {
    const copy = { ...ONBOARDING, ...at, id: 't9', name: 'Staff (Copy)', is_active: false };
    const api = fakeApi({
      ...PEOPLE, [`GET ${L}/onboarding-templates`]: page([{ ...ONBOARDING, ...at }]), [`POST ${L}/onboarding-templates`]: ok(copy, 201), [`PUT ${L}/onboarding-templates/t1`]: ok(ONBOARDING),
    });
    const { user } = renderPage(<OnboardingTemplates organizationId="org-1" />, ADMIN);
    const card = (await screen.findByText('Staff')).closest('.template-card') as HTMLElement;
    expect(card.textContent).toContain('1 groups');
    expect(card.textContent).toContain('Welcome email enabled');
    expect(within(card).getByText('Active')).toBeInTheDocument();
    await waitFor(() => expect(card.textContent).toContain('Finance'));

    await user.click(within(card).getByTitle('Deactivate'));
    expect(await within(card).findByText('Inactive')).toBeInTheDocument();
    await user.click(within(card).getByTitle('Set as default'));
    await user.click(within(card).getByTitle('Duplicate template'));
    await waitFor(() => expect(api.called(`POST ${L}/onboarding-templates`)).toBe(true));
    expect(api.calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ is_active: false }, { is_default: true }]);
    expect(sent(api, `POST ${L}/onboarding-templates`)).toEqual({ name: 'Staff (Copy)', description: 'For staff', department_id: 'd1', group_ids: ['g1'], send_welcome_email: true, is_active: false });
  });

  it('offboarding: shows the saved values; copy, default and deactivate send the new names', async () => {
    const api = fakeApi({
      [`GET ${L}/offboarding-templates`]: page([{ ...OFFBOARDING, ...at }]), [`POST ${L}/offboarding-templates`]: ok({ ...OFFBOARDING, ...at, id: 't9' }, 201), [`PUT ${L}/offboarding-templates/t2`]: ok(OFFBOARDING),
    });
    const { user } = renderPage(<OffboardingTemplates organizationId="org-1" />, ADMIN);
    const card = (await screen.findByText('Leaver')).closest('.template-card') as HTMLElement;
    for (const shown of ['Transfer to specific user', 'Forward to specific user', 'Suspend on last day (not available yet)', '4 security actions']) expect(card.textContent).toContain(shown);

    await user.click(within(card).getByTitle('Deactivate'));
    expect(await within(card).findByText('Inactive')).toBeInTheDocument();
    await user.click(within(card).getByTitle('Set as default'));
    await user.click(within(card).getByTitle('Duplicate template'));
    await waitFor(() => expect(api.called(`POST ${L}/offboarding-templates`)).toBe(true));
    expect(api.calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ is_active: false }, { is_default: true }]);
    expect(sent(api, `POST ${L}/offboarding-templates`)).toEqual({
      ...Object.fromEntries(Object.entries(OFFBOARDING).filter(([field]) => !['id', 'is_default'].includes(field))),
      name: 'Leaver (Copy)', is_active: false,
      // What Helios does not carry out is off in a copy.
      email_forward_duration_days: null, set_offboarding_signature: false, remove_from_shared_drives: false, revoke_app_passwords: false, wipe_mobile_devices: false,
      wipe_requires_confirmation: false, delete_account: false, notify_manager: false, notify_it_admin: false, notify_hr: false, notification_email_addresses: [],
    });
  });
});

describe('the wizards', () => {
  /** What the server answers to an onboarding that saved the person and failed a step. */
  const RAN: RunResult = {
    succeeded: false, person_id: 'p9', google_workspace_id: '1001', errors: ['Licence failed'], steps_completed: [], steps_failed: ['x'], steps_skipped: [],
    welcome_email: { outcome: 'sent', message: 'Sent to new@home.example.' },
  };

  it('onboarding sends the person, the template and the choices, and reads the run', async () => {
    const api = fakeApi({
      ...PEOPLE,
      [`GET ${L}/onboarding-templates`]: page([{ ...ONBOARDING, is_default: true }]),
      [`POST ${L}/onboard`]: ok(RAN, 207),
    });
    const { user } = renderPage(<NewUserOnboarding organizationId="org-1" />, ADMIN);
    await screen.findByText('Work Email *');
    type('firstName', 'New'); type('lastName', 'One'); type('email', 'new@example.com'); type('personalEmail', 'new@home.example');
    for (let i = 0; i < 3; i++) await user.click(screen.getByRole('button', { name: /Next/ }));
    await user.click(screen.getByRole('button', { name: /Create User/ }));

    // The person exists (person_id): the failed step is a warning, not a form error.
    expect(await screen.findByText('Licence failed')).toBeInTheDocument();
    expect(screen.getByText(/Sent to new@home\.example/)).toBeInTheDocument();
    expect(sent(api, `POST ${L}/onboard`)).toEqual({
      email: 'new@example.com', first_name: 'New', last_name: 'One', personal_email: 'new@home.example', template_id: 't1', config_overrides: { group_ids: ['g1'], send_welcome_email: true },
    });
  });

  it('offboarding shows the template and sends the person and the choices', async () => {
    const api = fakeApi({
      ...PEOPLE,
      [`GET ${L}/offboarding-templates`]: page([{ ...OFFBOARDING, is_default: true }]),
      [`GET ${ORG}/users/p1/direct-reports`]: page([]),
      [`POST ${L}/offboard`]: ok({ succeeded: true, errors: [], steps_completed: ['suspend_account'], steps_failed: [], steps_skipped: [] }),
    });
    const { container, user } = renderPage(<UserOffboarding organizationId="org-1" preselectedUserId="p1" />, ADMIN);
    const next = () => user.click(screen.getByRole('button', { name: /Next/ }));
    await waitFor(() => expect(api.called(`GET ${ORG}/users/p1/direct-reports`)).toBe(true));
    await next();
    expect(await screen.findByText('Transfer to user')).toBeInTheDocument();
    await next();
    type('lastDay', '2026-12-31');
    await next();
    for (const row of [
      'DriveFilesTransfer to user', 'EmailForward to user', 'AccountSuspend on last day (not available yet)', 'Auto-replyYes', 'Mailbox delegationYes', 'Release the addressYes, with a group on the old address',
      'Calendardecline future meetings, transfer meetings they organise', 'Securityremove from all groups, revoke app access, sign out of all devices, reset the password', 'SignatureRemoved',
      'Not done by Heliosstop forwarding after a number of days, set an offboarding signature, remove from Shared Drives, revoke app passwords, wipe mobile devices, suspend on the last day, delete the account after a number of days, send notification email',
    ]) expect(container.textContent!.replace(/\s+/g, '')).toContain(row.replace(/\s+/g, ''));
    await user.click(container.querySelector('.step-footer button:last-child')!);

    await waitFor(() => expect(sent(api, `POST ${L}/offboard`)).toBeTruthy());
    expect(sent(api, `POST ${L}/offboard`)).toEqual({ person_id: 'p1', template_id: 't2', last_day: '2026-12-31' });
  });

  it('the offboarding wizard does not go on with a template that has a Vault hold and deletes the account now', async () => {
    const both = { ...OFFBOARDING, is_default: true, preserve_with_vault: true, delete_immediately: true };
    const api = fakeApi({ ...PEOPLE, [`GET ${ORG}/users/p1/direct-reports`]: ok([]), [`GET ${L}/offboarding-templates`]: page([both]) });
    const { user } = renderPage(<UserOffboarding organizationId="org-1" preselectedUserId="p1" />, ADMIN);
    const next = () => user.click(screen.getByRole('button', { name: /Next/ }));
    await waitFor(() => expect(api.called(`GET ${ORG}/users/p1/direct-reports`)).toBe(true));
    await next();
    await screen.findByText('Transfer to user');
    await next();
    expect(await screen.findByText(/A Vault hold and deleting the account now cannot be combined/)).toBeInTheDocument();
    expect(document.getElementById('lastDay')).toBeNull();
  });
});

describe('the dashboards show the figures the server sends', () => {
  const figure = async (label: string) => (await screen.findByText(label)).parentElement!.textContent;

  it('HR', async () => {
    fakeApi({
      [`GET ${L}/dashboard/metrics`]: ok({ pending_requests: 41, active_onboardings: 42, overdue_tasks_count: 43, my_tasks_count: 44, completed_this_month: 45, avg_onboarding_days: 46 }),
      [`GET ${L}/requests`]: page([]), [`GET ${L}/dashboard/active-onboardings`]: ok({ onboardings: [] }), [`GET ${L}/dashboard/attention`]: ok({ items: [] }),
    });
    const { container } = renderPage(<HRDashboard />, ADMIN);
    await screen.findByText('41');
    for (const [label, n] of [['Pending Requests', '41'], ['Active Onboardings', '42'], ['Overdue Tasks', '43'], ['My Tasks', '44']]) {
      expect(screen.getAllByText(label).some((e) => e.parentElement!.textContent!.includes(n))).toBe(true);
    }
    expect(container.textContent).toContain('45 completed this month');
    expect(container.textContent).toContain('46 avg. days');
  });

  it('manager', async () => {
    fakeApi({
      [`GET ${L}/dashboard/manager`]: ok({
        team_onboardings: { items: [{ id: 'r1', user_name: 'Zoe Park', email: 'z@example.com', start_date: '2027-01-04', status: 'approved', progress_percentage: 33 }], total: 1 },
        my_tasks: { items: [{ id: 'k1', title: 'Order laptop', status: 'pending', due_date: null }], total: 1 },
        upcoming_starts: [{ id: 'r2', user_name: 'Kim Roe', email: 'k@example.com', start_date: '2027-01-05' }],
        metrics: { team_onboardings_count: 51, my_pending_tasks_count: 50, my_in_progress_tasks_count: 2, overdue_tasks_count: 53, upcoming_starts_count: 54 },
      }),
    });
    renderPage(<ManagerDashboard onNavigate={() => {}} />, ADMIN);
    expect(await screen.findByText('Zoe Park')).toBeInTheDocument();
    expect(screen.getByText('Order laptop')).toBeInTheDocument();
    expect(screen.getByText('Kim Roe')).toBeInTheDocument();
    for (const n of ['51', '52', '53', '54']) expect(screen.getByText(n)).toBeInTheDocument();
  });

  it('analytics', async () => {
    fakeApi({ [`GET ${L}/dashboard/metrics`]: ok({ avg_onboarding_days: 61, completed_this_month: 62 }) });
    renderPage(<LifecycleAnalytics />, ADMIN);
    expect(await figure('Avg Onboarding Days')).toContain('61');
    expect(await figure('Onboardings This Month')).toContain('62');
  });
});

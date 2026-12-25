/**
 * The signature and open-tracking screens read the names the API sends and
 * send the names it reads. The replies here have the fields the server's
 * request tests list (backend signature-tracking-names.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { fakeApi, ok, page, renderPage } from '../../test/renderPage';
import AssignmentManager from './AssignmentManager';
import CampaignAnalytics from './CampaignAnalytics';
import DeploymentStatus from './DeploymentStatus';
import MergeFieldPicker from './MergeFieldPicker';
import TemplatePreview from './TemplatePreview';
import UserSignatureStatus from './UserSignatureStatus';
import { TrackingSettings } from '../settings/TrackingSettings';
import Signatures from '../../pages/Signatures';
import { EmailEngagementWidget } from '../widgets/EmailEngagementWidget';

const S = '/api/v1/signatures';
const permissions = ['admin:full'];
const bodyOf = (api: ReturnType<typeof fakeApi>, key: string) => api.calls.find((c) => c.key === key)?.body;

describe('tracking settings', () => {
  it('shows the stored settings and saves them under the names the API reads', async () => {
    const stored = { user_tracking_enabled: true, campaign_tracking_enabled: false, retention_days: 90, show_user_dashboard: true, exclude_bots: false };
    const api = fakeApi({
      'GET /api/v1/settings/tracking': ok(stored),
      'PUT /api/v1/settings/tracking': (call) => ok(call.body),
    });
    const { user, container } = renderPage(<TrackingSettings />, { permissions });
    await screen.findByText('User-level Tracking');
    const toggles = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    // User, campaign, dashboard, bots: the order on the screen.
    expect(toggles.map((t) => t.checked)).toEqual([true, false, true, false]);

    for (const toggle of toggles) fireEvent.click(toggle);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '30' } });
    await user.click(screen.getByRole('button', { name: /Save Settings/ }));
    expect(await screen.findByText('Settings saved successfully')).toBeInTheDocument();
    expect(bodyOf(api, 'PUT /api/v1/settings/tracking')).toEqual({
      user_tracking_enabled: false, campaign_tracking_enabled: true, retention_days: 30, show_user_dashboard: false, exclude_bots: true,
    });
  });
});

describe('engagement widget', () => {
  it('shows this week and the peak hour', async () => {
    const some = { opens: 7, unique: 3 };
    fakeApi({
      'GET /api/v1/tracking/my-stats': ok({
        today: some, this_week: { opens: 41, unique: 9 }, this_month: some, trend: { direction: 'stable', percentage: 0 },
        peak_hours: [{ hour: 9, day: 'Monday', avg_opens: 5 }], by_device: { desktop: 1, mobile: 0, tablet: 0 },
      }),
      'GET /api/v1/tracking/my-stats/daily': page([]),
    });
    renderPage(<EmailEngagementWidget />);
    expect(await screen.findByText('41')).toBeInTheDocument();
    expect(screen.getByText('Peak: Monday 9AM')).toBeInTheDocument();
  });
});

describe('template preview and merge fields', () => {
  it('previews for the chosen person and shows the plain text and the tracking note', async () => {
    const api = fakeApi({
      'GET /api/v1/organization/users': page([{ id: 'p1', email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee' }]),
      [`POST ${S}/templates/preview`]: ok({
        html: '<p>Pat</p>', plain_text: 'Pat in plain text', merge_fields_used: [], missing_fields: [],
        tracking_enabled: true, tracking_info: { message: 'Opens are counted', note: 'note' },
      }),
    });
    const { user, container } = renderPage(<TemplatePreview htmlContent="<p>{{first_name}}</p>" />, { permissions });
    await user.click(await screen.findByRole('button', { name: /Sample Data/ }));
    await user.click(await screen.findByRole('button', { name: /pat@example.test/ }));
    expect(await screen.findByText('Engagement tracking enabled')).toBeInTheDocument();
    expect(api.calls.filter((c) => c.method === 'POST').at(-1)?.body).toEqual({ html_content: '<p>{{first_name}}</p>', person_id: 'p1' });
    fireEvent.mouseEnter(container.querySelector('.tracking-info-trigger')!);
    expect(await screen.findByText('Opens are counted')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Plain Text' }));
    expect(await screen.findByText('Pat in plain text')).toBeInTheDocument();
  });

  it('lists the merge fields by their display name', async () => {
    fakeApi({ [`GET ${S}/merge-fields/list`]: page([{ key: 'first_name', display_name: 'Given name', description: 'x', category: 'Personal', example: 'Pat' }]) });
    renderPage(<MergeFieldPicker onSelect={() => {}} />);
    expect(await screen.findByText('Given name')).toBeInTheDocument();
  });
});

describe('assignments and deployment', () => {
  const A = `${S}/v2/assignments`;
  const rule = {
    id: 'a1', template_id: 't1', assignment_type: 'group', target_id: 'g1', target_value: null as string | null, priority: 20, is_active: false,
    template_name: 'Standard', target_name: 'Design team', affected_person_count: 12,
  };

  it('shows a rule, turns it on, and previews who a new one reaches', async () => {
    const api = fakeApi({
      [`GET ${A}`]: page([rule, { ...rule, id: 'a2', assignment_type: 'ou', is_active: true, target_name: null, target_value: '/Sales' }]),
      [`PUT ${A}/a1`]: ok({ ...rule, is_active: true }),
      [`POST ${A}/preview`]: ok({ people: [{ person_id: 'p1', email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', department: null }], count: 1 }),
    });
    const { user, container } = renderPage(<AssignmentManager templateId="t1" />, { permissions });
    expect(await screen.findByText('Design team')).toBeInTheDocument();
    expect(screen.getByText('/Sales')).toBeInTheDocument();
    expect(screen.getAllByText('12 users affected')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Active' })).toHaveLength(1);
    const first = container.querySelector<HTMLElement>('.assignment-item')!;
    expect(within(first).getByText('Static Groups')).toBeInTheDocument();
    await user.click(within(first).getByRole('button', { name: /Inactive/ }));
    expect(bodyOf(api, `PUT ${A}/a1`)).toEqual({ is_active: true });

    await user.click(await screen.findByRole('button', { name: /Add Assignment|New Assignment/ }));
    await user.click(await screen.findByRole('button', { name: /Organization Default/ }));
    await user.click(await screen.findByRole('button', { name: /Preview Affected Users/ }));
    expect(await screen.findByText('Pat Lee')).toBeInTheDocument();
  });

  it('shows the totals and what a deployment did', async () => {
    fakeApi({
      [`GET ${S}/sync/status`]: ok({
        organization_id: 'o', person_count: 20, synced: 11, pending: 4, failed: 1, error: 0, skipped: 1, no_assignment: 5, last_synced_at: '2026-12-01T12:00:00.000Z',
      }),
      [`POST ${S}/sync/deploy`]: ok({ person_count: 9, success_count: 6, failure_count: 2, skipped_count: 1 }),
    });
    const { user } = renderPage(<DeploymentStatus />, { permissions });
    expect(await screen.findByText('11 / 20 users synced')).toBeInTheDocument();
    expect(screen.getByText(/^Last sync:/)).not.toHaveTextContent('Never');
    expect(screen.getByText('No Assignment').previousElementSibling).toHaveTextContent('6');
    await user.click(screen.getByRole('button', { name: /Deploy Pending/ }));
    expect(await screen.findByText('Deployed: 6 synced, 2 failed, 1 skipped')).toBeInTheDocument();
  });

  it("shows one person's signature", async () => {
    fakeApi({
      [`GET ${A}/user/p1/effective`]: ok({ person_id: 'p1', organization_id: 'o', assignment_id: 'a1', template_id: 't1', source: 'group' }),
      [`GET ${S}/users/p1`]: ok({
        id: 's1', person_id: 'p1', current_template_id: 't1', template_name: 'Standard', sync_status: 'failed', sync_error: 'Template not found', sync_attempts: 3,
        last_synced_at: null, person_email: 'pat@example.test', person_name: 'Pat Lee',
      }),
    });
    renderPage(<UserSignatureStatus userId="p1" />, { permissions });
    expect(await screen.findByText('Standard')).toBeInTheDocument();
    expect(screen.getByText('Template not found')).toBeInTheDocument();
  });
});

describe('campaign analytics', () => {
  it('shows the campaign, its opens and the opens per day', async () => {
    const C = `${S}/campaigns/c1`;
    fakeApi({
      [`GET ${C}`]: ok({ id: 'c1', name: 'Winter', status: 'active', start_date: '2026-12-07T12:00:00.000Z', end_date: '2026-12-14T12:00:00.000Z', template_name: 'Standard' }),
      [`GET ${C}/stats`]: ok({ total_opens: 37, unique_opens: 21, unique_recipients: 2, top_performer_opens: 3 }),
      [`GET ${C}/opens-by-day`]: page([{ day: '2026-12-08', total_opens: 30, unique_opens: 15 }]),
      [`GET ${C}/geo-distribution`]: page([]),
    });
    const { container } = renderPage(<CampaignAnalytics campaignId="c1" />, { permissions });
    expect(await screen.findByText('Winter')).toBeInTheDocument();
    expect(screen.getByText('37')).toBeInTheDocument();
    expect(screen.getByText('21')).toBeInTheDocument();
    expect(container).toHaveTextContent('Dec 7, 2026');
    expect(container.querySelector('[title$=": 30 opens"]')).toHaveStyle({ height: '100%' });
    expect(container.querySelector('[title$=": 15 unique opens"]')).toHaveStyle({ height: '50%' });
  });
});

describe('the Signatures page', () => {
  it('lists a campaign as the API sends it, and a manual sync says what it did', async () => {
    fakeApi({
      [`GET ${S}/templates`]: page([]),
      [`GET ${S}/campaigns`]: page([{
        id: 'c1', name: 'Winter', status: 'active', template_id: 't1', template_name: 'Standard', assignment_count: 2, enrolled_person_count: 4,
        start_date: '2026-12-07T00:00:00.000Z', end_date: '2026-12-14T00:00:00.000Z',
      }]),
      [`GET ${S}/sync/status`]: ok({ person_count: 0, synced: 0, pending: 0, failed: 0, error: 0, skipped: 0, no_assignment: 0, last_synced_at: null }),
      [`POST ${S}/sync/deploy`]: ok({ person_count: 9, success_count: 6, failure_count: 2, skipped_count: 1 }),
    });
    const { user } = renderPage(<Signatures />, { permissions });
    expect(await screen.findByText(/Standard . 2 assignments/)).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: /Manual Sync/ })[0]);
    expect(await screen.findByText('Signature sync finished: 6 deployed, 2 failed, 1 skipped')).toBeInTheDocument();
  });
});

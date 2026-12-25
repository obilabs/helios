/**
 * The app register, drawn from a whole reply of GET app-access/summary: the
 * setting, the requests, the refused sign-ins, the decisions, when Google's log
 * was read, and the pages in Google each link opens.
 */
import { describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import { AppRegisterPanel } from './AppRegisterPanel';
import { fakeApi, ok, renderPage } from '../../test/renderPage';
import { formatDate } from './appRegisterText';

const SUMMARY = 'GET /api/v1/organization/security/app-access/summary';
const NOW = new Date().toISOString();
const LONG_AGO = '2026-01-05T12:00:00Z';
const at = (n: number) => `2026-11-${10 + n}T12:00:00Z`;

const unit = { org_unit: 'Example Org', scope: 'workspace', value: 'block', raw_value: "Don't Allow", is_default: false, changed_by: 'admin@example.test', changed_at: at(1) };
const decision = { client_id: 'c1', app_name: 'Example Meetings', org_unit: 'Sales', access: 'other', raw_value: 'Trusted', by: 'admin@example.test', at: at(2) };
const check = (status: string, error: string | null = null) => ({ status, last_success_at: null as string | null, last_attempt_at: null as string | null, error });

function summary(posture: object = {}, rest: object = {}, pull: object = {}) {
  return {
    posture: { status: 'block', root_confirmed: true, checked_from: at(0), by_org_unit: [unit], source: 'policy', read_at: at(3), policy_check: check('ok'), ...posture },
    requests: [] as object[], blocked_attempts: [] as object[], app_decisions: [] as object[],
    pull: { last_success_at: NOW, last_attempt_at: NOW, last_error: null as string | null, covered_from: at(0), truncated: false, ...pull },
    links: {
      google_settings: 'https://google.example.test/settings', pending_review: 'https://google.example.test/review', guide_id: 'guide-1',
      domain_wide_delegation: 'https://google.example.test/delegation', cloud_identity_api: 'https://google.example.test/api', policy_scope: 'the.policy.scope',
    },
    ...rest,
  };
}

const row = (text: string) => screen.getByText(text).closest('tr') as HTMLElement;
const cells = (text: string) => within(row(text)).getAllByRole('cell').map((cell) => cell.textContent);
const link = (name: RegExp) => screen.getByRole('link', { name }).getAttribute('href');

async function draw(data: object) {
  const api = fakeApi({ [SUMMARY]: ok(data), 'GET /api/v1/help/article/guide-1': ok({ title: 'The guide', content: 'Read me' }) });
  const view = renderPage(<AppRegisterPanel />, { permissions: ['security:read'] });
  await screen.findByText('Access requests');
  return { api, ...view };
}

describe('The app register', () => {
  it('says how the setting stands, who set it, and when it was read', async () => {
    await draw(summary());
    expect(screen.getByText('Only apps you approve can connect')).toBeInTheDocument();
    expect(screen.getByText(`Set to "Don't Allow" in Example Org by admin@example.test on ${formatDate(at(1))}. Read from Google's settings on ${formatDate(at(3))}.`)).toBeInTheDocument();
    expect(screen.getByText(`Read from Google's log ${formatDate(NOW)}`)).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('does not claim the whole workspace, and says how far back the log goes', async () => {
    await draw(summary({ root_confirmed: false }));
    expect(screen.getByText('Only approved apps in Example Org')).toBeInTheDocument();
  });

  it('says since when the log shows no change', async () => {
    await draw(summary({ status: 'not_confirmed', source: 'log', by_org_unit: [] }));
    expect(screen.getByText(new RegExp(`in Google's log since ${formatDate(at(0))}`))).toBeInTheDocument();
  });

  it('lists the requests, the refused sign-ins and the decisions', async () => {
    await draw(summary({}, {
      requests: [
        { client_id: 'c1', app_name: 'Asked App', requester: 'pat@example.test', requested_at: at(4), age_days: 3, scopes: ['a', 'b'], scope_risk: { a: 'HIGH' }, status: 'waiting', current: null },
        { client_id: 'c-unnamed', app_name: null, requester: 'sam@example.test', requested_at: at(5), age_days: 9, scopes: ['a', 'b'], scope_risk: null, status: 'decided', current: decision },
      ],
      blocked_attempts: [
        { client_id: 'c3', app_name: 'Refused App', person_email: 'kim@example.test', reason: 'SCOPE_BLOCK', count: 4, first_at: at(5), last_at: at(6) },
        { client_id: 'c-refused', app_name: null, person_email: 'lou@example.test', reason: 'SCOPE_BLOCK', count: 1, first_at: at(5), last_at: at(7) },
      ],
      app_decisions: [decision, { ...decision, client_id: 'c-decided', app_name: null, org_unit: null }],
    }));
    expect(cells('Asked App')).toEqual(['Asked App', 'pat@example.test', `${formatDate(at(4))} (3 days ago)`, '1 high', 'Waiting for a decision in Google']);
    expect(cells('c-unnamed')).toEqual(['c-unnamed', 'sam@example.test', formatDate(at(5)), '2 permissions', `Decided: Trusted in Sales by admin@example.test, ${formatDate(at(2))}`]);
    expect(cells('Refused App')).toEqual(['Refused App', 'kim@example.test', 'App not approved (workspace setting)', '4', formatDate(at(6))]);
    expect(cells('c-refused').slice(0, 2)).toEqual(['c-refused', 'lou@example.test']);
    expect(cells('Example Meetings')).toEqual(['Example Meetings', 'Trusted', 'Sales', 'admin@example.test', formatDate(at(2))]);
    expect(cells('c-decided').slice(0, 3)).toEqual(['c-decided', 'Trusted', '']);
  });

  it('keeps rows apart that differ in one field only', async () => {
    const said = vi.spyOn(console, 'error');
    const request = { client_id: 'c1', app_name: 'A', requester: 'pat@example.test', requested_at: at(4), age_days: 3, scopes: [], scope_risk: null, status: 'waiting', current: null };
    const attempt = { client_id: 'c1', app_name: 'A', person_email: 'kim@example.test', reason: 'SCOPE_BLOCK', count: 4, first_at: at(5), last_at: at(6) };
    await draw(summary({}, {
      requests: [request, { ...request, client_id: 'c2' }],
      blocked_attempts: [attempt, { ...attempt, client_id: 'c2' }, { ...attempt, person_email: 'lou@example.test' }],
      app_decisions: [decision, { ...decision, client_id: 'c2' }, { ...decision, org_unit: 'Finance' }],
    }));
    // React says so when two rows of a list have the same key.
    expect(said).not.toHaveBeenCalled();
    said.mockRestore();
  });

  it('says when the last read of the log failed, and what Google said', async () => {
    await draw(summary({ status: 'not_checked' }, {}, { last_success_at: at(6), last_attempt_at: at(7), last_error: 'refused by Google' }));
    expect(screen.getByText("Helios could not read Google's admin log: refused by Google")).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(`The last read of Google's log failed (${formatDate(at(7))}): refused by Google.`);
  });

  it('a success after an old failure is not a failure', async () => {
    await draw(summary({}, {}, { last_success_at: NOW, last_attempt_at: at(1), last_error: 'an old one' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('says when nothing was read yet, and when the read is old', async () => {
    const first = await draw(summary({ status: 'not_checked' }, {}, { last_success_at: null, last_attempt_at: NOW, last_error: 'never worked' }));
    expect(screen.getAllByText("Not read from Google's log yet.")).toHaveLength(4);
    expect(screen.getByRole('status')).toHaveTextContent('never worked');
    first.unmount();
    await draw(summary({}, {}, { last_success_at: LONG_AGO, last_attempt_at: LONG_AGO }));
    expect(screen.getByRole('status')).toHaveTextContent('has not been read for over a day');
  });

  it('links each page in Google, and opens the guide', async () => {
    const { user } = await draw(summary({ policy_check: check('scope_missing') }));
    expect(link(/Open Google's setting/)).toBe('https://google.example.test/settings');
    expect(link(/Review in Google/)).toBe('https://google.example.test/review');
    expect(link(/Open domain-wide delegation/)).toBe('https://google.example.test/delegation');
    expect(screen.getByText('the.policy.scope')).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`The register shows the last read, from ${formatDate(at(3))}`))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Read the guide/ }));
    expect(await screen.findByText('Read me')).toBeInTheDocument();
  });

  it('says what to fix when the setting itself could not be read', async () => {
    const first = await draw(summary({ policy_check: check('api_disabled') }));
    expect(link(/Open the Cloud Identity API/)).toBe('https://google.example.test/api');
    first.unmount();
    await draw(summary({ policy_check: check('error', 'try later') }));
    expect(screen.getByText(/Google said: try later\./)).toBeInTheDocument();
  });
});

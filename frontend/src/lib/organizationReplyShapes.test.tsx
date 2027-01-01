/**
 * One of each reply of the organization's people routes, written as the
 * screens' own types: the type check (it covers `.test.tsx` files) holds the
 * field names, and each is passed on as it came. The names the server sends:
 * backend organization-area-names.test.ts.
 */
import { expect, it } from 'vitest';
import { waitFor } from '@testing-library/react';
import { useUserStatusCounts } from '../hooks/queries/useUsers';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';
import {
  changeUserStatus, loadEmailSettings, loadUserStats, reassignReports, removeGoogleLicense,
  type EmailSettings, type ReassignOutcome, type StatusChange, type UserStats,
} from './userActions';

const U = '/api/v1/organization/users';
const status: StatusChange = { person_id: 'p1', status: 'active', is_active: true, reassigned: null, platforms: [], cancelled_offboardings: ['a1'], offboarding_cancelled: true, planned_offboardings: [{ id: 'a2', scheduled_for: '2031-01-01T09:00:00.000Z' }] };
const settings: EmailSettings = {
  person_id: 'p1', email: 'pat@example.com', delegates: [{ email: 'd@example.com', verification_status: 'accepted' }], delegate_count: 1, max_delegates: 25,
};
const moved: ReassignOutcome = { total_reports: 2, reassigned_count: 2, results: [], message: 'Done' };
const stats: UserStats = { total: 3, by_role: { owner: 1 } };

it('replies are passed on as they came', async () => {
  fakeApi({
    [`PATCH ${U}/p1/status`]: ok(status), [`GET ${U}/p1/email-settings`]: ok(settings), [`POST ${U}/p1/reassign-reports`]: ok(moved), [`GET ${U}/stats`]: ok(stats),
  });
  expect(await changeUserStatus('p1', 'active')).toEqual(status);
  expect(await loadEmailSettings('p1')).toEqual(settings);
  expect(await reassignReports('p1', { mode: 'all_to_one', target_manager_id: 'p2' })).toEqual(moved);
  expect(await loadUserStats()).toEqual(stats);
});

it('taking a Google licence away names it in the query', async () => {
  const api = fakeApi({ [`DELETE ${U}/p1/google-license`]: ok({}) });
  await removeGoogleLicense('p1', { sku_id: 's1', product_id: 'g1' });
  expect(api.calls.map((c) => c.url)).toEqual([expect.stringMatching(/\/google-license\?sku_id=s1&product_id=g1$/)]);
});

it('the counts above the people list ask for the people the list shows', async () => {
  const api = fakeApi({ [`GET ${U}`]: page([]), [`GET ${U}/details`]: page([]), [`GET ${U}/google-only`]: page([]) });
  function Counts() {
    useUserStatusCounts('staff');
    return null;
  }
  renderPage(<Counts />, { permissions: ['people:read'] });
  await waitFor(() => expect(api.called(`GET ${U}/details`)).toBe(true));
  const asked = api.calls.filter((c) => c.key === `GET ${U}` || c.key === `GET ${U}/details`);
  expect(asked.map((c) => new URL(c.url, 'http://x').searchParams.get('include_deleted'))).toEqual(asked.map(() => null));
});

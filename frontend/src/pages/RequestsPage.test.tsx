import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { RequestsPage } from './RequestsPage';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const REQUESTS = 'GET /api/v1/lifecycle/requests';
const COUNTS = 'GET /api/v1/lifecycle/requests/counts';
const request = {
  id: 'req-1', organization_id: 'org-1', request_type: 'onboard', status: 'completed',
  email: 'pat@example.com', first_name: 'Pat', last_name: 'Doe',
  reports_to_id: 'p-sam', reports_to_name: 'Sam Lee',
  tasks_total: 0, tasks_completed: 0, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
};
const counts = { pending: 0, approved: 0, rejected: 0, in_progress: 0, completed: 1, cancelled: 0 };

describe('Requests', () => {
  it('shows who the new person will report to from reports_to_name', async () => {
    fakeApi({
      [REQUESTS]: page([request]),
      [COUNTS]: ok(counts),
      'GET /api/v1/lifecycle/tasks': page([]),
    });
    const { user } = renderPage(<RequestsPage />, { permissions: ['lifecycle:read', 'lifecycle:write'] });

    const row = (await screen.findByText('Pat Doe')).closest('tr') as HTMLElement;
    await user.click(within(row).getByRole('button'));
    const managerLabel = await screen.findByText('Manager', { selector: 'label' });
    expect(managerLabel.parentElement?.textContent).toContain('Sam Lee');
  });

  it('sends the chosen manager as reports_to_id', async () => {
    const api = fakeApi({
      [REQUESTS]: page([]),
      [COUNTS]: ok(counts),
      'GET /api/v1/organization/departments': page([]),
      'GET /api/v1/organization/users': page([{ id: 'p-sam', first_name: 'Sam', last_name: 'Lee', email: 'sam@example.com' }]),
      'GET /api/v1/lifecycle/onboarding-templates': page([]),
      'POST /api/v1/lifecycle/requests': ok({ ...request, status: 'pending' }, 201),
    });
    const { user } = renderPage(<RequestsPage />, { permissions: ['lifecycle:read', 'lifecycle:write'] });

    await user.click(await screen.findByRole('button', { name: /New Request/ }));
    const dialog = (await screen.findByRole('heading', { name: 'New Request' })).closest('div.bg-white') as HTMLElement;
    const [first, last] = within(dialog).getAllByRole('textbox');
    await user.type(first, 'Pat');
    await user.type(last, 'Doe');
    await user.type(within(dialog).getByPlaceholderText('will.be.created@company.com'), 'pat@example.com');
    const managerSelect = (await within(dialog).findByRole('option', { name: 'Sam Lee' })).closest('select') as HTMLSelectElement;
    await user.selectOptions(managerSelect, 'p-sam');
    await user.click(within(dialog).getByRole('button', { name: 'Create Request' }));

    await waitFor(() => expect(api.called('POST /api/v1/lifecycle/requests')).toBe(true));
    const post = api.calls.find((c) => c.key === 'POST /api/v1/lifecycle/requests');
    expect(post?.body).toMatchObject({ first_name: 'Pat', last_name: 'Doe', email: 'pat@example.com', reports_to_id: 'p-sam' });
    expect(post?.body).not.toHaveProperty('manager_id'); // vocabulary-allow: the old name, not sent
  });
});

/**
 * The Audit Logs page, drawn: every filter reaches the list and the export
 * under the name the server reads.
 */
import { expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import AuditLogs from './AuditLogs';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const LIST = 'GET /api/v1/organization/audit-logs';
const EXPORT = `${LIST}/export`;

it('sends the filters it shows, to the list and to the export', async () => {
  const api = fakeApi({ [LIST]: page([]), [EXPORT]: ok([]) });
  // The download itself is the browser's; jsdom has neither of these.
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
  const { user, container } = renderPage(<AuditLogs />, { permissions: ['admin:full'] });

  await user.selectOptions(await screen.findByDisplayValue('All Sources'), 'provider');
  await user.type(screen.getByPlaceholderText('Filter by provider...'), 'Desk');
  await user.type(screen.getByPlaceholderText('Filter by technician...'), 'Nia');
  await user.type(screen.getByPlaceholderText('Filter by ticket...'), 'T-1');
  const [start, end] = Array.from(container.querySelectorAll('input[type="datetime-local"]'));
  fireEvent.change(start, { target: { value: '2026-12-01T08:00' } });
  fireEvent.change(end, { target: { value: '2026-12-02T09:30' } });

  const filters = {
    actor_type: 'provider', provider_name: 'Desk', technician: 'Nia', ticket_reference: 'T-1',
    start_date: '2026-12-01T08:00', end_date: '2026-12-02T09:30',
  };
  const lastQuery = (key: string) =>
    Object.fromEntries(new URL(api.calls.filter((call) => call.key === key).at(-1)!.url, 'http://localhost').searchParams);
  await vi.waitFor(() => expect(lastQuery(LIST)).toEqual({ ...filters, limit: '50' }));

  const button = screen.getByRole('button', { name: 'Export CSV' });
  await vi.waitFor(() => expect(button).toBeEnabled());
  await user.click(button);
  await vi.waitFor(() => expect(api.called(EXPORT)).toBe(true));
  expect(lastQuery(EXPORT)).toEqual(filters);
});

/**
 * Bulk Operations against the snake_case fields the bulk routes take and send,
 * and the Socket.IO messages of a running operation. The page, its API service
 * and its socket service are the real ones; `fetch` and socket.io's client are
 * the stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import { fakeApi, ok, page, refuse, renderPage, type FakeRoute } from '../test/renderPage';

const wire = vi.hoisted(() => ({
  refuse: false,
  handlers: {} as Record<string, (data?: unknown) => void>,
  sent: [] as Array<{ event: string; data: unknown }>,
}));
vi.mock('socket.io-client', () => ({
  io: () => {
    const socket = {
      connected: false,
      on: (event: string, run: (data?: unknown) => void) => { wire.handlers[event] = run; return socket; },
      off: () => socket,
      once: (event: string, run: (data?: unknown) => void) => { wire.handlers[event] = run; return socket; },
      emit: (event: string, data: unknown) => { wire.sent.push({ event, data }); return socket; },
      disconnect: () => { socket.connected = false; },
    };
    queueMicrotask(() => {
      // The page gives up on the socket after five refusals.
      if (wire.refuse) return Array.from({ length: 5 }).forEach(() => wire.handlers.connect_error?.(new Error('refused')));
      socket.connected = true;
      return wire.handlers.connect?.();
    });
    return socket;
  },
}));

const { BulkOperations } = await import('./BulkOperations');

const ID = '40000000-0000-4000-8000-000000000001';
const ROWS = [{ email: 'pat@example.test', first_name: 'Pat', organizational_unit: '/Ops' }, { email: 'lee@example.test', first_name: 'Lee', organizational_unit: '/Ops' }];
const OPERATION = {
  id: ID, organization_id: 'org-1', operation_type: 'user_update', operation_name: 'December moves', status: 'completed',
  total_items: 9, processed_items: 8, success_count: 6, failure_count: 2, created_at: '2026-12-01T12:00:00.000Z',
};
const TEMPLATE = { id: 't-1', name: 'Starters', description: null, operation_type: 'user_create', template_data: ROWS, created_at: '2026-12-02T12:00:00.000Z' };
const UPLOADED = { valid: true, rows: ROWS, errors: [], meta: { total_rows: 5, valid_rows: 2, error_rows: 3 }, headers: ['email'] };
const PROGRESS = { bulk_operation_id: ID, organization_id: 'org-1', status: 'processing', total_items: 6, processed_items: 4, success_count: 3, failure_count: 1, progress: 57 };

const open = (routes: Record<string, FakeRoute> = {}, history: unknown[] = [], templates: unknown[] = []) => {
  const api = fakeApi({
    'GET /api/v1/bulk/history': page(history), 'GET /api/v1/bulk/templates': page(templates),
    'POST /api/v1/bulk/upload': ok(UPLOADED), 'POST /api/v1/bulk/execute': ok({ bulk_operation_id: ID, status: 'pending', total_items: 7 }),
    ...routes,
  });
  return { api, ...renderPage(<BulkOperations organizationId="org-1" />, { permissions: ['admin:full'] }) };
};
type Opened = ReturnType<typeof open>;
const bodyOf = (opened: Opened, key: string) => opened.api.calls.find((call) => call.key === key)!.body;
const validate = async ({ user }: Opened) => {
  await user.upload(document.querySelector<HTMLInputElement>('#csv-upload')!, new File(['email\n'], 'people.csv', { type: 'text/csv' }));
  await user.click(screen.getByRole('button', { name: 'Validate CSV' }));
};
const execute = async ({ user }: Opened) => {
  await user.click(await screen.findByRole('button', { name: 'Execute Operation' }));
  await user.click(await screen.findByRole('button', { name: 'Execute' }));
};
/** The figure beside a label in the progress card. */
const stat = (label: string) => screen.getByText(label, { selector: '.stat-label' }).nextElementSibling!.textContent;
const figures = () => ['Status', 'Progress', 'Processed', 'Success', 'Failed'].map(stat);
const message = (event: string, data: unknown) => act(async () => { wire.handlers[event](data); });

beforeEach(() => {
  wire.refuse = false;
  wire.sent = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('Bulk Operations', () => {
  it('lists recent operations: name or type, date and counts', async () => {
    open({}, [OPERATION, { ...OPERATION, id: 'op-2', operation_name: null, operation_type: 'user_suspend' }]);
    const named = (await screen.findByText('December moves')).closest<HTMLElement>('.history-item')!;
    expect(named).toHaveTextContent(new Date(OPERATION.created_at).toLocaleString());
    expect(named).toHaveTextContent('9 items6 success2 failed');
    expect(screen.getByText('user_suspend')).toBeInTheDocument();
  });

  it('uploads the file with its operation_type and says how many rows are valid', async () => {
    const opened = open();
    await validate(opened);
    expect(await screen.findByText(/CSV validated\. 2 rows are valid/)).toBeInTheDocument();
    const form = bodyOf(opened, 'POST /api/v1/bulk/upload') as FormData;
    expect([...form.keys()].sort()).toEqual(['file', 'operation_type']);
    expect(form.get('operation_type')).toBe('user_update');
  });

  it('shows the refusal of a file with an old column', async () => {
    const opened = open({ 'POST /api/v1/bulk/upload': refuse(400, 'validation_failed', 'firstName is no longer accepted; use first_name.') });
    await validate(opened);
    expect(await screen.findByText(/firstName is no longer accepted; use first_name\./)).toBeInTheDocument();
  });

  it('shows a problem in a row with its column', async () => {
    const opened = open({ 'POST /api/v1/bulk/upload': ok({ ...UPLOADED, valid: false, rows: [], errors: [{ row: 2, column: 'person_email', message: 'person_email is required' }] }) });
    await validate(opened);
    expect((await screen.findByText('person_email is required')).closest('.error-item')).toHaveTextContent('Row 2person_emailperson_email is required');
  });

  it('saves a template, lists it, and loads its type and rows', async () => {
    const opened = open({ 'POST /api/v1/bulk/templates': ok(TEMPLATE), 'GET /api/v1/bulk/templates/t-1': ok(TEMPLATE) }, [], [TEMPLATE]);
    const { user } = opened;
    await validate(opened);
    await user.click(await screen.findByRole('button', { name: 'Save as Template' }));
    await user.type(screen.getByPlaceholderText('e.g., New Hire Onboarding'), 'Starters');
    await user.click(screen.getByRole('button', { name: 'Save Template' }));
    await waitFor(() => expect(opened.api.called('POST /api/v1/bulk/templates')).toBe(true));
    expect(bodyOf(opened, 'POST /api/v1/bulk/templates')).toEqual({ name: 'Starters', description: '', operation_type: 'user_update', template_data: ROWS });
  });

  it('a saved template shows its type and date, and loading it runs its own operation', async () => {
    const opened = open({ 'GET /api/v1/bulk/templates/t-1': ok(TEMPLATE) }, [], [TEMPLATE]);
    const { user } = opened;
    await user.click(screen.getByRole('button', { name: 'Load Template' }));
    const card = (await screen.findByRole('heading', { name: 'Starters' })).closest<HTMLElement>('.template-card')!;
    expect(card).toHaveTextContent('user_create');
    expect(card).toHaveTextContent(new Date(TEMPLATE.created_at).toLocaleDateString());
    await user.click(within(card).getByRole('button', { name: 'Load Template' }));
    expect(await screen.findByText('2 rows ready to import')).toBeInTheDocument();
    expect(screen.getAllByRole('combobox')[0]).toHaveValue('user_create');
    await execute(opened);
    await waitFor(() => expect(opened.api.called('POST /api/v1/bulk/execute')).toBe(true));
    expect(bodyOf(opened, 'POST /api/v1/bulk/execute')).toEqual({
      operation_type: 'user_create', items: ROWS, operation_name: `user_create - ${new Date().toLocaleDateString()}`,
    });
  });

  it('follows a running operation over the socket to its end', async () => {
    const opened = open();
    await screen.findByText('Real-time');
    await validate(opened);
    await execute(opened);
    await waitFor(() => expect(wire.sent).toEqual([{ event: 'bulk:subscribe', data: { operation_id: ID } }]));
    expect(figures()).toEqual(['pending', '0%', '0 / 7', '0', '0']);
    await message('bulk:progress', { ...PROGRESS, bulk_operation_id: 'another', processed_items: 1 });
    expect(stat('Processed')).toBe('0 / 7');
    await message('bulk:progress', PROGRESS);
    expect(figures()).toEqual(['processing', '57%', '4 / 6', '3', '1']);
    await message('bulk:completed', { ...PROGRESS, status: 'completed', total_items: 8, processed_items: 8, success_count: 6, failure_count: 2, progress: 100 });
    expect(figures()).toEqual(['completed', '100%', '8 / 8', '6', '2']);
    expect(await screen.findByText('Bulk operation completed successfully!')).toBeInTheDocument();
    expect(wire.sent.at(-1)).toEqual({ event: 'bulk:unsubscribe', data: { operation_id: ID } });
  });

  it('stops following the operation when the page is left', async () => {
    const opened = open();
    await screen.findByText('Real-time');
    await validate(opened);
    await execute(opened);
    await waitFor(() => expect(wire.sent).toHaveLength(1));
    opened.unmount();
    expect(wire.sent.at(-1)).toEqual({ event: 'bulk:unsubscribe', data: { operation_id: ID } });
  });

  it('shows a run that failed, with its reason and counts', async () => {
    const opened = open();
    await screen.findByText('Real-time');
    await validate(opened);
    await execute(opened);
    await waitFor(() => expect(wire.sent).toHaveLength(1));
    await message('bulk:failed', { ...PROGRESS, status: 'failed', error: 'Stopped' });
    expect(figures()).toEqual(['failed', '57%', '4 / 6', '3', '1']);
    expect(await screen.findByText(/Bulk operation failed: Stopped/)).toBeInTheDocument();
    expect(wire.sent.at(-1)).toEqual({ event: 'bulk:unsubscribe', data: { operation_id: ID } });
  });

  it('the calls no button makes yet send the new names too', async () => {
    const { bulkOperationsService } = await import('../services/bulk-operations.service');
    const { bulkOperationsSocket } = await import('../services/bulk-operations-socket.service');
    const opened = open({ 'POST /api/v1/bulk/preview': ok({}), 'PUT /api/v1/bulk/templates/t-1': ok(TEMPLATE) });
    await screen.findByText('Real-time');
    await bulkOperationsService.previewOperation('user_update', ROWS);
    expect(bodyOf(opened, 'POST /api/v1/bulk/preview')).toEqual({ operation_type: 'user_update', items: ROWS });
    await bulkOperationsService.updateTemplate('t-1', { template_data: ROWS });
    expect(bodyOf(opened, 'PUT /api/v1/bulk/templates/t-1')).toEqual({ template_data: ROWS });
    bulkOperationsSocket.requestStatus(ID);
    expect(wire.sent).toEqual([{ event: 'bulk:status', data: { operation_id: ID } }]);
  });

  it('asks for the status instead when there is no socket', async () => {
    wire.refuse = true;
    const opened = open({ [`GET /api/v1/bulk/status/${ID}`]: ok({ ...OPERATION, progress: 88 }) });
    await screen.findByText('Polling');
    await validate(opened);
    await execute(opened);
    expect(await screen.findByText('8 / 9')).toBeInTheDocument();
    expect(figures()).toEqual(['completed', '88%', '8 / 9', '6', '2']);
    expect(wire.sent).toEqual([]);
  });
});

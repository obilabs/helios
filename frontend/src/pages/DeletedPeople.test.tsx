import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import DeletedPeople from './DeletedPeople';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const LIST = 'GET /api/v1/organization/deleted-people';
const ONE = '/api/v1/organization/deleted-people/p-1';
const google = { source: 'google_workspace', email: 'ann@corp.test', state: 'suspended', last_seen_at: '2026-12-01T12:00:00Z' };
const microsoft = { source: 'microsoft_365', email: 'ann@corp.test', state: 'deleted', last_seen_at: null };
const ann = {
  id: 'p-1', person_type: 'staff', first_name: 'Ann', last_name: 'Test', email: 'ann@corp.test', deleted_at: '2026-12-02T12:00:00Z',
  deleted_reason: 'Left', deleted_by_name: 'Olive Owner', hold: null as unknown, linked_accounts: [google, microsoft],
};
const details = (extra: object = {}, erase: object = {}) => ok({
  ...ann, preferred_name: null, job_title_name: 'Engineer', department: null, location: null, employment_type_name: null, work_phone: null, mobile_phone: null,
  employee_id: null, start_date: null, end_date: null, created_at: '2026-01-02T12:00:00Z', manager_name: null, last_snapshot_at: null, recordings: 0, notices: [],
  erase: { allowed: true, confirm_with: 'ann@corp.test', accounts_left: [google], ...erase }, ...extra,
});
const entry = (id: string, action: string) => ({ id, action, outcome: 'success', actor_name: 'Olive Owner', target_id: 'p-1', target_name: 'ann@corp.test', created_at: '2026-12-02T12:00:00Z' });
const admin = { permissions: ['admin:full'] };

async function open(routes: Parameters<typeof fakeApi>[0]) {
  const api = fakeApi({ [LIST]: page([ann]), [`GET ${ONE}`]: details(), [`GET ${ONE}/logs`]: page([entry('e-1', 'person.delete')]), ...routes });
  const { user } = renderPage(<DeletedPeople />, admin);
  await user.click(await screen.findByRole('button', { name: /Ann Test/ }));
  const dialog = within(await screen.findByRole('dialog'));
  await dialog.findByText(/person\.delete|could not be loaded/);
  return { api, user, dialog };
}

describe('Deleted people', () => {
  it('lists them, searches on the server, and shows more', async () => {
    const api = fakeApi({
      [LIST]: (call) => (call.url.includes('search=zed') ? page([]) : call.url.includes('cursor=c2')
        ? page([{ ...ann, id: 'p-2', first_name: 'Bob', hold: { reason: 'x', held_at: '2026-12-03T12:00:00Z', held_by_name: null } }]) : page([ann], 'c2')),
    });
    const { user } = renderPage(<DeletedPeople />, admin);
    expect(await screen.findByText('Ann Test')).toBeInTheDocument();
    expect(screen.getByText('Google Workspace: suspended, not deleted; Microsoft 365: deleted there')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Bob Test')).toBeInTheDocument();
    expect(screen.getByText('On hold')).toBeInTheDocument();
    await user.type(screen.getByRole('searchbox'), 'zed');
    expect(await screen.findByText('No deleted person has this name or address.')).toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });

  it('says when nobody is deleted, and says so when the list cannot be read', async () => {
    fakeApi({ [LIST]: page([]) });
    const first = renderPage(<DeletedPeople />, admin);
    expect(await screen.findByText('Nobody is deleted.')).toBeInTheDocument();
    first.unmount();
    fakeApi({ [LIST]: refuse(500, 'internal_error', 'Failed to list deleted people') });
    renderPage(<DeletedPeople />, admin);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to list deleted people');
    expect(screen.queryByText('Nobody is deleted.')).toBeNull();
  });

  it('erases only after the address is typed, and says first which account is not deleted', async () => {
    const { api, user, dialog } = await open({ [`POST ${ONE}/erase`]: ok({ id: 'p-1', erased_at: '2026-12-31T12:00:00Z', files_left: 0 }) });
    await user.click(dialog.getByRole('button', { name: 'Erase permanently' }));
    const warning = await dialog.findByRole('alert');
    expect(warning).toHaveTextContent('Helios does not know their account to be deleted at Google Workspace.');
    expect(warning).toHaveTextContent('the next sync adds them to Helios again, as a new person');
    expect(warning).not.toHaveTextContent('Microsoft');
    const button = dialog.getByRole('button', { name: 'Erase permanently' });
    expect(button).toBeDisabled();
    await user.type(dialog.getByRole('textbox'), 'ann@corp');
    expect(button).toBeDisabled();
    await user.type(dialog.getByRole('textbox'), '.test');
    await user.click(button);
    expect(await screen.findByText('Ann Test was erased.')).toBeInTheDocument();
    expect(api.calls.find((c) => c.method === 'POST')?.body).toEqual({ confirm: 'ann@corp.test', linked_accounts: 'leave' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a refused erase stays open with the reason; files left in storage are said', async () => {
    const answers = [refuse(409, 'action_running', 'A scheduled action for this person is being carried out.'), ok({ id: 'p-1', erased_at: '2026-12-31T12:00:00Z', files_left: 2 })];
    const { api, user, dialog } = await open({ [`GET ${ONE}`]: details({}, { accounts_left: [] }), [`POST ${ONE}/erase`]: () => answers.shift()! });
    await user.click(dialog.getByRole('button', { name: 'Erase permanently' }));
    expect(dialog.queryByRole('alert')).toBeNull();
    await user.type(dialog.getByRole('textbox'), 'ann@corp.test');
    await user.click(dialog.getByRole('button', { name: 'Erase permanently' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('being carried out');
    await user.click(dialog.getByRole('button', { name: 'Erase permanently' }));
    expect(await screen.findByText(/Storage has not removed 2 of their files yet/)).toBeInTheDocument();
    expect(api.calls.find((c) => c.method === 'POST')?.body).toEqual({ confirm: 'ann@corp.test' });
  });

  it('keeps someone with a reason; on hold they cannot be erased until it is taken off', async () => {
    let hold: unknown = null;
    const { api, user, dialog } = await open({
      [`GET ${ONE}`]: () => details({ hold }),
      [`PUT ${ONE}/hold`]: () => { hold = { reason: 'An open claim', held_at: '2026-12-31T12:00:00Z', held_by_name: 'Olive Owner' }; return ok({ ...ann, hold }); },
      [`DELETE ${ONE}/hold`]: () => { hold = null; return { status: 204 }; },
    });
    await user.click(dialog.getByRole('button', { name: 'Keep' }));
    expect(dialog.getByRole('button', { name: 'Keep this person' })).toBeDisabled();
    await user.type(dialog.getByRole('textbox'), 'An open claim');
    await user.click(dialog.getByRole('button', { name: 'Keep this person' }));
    expect(await dialog.findByText(/An open claim/)).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Erase permanently' })).toBeNull();
    expect(api.calls.find((c) => c.method === 'PUT')?.body).toEqual({ reason: 'An open claim' });
    await user.click(dialog.getByRole('button', { name: 'Take off hold' }));
    expect(await dialog.findByRole('button', { name: 'Erase permanently' })).toBeInTheDocument();
  });

  it('an administrator who is not an owner can restore, not erase or keep', async () => {
    const { api, user, dialog } = await open({ [`GET ${ONE}`]: details({}, { allowed: false }), 'PATCH /api/v1/organization/users/p-1/restore': ok({ id: 'p-1' }) });
    expect(dialog.queryByRole('button', { name: 'Erase permanently' })).toBeNull();
    expect(dialog.queryByRole('button', { name: 'Keep' })).toBeNull();
    expect(dialog.getByText('An owner can keep or erase them.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Restore' }));
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(api.called('PATCH /api/v1/organization/users/p-1/restore')).toBe(true));
    expect(await screen.findByText('Ann Test was restored.')).toBeInTheDocument();
  });

  it('a log that cannot be read says so', async () => {
    const { dialog } = await open({ [`GET ${ONE}/logs`]: refuse(500, 'internal_error', 'The log could not be loaded.') });
    expect(dialog.queryByText('The audit log has no entries about them.')).toBeNull();
  });
});

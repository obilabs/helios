/**
 * Changing a person's email address in their panel: what happens to their
 * Google Workspace and Microsoft 365 accounts is shown before anything is
 * saved, and what happened to each is shown after.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { UserSlideOut } from './UserSlideOut';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const ORG = '/api/v1/organization';
const PLAIN = { id: 'p1', email: 'pat@example.com', firstName: 'Pat', lastName: 'Lee', role: 'user', isActive: true, platforms: ['local'] };
const LINKED = { ...PLAIN, googleWorkspaceId: '123', microsoft365Id: '11111111-1111-4111-8111-111111111111' };
const NEW = 'pat.new@example.com';
const PUT_EMAIL = `PUT ${ORG}/users/p1/email`;
const PUT_PERSON = `PUT ${ORG}/users/p1`;

const refused = (status: number, code: string, message: string, details?: object) => ({ status, body: { error: { code, message, details } } });
const CONFIRM = [{ source: 'google_workspace', external_id: '123', names: ['email'], old_emails: [PLAIN.email], new_email: NEW }];
const question = (google = 'Google keeps the old one as an alias.', more: object = {}) => refused(409, 'account_confirmation_required', 'This changes more than Helios.', {
  old_email: PLAIN.email, new_email: NEW, confirm_field: 'confirm_email_change', confirm_email_change: CONFIRM,
  accounts: [
    { source: 'google_workspace', will_change: true, message: google },
    { source: 'microsoft_365', will_change: false, message: 'The Microsoft 365 account stays as it is.' },
  ],
  helios_sign_in: { email: NEW, changes: true, message: 'They sign in to Helios with the new address.' }, warning: null, ...more,
});
/** What is asked when only Microsoft is left, as the server asks it: an account would still change. */
const LEFT = [{ source: 'microsoft_365', external_id: LINKED.microsoft365Id, names: ['sign_in_name', 'email'], old_emails: [PLAIN.email], new_email: NEW }];
const microsoftLeft = () => question(undefined, {
  confirm_email_change: LEFT,
  accounts: [
    { source: 'google_workspace', will_change: false, message: `The Google Workspace account has ${NEW} already.` },
    { source: 'microsoft_365', will_change: true, message: 'The Microsoft 365 account changes.' },
  ],
});
/** Answers the question a retry opens; its buttons have to work. */
async function answerQuestion(view: Awaited<ReturnType<typeof open>>, button: string) {
  const dialog = await screen.findByRole('alertdialog', { name: 'Change the email address in Microsoft 365 too?' });
  expect(within(dialog).getByText('The Microsoft 365 account changes.')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
  expect(within(dialog).getByRole('button', { name: 'Change the address' })).toBeEnabled();
  await view.user.click(within(dialog).getByRole('button', { name: button }));
}
const account = (source: string, outcome: string, message: string) => ({ source, outcome, message });
const done = (...accounts: object[]) => ok({ person_id: 'p1', email: NEW, old_email: PLAIN.email, accounts, helios_sign_in: null, message: `The address in Helios is ${NEW} now.` });

beforeEach(() => localStorage.clear());

/** The panel in edit mode. `replies`: what each PUT of the address answers, in turn. */
async function open(person: typeof PLAIN, replies: object[], more: Record<string, unknown> = {}, permissions = ['admin:full']) {
  const queue = [...replies];
  const api = fakeApi({
    [`GET ${ORG}/sync-settings`]: ok({}), 'GET /api/v1/microsoft/status': ok({ is_configured: false }),
    [`GET ${ORG}/users/p1/details`]: ok({ id: 'p1', email_change_unfinished: [] }),
    // What the edit form offers to choose from.
    [`GET ${ORG}/users`]: page([]), [`GET ${ORG}/users/details`]: page([]), 'GET /api/v1/google-workspace/org-units/org-1': ok([]),
    [`GET ${ORG}/departments`]: page([]), [`GET ${ORG}/departments/details`]: page([]),
    [PUT_EMAIL]: () => queue.shift() ?? refused(500, 'internal_error', 'asked too often'),
    [PUT_PERSON]: ok({ id: 'p1' }),
    ...more,
  } as Parameters<typeof fakeApi>[0]);
  const onUserUpdated = vi.fn();
  const view = renderPage(<UserSlideOut user={person} organizationId="org-1" onClose={() => undefined} onUserUpdated={onUserUpdated} />, { permissions });
  const puts = () => api.calls.filter((c) => c.method === 'PUT').map((c) => [c.url.endsWith('/email') ? 'email' : 'person', c.body]);
  return { ...view, puts, onUserUpdated, edit: async () => { await view.user.click(await screen.findByRole('button', { name: 'Edit User' })); } };
}

async function save(view: Awaited<ReturnType<typeof open>>, email = NEW, firstName?: string) {
  await view.edit();
  const input = screen.getByLabelText('Email');
  await view.user.clear(input);
  await view.user.type(input, email);
  if (firstName) {
    const first = screen.getByDisplayValue('Pat');
    await view.user.clear(first);
    await view.user.type(first, firstName);
  }
  await view.user.click(screen.getByRole('button', { name: 'Save' }));
}

describe('changing the email address', () => {
  it('shows what changes in each account, and sends back exactly what was shown', async () => {
    const view = await open(LINKED, [question(), done(account('google_workspace', 'changed', 'Google changed the address.'), account('microsoft_365', 'stays', 'Left as it is.'))]);
    await save(view, NEW, 'Patricia');
    const dialog = await screen.findByRole('alertdialog', { name: 'Change the email address in Google Workspace too?' });
    expect(within(dialog).getByText('Google keeps the old one as an alias.')).toBeInTheDocument();
    expect(within(dialog).getByText('The Microsoft 365 account stays as it is.')).toBeInTheDocument();
    expect(within(dialog).getByText('They sign in to Helios with the new address.')).toBeInTheDocument();
    expect(view.puts()).toEqual([['email', { email: NEW }]]);

    await view.user.click(within(dialog).getByRole('button', { name: 'Change the address' }));
    const result = await screen.findByRole('alertdialog', { name: 'The email address was changed' });
    expect(within(result).getByText('Google Workspace: Changed')).toBeInTheDocument();
    expect(within(result).getByText('Microsoft 365: Left as it is')).toBeInTheDocument();
    expect(within(result).queryByRole('button', { name: 'Try again' })).toBeNull();
    await waitFor(() => expect(view.puts()).toEqual([
      ['email', { email: NEW }], ['email', { email: NEW, confirm_email_change: CONFIRM }], ['person', { first_name: 'Patricia' }],
    ]));
  });

  it('cancelled: nothing is saved, and the form stays open', async () => {
    const view = await open(LINKED, [question()]);
    await save(view, NEW, 'Patricia');
    await view.user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Save' })).toBeEnabled();
    expect(screen.getByLabelText('Email')).toHaveValue(NEW);
    expect(view.puts()).toEqual([['email', { email: NEW }]]);
    expect(view.onUserUpdated).not.toHaveBeenCalled();
  });

  it('asks again when something changed since', async () => {
    const view = await open(LINKED, [question(), question('The account is another one now.'), done(account('google_workspace', 'changed', 'Done.'))]);
    await save(view);
    await view.user.click(await screen.findByRole('button', { name: 'Change the address' }));
    expect(await screen.findByText('The account is another one now.')).toBeInTheDocument();
    expect(screen.getByText(/Something changed since you were asked/)).toBeInTheDocument();
    await view.user.click(screen.getByRole('button', { name: 'Change the address' }));
    expect(await screen.findByRole('alertdialog', { name: 'The email address was changed' })).toBeInTheDocument();
  });

  it('changed in part: says which account was not, and finishes it with Try again', async () => {
    const part = refused(502, 'partially_applied', 'Partly.', {
      person_id: 'p1', email: NEW, new_email: NEW,
      accounts: [account('google_workspace', 'changed', 'Google changed it.'), account('microsoft_365', 'not_changed', 'Microsoft refused the change: no rights.')],
    });
    const view = await open(LINKED, [question(), part, microsoftLeft(), done(account('google_workspace', 'already_there', 'Has it.'), account('microsoft_365', 'changed', 'Microsoft changed it.'))]);
    await save(view);
    await view.user.click(await screen.findByRole('button', { name: 'Change the address' }));
    const result = await screen.findByRole('alertdialog', { name: 'The email address was changed in part' });
    expect(within(result).getByText('Microsoft 365: Not changed')).toBeInTheDocument();
    expect(within(result).getByText('Microsoft refused the change: no rights.')).toBeInTheDocument();
    await view.user.click(within(result).getByRole('button', { name: 'Try again' }));
    await answerQuestion(view, 'Change the address');
    expect(await screen.findByText('Microsoft 365: Changed')).toBeInTheDocument();
    expect(view.puts().slice(2)).toEqual([['email', { email: NEW }], ['email', { email: NEW, confirm_email_change: LEFT }]]);
  });

  it('Try again, then Cancel: nothing more is asked for', async () => {
    const part = refused(502, 'partially_applied', 'Partly.', {
      person_id: 'p1', email: NEW, new_email: NEW,
      accounts: [account('google_workspace', 'changed', 'Google changed it.'), account('microsoft_365', 'unknown', 'Microsoft did not confirm the change.')],
    });
    const view = await open(LINKED, [question(), part, microsoftLeft()]);
    await save(view);
    await view.user.click(await screen.findByRole('button', { name: 'Change the address' }));
    await view.user.click(await screen.findByRole('button', { name: 'Try again' }));
    await answerQuestion(view, 'Cancel');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(view.puts()).toHaveLength(3);
  });

  it('says when an address of the accounts is another person\'s', async () => {
    const view = await open(LINKED, [question(undefined, { warning: 'One of the addresses is another person\'s in Helios.' })]);
    await save(view);
    expect(within(await screen.findByRole('alertdialog')).getByText('One of the addresses is another person\'s in Helios.')).toBeInTheDocument();
  });

  it('refused by the leading account: says Helios keeps the old address, and saves nothing else', async () => {
    const view = await open(LINKED, [question(), refused(409, 'vendor_refused', 'Refused.', {
      person_id: 'p1', email: PLAIN.email, new_email: NEW,
      accounts: [account('google_workspace', 'not_changed', 'Google refused.'), account('microsoft_365', 'not_tried', 'Not tried.')],
    })]);
    await save(view, NEW, 'Patricia');
    await view.user.click(await screen.findByRole('button', { name: 'Change the address' }));
    const result = await screen.findByRole('alertdialog', { name: 'The email address in Helios was not changed' });
    expect(within(result).getByText(`The address in Helios is still ${PLAIN.email}.`)).toBeInTheDocument();
    expect(within(result).getByText('Microsoft 365: Not tried')).toBeInTheDocument();
    expect(view.puts().map(([what]) => what)).toEqual(['email', 'email']);
  });

  it('no answer to a confirmed change: says it is not known', async () => {
    const view = await open(LINKED, [question(), { status: 504, body: 'gateway' }]);
    await save(view);
    await view.user.click(await screen.findByRole('button', { name: 'Change the address' }));
    expect(await screen.findByText(/it is not known what was changed/)).toBeInTheDocument();
  });

  it('an address someone else has: the reason, and the form stays open', async () => {
    const view = await open(LINKED, [refused(409, 'email_held', 'It belongs to Sam in Helios. Nothing was changed.', { held_by: {} })]);
    await save(view, NEW, 'Patricia');
    expect(await screen.findByText('It belongs to Sam in Helios. Nothing was changed.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    expect(view.puts()).toEqual([['email', { email: NEW }]]);
  });

  it('the address changed but the rest was not saved', async () => {
    const view = await open(LINKED, [question(), done(account('google_workspace', 'changed', 'Done.'))],
      { [PUT_PERSON]: refused(400, 'invalid_request', 'No such field.') });
    await save(view, NEW, 'Patricia');
    await view.user.click(await screen.findByRole('button', { name: 'Change the address' }));
    expect(await screen.findByText('The email address was changed, but the rest was not saved: No such field.')).toBeInTheDocument();
    expect(view.onUserUpdated).toHaveBeenCalled();
  });

  it('a person without an account: saved without a question', async () => {
    const view = await open(PLAIN, [done()]);
    await save(view);
    expect(await screen.findByText(`The address in Helios is ${NEW} now.`)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(view.puts()).toEqual([['email', { email: NEW }]]);
  });

  it('an unchanged address is not sent', async () => {
    const view = await open(LINKED, []);
    await save(view, 'PAT@example.com', 'Patricia');
    await waitFor(() => expect(view.puts()).toEqual([['person', { first_name: 'Patricia' }]]));
  });

  it('a linked person\'s address is not offered without accounts:write', async () => {
    const view = await open(LINKED, [], {}, ['people:write']);
    await view.edit();
    expect(screen.queryByRole('textbox', { name: 'Email' })).toBeNull();
    expect(document.getElementById('person-email')).toHaveTextContent(PLAIN.email);
  });

  it('offers to finish a change that was made in part, until it is finished', async () => {
    let left = [{ source: 'microsoft_365', old_emails: [PLAIN.email] }, { source: 'helios', old_emails: [PLAIN.email] }];
    const view = await open({ ...LINKED, email: NEW }, [microsoftLeft(), done(account('microsoft_365', 'changed', 'Microsoft changed it.'))],
      { [`GET ${ORG}/users/p1/details`]: () => ok({ id: 'p1', email_change_unfinished: left }) });
    expect(await screen.findByText(new RegExp(`The Microsoft 365 account still has ${PLAIN.email}`))).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`They still sign in to Helios with ${PLAIN.email}`))).toBeInTheDocument();
    await view.user.click(screen.getByRole('button', { name: 'Finish the change' }));
    left = [];
    await answerQuestion(view, 'Change the address');
    expect(await screen.findByText('Microsoft 365: Changed')).toBeInTheDocument();
    // The person in the list is the same as before.
    await waitFor(() => expect(screen.queryByText(/still has/)).toBeNull());
    expect(view.puts()).toEqual([['email', { email: NEW }], ['email', { email: NEW, confirm_email_change: LEFT }]]);
    expect(view.onUserUpdated).toHaveBeenCalled();
  });

  it('says so when it cannot check for an unfinished change', async () => {
    await open(LINKED, [], { [`GET ${ORG}/users/p1/details`]: refused(500, 'internal_error', 'no') });
    expect(await screen.findByText(/could not check whether an earlier change/)).toBeInTheDocument();
  });
});

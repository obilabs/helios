/** Restoring a person: what is asked first, and how it went at each provider. */
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { RestorePersonDialog } from './RestorePersonDialog';
import { fakeApi, ok, renderPage } from '../test/renderPage';

const PATCH = 'PATCH /api/v1/organization/users/p1/restore';
const DETAILS = 'GET /api/v1/organization/users/p1/details';
const person = { id: 'p1', email: 'pat@example.com' };
const notice = (provider: string, outcome: string, message: string) =>
  ({ action: 'restore', code: `${provider}_${outcome}`, provider, outcome, message, created_at: '2026-12-01T12:00:00Z' });
const refused = (code: string, message: string, details?: object) => ({ status: 409, body: { error: { code, message, details } } });

describe('the restore dialog', () => {
  it('says so when the result at the providers could not be loaded', async () => {
    fakeApi({ [PATCH]: ok({ id: 'p1' }), [DETAILS]: { status: 500, body: { error: { code: 'internal_error', message: 'no' } } } });
    const { user } = renderPage(<RestorePersonDialog person={person} hasAccounts onClose={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/could not load how it went/);
  });

  it('shows each provider apart, and closes as restored', async () => {
    const api = fakeApi({ [PATCH]: ok({ id: 'p1' }), [DETAILS]: ok({ id: 'p1', notices: [
      notice('google_workspace', 'restored', 'Google is back.'), notice('microsoft_365', 'not_possible', 'The permission is missing.')] }) });
    const [onRestored, onClose] = [vi.fn(), vi.fn()];
    const { user } = renderPage(<RestorePersonDialog person={person} hasAccounts onRestored={onRestored} onClose={onClose} />);
    expect(screen.getByText(/comes back suspended/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('Google Workspace: Restored')).toBeInTheDocument();
    expect(screen.getByText('Microsoft 365: Not possible')).toBeInTheDocument();
    expect(screen.getByText('The permission is missing.')).toBeInTheDocument();
    expect(onRestored).toHaveBeenCalledTimes(1);
    expect(api.calls.find((c) => c.key === PATCH)?.body).toBeNull();
    await user.click(screen.getByRole('button', { name: 'OK' }));
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it.each([
    ['Make a new Google account', 'new_account'], ['Restore without a Google account', 'without'],
  ])('Google has the account no more: asks again, and "%s" is sent', async (button, choice) => {
    let asked = 0;
    const api = fakeApi({
      [PATCH]: () => (asked++ ? ok({ id: 'p1' }) : refused('new_google_account_needed', 'It is a new account, not a restore.', { choices: ['new_account', 'without'] })),
      [DETAILS]: ok({ id: 'p1', notices: [notice('google_workspace', 'new_account', 'Made again.')] }),
    });
    const { user } = renderPage(<RestorePersonDialog person={person} hasAccounts onClose={() => undefined} />);
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('It is a new account, not a restore.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    await user.click(screen.getByRole('button', { name: button }));
    expect(await screen.findByText('Google Workspace: New account, not a restore')).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === PATCH).map((c) => c.body)).toEqual([null, { if_google_gone: choice }]);
  });

  it('another Google account has the address: it can be linked, and the result does not call it a restore', async () => {
    let asked = 0;
    const api = fakeApi({
      [PATCH]: () => (asked++ ? ok({ id: 'p1' }) : refused('google_address_taken', 'Another Google account has it (Pat Two).', { choices: ['link_existing', 'without'] })),
      [DETAILS]: ok({ id: 'p1', notices: [notice('google_workspace', 'linked_existing', 'Linked now.')] }),
    });
    const { user } = renderPage(<RestorePersonDialog person={person} hasAccounts onClose={() => undefined} />);
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('Another Google account has it (Pat Two).')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore without a Google account' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Link the other Google account' }));
    expect(await screen.findByText('Google Workspace: Another account linked, not a restore')).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === PATCH).map((c) => c.body)).toEqual([null, { if_google_gone: 'link_existing' }]);
  });

  it('a refusal stays on screen, and nothing is said to be restored', async () => {
    fakeApi({ [PATCH]: refused('google_refused', 'Google Workspace rejected the restore.') });
    const [onRestored, onClose] = [vi.fn(), vi.fn()];
    const { user } = renderPage(<RestorePersonDialog person={person} hasAccounts={false} onRestored={onRestored} onClose={onClose} />);
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Google Workspace rejected the restore.');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(false));
    expect(onRestored).not.toHaveBeenCalled();
  });
});

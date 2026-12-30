/** Email Delegations: what adding and removing a delegate send, and the list the page draws. */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import Delegations from './Delegations';
import { fakeApi, ok, refuse, renderPage } from '../test/renderPage';

const PATH = '/api/v1/organization/delegations';
const LIST = { delegations: [{ mailbox: 'todd@example.com', delegates: [{ email: 'dee@example.com', verification_status: 'accepted' }] }], mailboxes_checked: 4, errors: [] };

describe('Email Delegations', () => {
  it('adding and removing a delegate name the mailbox and the delegate, and show without reading the list again', async () => {
    const added = { mailbox: 'ann.live@example.com', delegate_email: 'bo.live@example.com' };
    const api = fakeApi({ [`GET ${PATH}`]: ok(LIST), [`POST ${PATH}`]: ok(added), [`DELETE ${PATH}`]: ok({}) });
    const { user } = renderPage(<Delegations />, { permissions: ['admin:full'] });
    expect(await screen.findByText('1 mailbox with delegates, of 4 checked')).toBeInTheDocument();
    expect(screen.getByText('accepted')).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/^Mailbox/), ' ann@example.com ');
    await user.type(screen.getByPlaceholderText(/^Delegate email/), 'bo@example.com');
    await user.click(screen.getByRole('button', { name: 'Add delegate' }));
    // At the addresses Helios answered; Gmail's status is not known before the list is read again.
    expect(await screen.findByText('2 mailboxes with delegates, of 4 checked')).toBeInTheDocument();
    expect(screen.getByText('ann.live@example.com')).toBeInTheDocument();
    expect(screen.getByText('bo.live@example.com')).toBeInTheDocument();
    expect(screen.getAllByText('accepted')).toHaveLength(1);
    await user.click(screen.getAllByTitle('Remove delegate')[0]);
    const buttons = await screen.findAllByRole('button', { name: /^Remove/ });
    await user.click(buttons[buttons.length - 1]);

    await expect.poll(() => api.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.body])).toEqual([
      ['POST', { mailbox: 'ann@example.com', delegate_email: 'bo@example.com' }],
      ['DELETE', { mailbox: 'todd@example.com', delegate_email: 'dee@example.com' }],
    ]);
    expect(await screen.findByText('1 mailbox with delegates, of 4 checked')).toBeInTheDocument();
    expect(screen.queryByText('dee@example.com')).not.toBeInTheDocument();
    expect(api.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  it('a refused change leaves the list as it was and says why', async () => {
    fakeApi({ [`GET ${PATH}`]: ok(LIST), [`POST ${PATH}`]: refuse(409, 'delegate_suspended', 'The delegate is suspended.') });
    const { user } = renderPage(<Delegations />, { permissions: ['admin:full'] });
    await screen.findByText('todd@example.com');
    await user.type(screen.getByPlaceholderText(/^Mailbox/), 'ann@example.com');
    await user.type(screen.getByPlaceholderText(/^Delegate email/), 'bo@example.com');
    await user.click(screen.getByRole('button', { name: 'Add delegate' }));
    expect(await screen.findByText('The delegate is suspended.')).toBeInTheDocument();
    expect(screen.getByText('1 mailbox with delegates, of 4 checked')).toBeInTheDocument();
  });

  it('the mailboxes that could not be checked are counted and named', async () => {
    const errors = [{ mailbox: 'ann@example.com', error: 'You cannot see the mail settings of this person.' }];
    fakeApi({ [`GET ${PATH}`]: ok({ delegations: [], mailboxes_checked: 3, errors }) });
    renderPage(<Delegations />, { permissions: ['admin:full'] });
    expect(await screen.findByText('1 mailbox could not be checked')).toBeInTheDocument();
    expect(screen.getByText('ann@example.com: You cannot see the mail settings of this person.')).toBeInTheDocument();
    expect(screen.getByText(/^No delegates on the 3 mailboxes that could be checked/)).toBeInTheDocument();
  });

  it('when none could be checked, or there is none, or the list was not read, it does not say there are no delegates', async () => {
    const errors = [{ mailbox: 'ann@example.com', error: 'The delegates could not be read.' }];
    fakeApi({ [`GET ${PATH}`]: ok({ delegations: [], mailboxes_checked: 0, errors }) });
    const all = renderPage(<Delegations />, { permissions: ['admin:full'] });
    expect(await screen.findByText('No mailbox could be checked, so it is not known which have delegates.')).toBeInTheDocument();
    expect(screen.queryByText(/No delegates/)).not.toBeInTheDocument();
    all.unmount();

    fakeApi({ [`GET ${PATH}`]: ok({ delegations: [], mailboxes_checked: 0, errors: [] }) });
    const none = renderPage(<Delegations />, { permissions: ['admin:full'] });
    expect(await screen.findByText(/^There is no mailbox to check/)).toBeInTheDocument();
    none.unmount();

    fakeApi({ [`GET ${PATH}`]: refuse(502, 'upstream_error', 'Helios could not read the accounts.') });
    const failed = renderPage(<Delegations />, { permissions: ['admin:full'] });
    expect(await screen.findByText('Helios could not read the accounts.')).toBeInTheDocument();
    expect(failed.container.querySelector('.deleg-empty')).toBeNull();
  });
});

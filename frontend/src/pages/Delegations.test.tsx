/** Email Delegations: what adding and removing a delegate send, and the list the page draws. */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import Delegations from './Delegations';
import { fakeApi, ok, renderPage } from '../test/renderPage';

const PATH = '/api/v1/organization/delegations';
const LIST = { delegations: [{ mailbox: 'todd@example.com', delegates: [{ email: 'dee@example.com', verification_status: 'accepted' }] }], mailboxes_checked: 4, errors: [] };

describe('Email Delegations', () => {
  it('adding and removing a delegate name the mailbox and the delegate', async () => {
    const api = fakeApi({ [`GET ${PATH}`]: ok(LIST), [`POST ${PATH}`]: ok({}), [`DELETE ${PATH}`]: ok({}) });
    const { user } = renderPage(<Delegations />, { permissions: ['admin:full'] });
    expect(await screen.findByText('1 mailbox with delegates, of 4 checked')).toBeInTheDocument();
    expect(screen.getByText('accepted')).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/^Mailbox/), ' ann@example.com ');
    await user.type(screen.getByPlaceholderText(/^Delegate email/), 'bo@example.com');
    await user.click(screen.getByRole('button', { name: 'Add delegate' }));
    await user.click(await screen.findByTitle('Remove delegate'));
    const buttons = await screen.findAllByRole('button', { name: /^Remove/ });
    await user.click(buttons[buttons.length - 1]);

    await expect.poll(() => api.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.body])).toEqual([
      ['POST', { mailbox: 'ann@example.com', delegate_email: 'bo@example.com' }],
      ['DELETE', { mailbox: 'todd@example.com', delegate_email: 'dee@example.com' }],
    ]);
  });

  it('the mailboxes that could not be checked are counted and named', async () => {
    const errors = [{ mailbox: 'ann@example.com', error: 'You cannot see the mail settings of this person.' }];
    fakeApi({ [`GET ${PATH}`]: ok({ delegations: [], mailboxes_checked: 3, errors }) });
    renderPage(<Delegations />, { permissions: ['admin:full'] });
    expect(await screen.findByText('1 mailbox could not be checked')).toBeInTheDocument();
    expect(screen.getByText('ann@example.com: You cannot see the mail settings of this person.')).toBeInTheDocument();
    expect(screen.getByText(/checked 3/)).toBeInTheDocument();
  });
});

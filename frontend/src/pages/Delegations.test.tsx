/** Email Delegations: what adding and removing a delegate send, and the list the page draws. */
import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import Delegations from './Delegations';
import * as settings from '../lib/organizationSettings';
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
    // Whether the mailbox was among those checked is not known, so it is counted apart.
    expect(await screen.findByText('1 mailbox with delegates, of 4 checked; 1 more added here')).toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toMatch(/^\s*bo\.live@example\.com was added as a delegate on ann\.live@example\.com\.$/);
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
    expect(await screen.findByText('0 mailboxes with delegates, of 4 checked; 1 more added here')).toBeInTheDocument();
    expect(screen.queryByText('dee@example.com')).not.toBeInTheDocument();
    expect(api.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });

  const fill = async (user: ReturnType<typeof renderPage>['user'], mailbox: string, delegate: string) => {
    await user.type(screen.getByPlaceholderText(/^Mailbox/), mailbox);
    await user.type(screen.getByPlaceholderText(/^Delegate email/), delegate);
    await user.click(screen.getByRole('button', { name: 'Add delegate' }));
  };

  it('added after the list could not be read: the page says that it was, and that the list was not', async () => {
    let list = refuse(502, 'upstream_error', 'Helios could not read the accounts.');
    fakeApi({ [`GET ${PATH}`]: () => list, [`POST ${PATH}`]: ok({ mailbox: 'ann@example.com', delegate_email: 'bo@example.com' }) });
    const { user } = renderPage(<Delegations />, { permissions: ['admin:full'] });
    await screen.findByText('Helios could not read the accounts.');
    await fill(user, 'ann@example.com', 'bo@example.com');
    expect(await screen.findByText(/^bo@example\.com was added as a delegate on ann@example\.com\. The list has not been read: Refresh tries again\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/with delegates/)).not.toBeInTheDocument();
    list = ok(LIST);
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('1 mailbox with delegates, of 4 checked')).toBeInTheDocument();
  });

  it('a delegate removed and added again on a listed mailbox is counted with those checked', async () => {
    fakeApi({ [`GET ${PATH}`]: ok(LIST), [`POST ${PATH}`]: ok({ mailbox: 'todd@example.com', delegate_email: 'bo@example.com' }), [`DELETE ${PATH}`]: ok({}) });
    const { user } = renderPage(<Delegations />, { permissions: ['admin:full'] });
    await user.click(await screen.findByTitle('Remove delegate'));
    const buttons = await screen.findAllByRole('button', { name: /^Remove/ });
    await user.click(buttons[buttons.length - 1]);
    expect((await screen.findByRole('status')).textContent).toMatch(/dee@example\.com was removed as a delegate on todd@example\.com\./);
    await fill(user, 'todd@example.com', 'bo@example.com');
    expect(await screen.findByText('1 mailbox with delegates, of 4 checked')).toBeInTheDocument();
  });

  it.each(['add', 'remove'])('what was done is no longer said once the next change starts (%s)', async (next) => {
    fakeApi({ [`GET ${PATH}`]: ok(LIST), [`POST ${PATH}`]: ok({ mailbox: 'ann@example.com', delegate_email: 'bo@example.com' }), [`DELETE ${PATH}`]: ok({}) });
    const { user } = renderPage(<Delegations />, { permissions: ['admin:full'] });
    await screen.findByText('todd@example.com');
    await fill(user, 'ann@example.com', 'bo@example.com');
    await screen.findByText(/^bo@example\.com was added/);

    // The next change has begun and is not answered yet.
    let answer: () => void = () => undefined;
    const held = new Promise<void>((done) => { answer = done; });
    const send = globalThis.fetch;
    vi.stubGlobal('fetch', async (...request: Parameters<typeof fetch>) => { await held; return send(...request); });
    if (next === 'add') await fill(user, 'ann@example.com', 'bo@example.com');
    else {
      await user.click(screen.getAllByTitle('Remove delegate')[0]);
      const buttons = await screen.findAllByRole('button', { name: /^Remove/ });
      await user.click(buttons[buttons.length - 1]);
    }
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    answer();
    expect((await screen.findByRole('status')).textContent).toMatch(next === 'add' ? /bo@example\.com was added/ : /dee@example\.com was removed/);
  });

  it('a change made while the list is being read: it is read once more', async () => {
    let reads = 0;
    let answer: () => void = () => undefined;
    const held = new Promise<void>((done) => { answer = done; });
    fakeApi({ [`POST ${PATH}`]: ok({ mailbox: 'ann@example.com', delegate_email: 'bo@example.com' }) });
    const api = vi.spyOn(settings, 'loadDelegations').mockImplementation(async () => { if (++reads === 1) await held; return LIST; });
    const { user } = renderPage(<Delegations />, { permissions: ['admin:full'] });
    await fill(user, 'ann@example.com', 'bo@example.com');
    await screen.findByRole('status');
    answer();
    expect(await screen.findByText('1 mailbox with delegates, of 4 checked')).toBeInTheDocument();
    expect(reads).toBe(2);
    api.mockRestore();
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

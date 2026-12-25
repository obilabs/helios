/**
 * Mail Search, drawn: whether it may run, what a search sends and shows, moving
 * copies to Trash and back, and the recent searches.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { EmailSecurity } from './EmailSecurity';
import { fakeApi, ok, page, renderPage } from '../test/renderPage';

const BASE = '/api/v1/email-security';
const STATUS = `GET ${BASE}/status`;
const HISTORY = `GET ${BASE}/searches`;
const SEARCH = `POST ${BASE}/searches`;
const READY = ok({ connected: true, scope_granted: true, scope: 'mail.scope' });

const job = (over: object = {}) => ({
  id: 'j1', created_at: '2026-12-01T12:00:00Z', created_by_email: 'ada@example.test', search_by: 'sender', search_value: 'bad@example.test',
  date_from: null, date_to: null, status: 'completed', mailboxes_searched: 12, mailboxes_failed: 0, match_count: 2, truncated: false, error_message: null, ...over,
});
const copy = (id: string, over: object = {}) => ({
  id, mailbox: `${id}@example.test`, gmail_message_id: 'g', rfc822_message_id: '<m1@example.test>', sender: 'bad@example.test', subject: 'Invoice',
  message_date: 'Mon, 1 Dec 2026', state: 'found', last_error: null, trashed_at: null, restored_at: null, ...over,
});

describe('Mail Search', () => {
  it('sends the search, groups the copies, and moves them to Trash and back', async () => {
    let trashed = false;
    const api = fakeApi({
      [STATUS]: READY, [HISTORY]: page([]),
      [SEARCH]: ok({ job: job(), matches: [copy('a'), copy('b')] }),
      [`${SEARCH}/j1/trash`]: () => { trashed = true; return ok({ moved: 1, failed: [{}], job: job(), matches: [copy('a', { state: 'trashed' }), copy('b', { last_error: 'Google was busy' })] }); },
      [`${SEARCH}/j1/restore`]: () => ok({ moved: 1, failed: [], job: job(), matches: [copy('a', { state: 'restored' }), copy('b')] }),
    });
    const { user } = renderPage(<EmailSecurity />, { permissions: ['admin:full'] });

    await screen.findByText('Mail Search');
    await user.selectOptions(screen.getByLabelText('Search by'), 'Message ID');
    expect(screen.getByPlaceholderText('<abc123@mail.example.com>')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Message-ID header'), '<m1@example.test>');
    fireEvent.change(screen.getByLabelText('From (optional)'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('To (optional)'), { target: { value: '2026-12-02' } });
    await user.click(screen.getByRole('button', { name: /Search$/ }));
    expect(await screen.findByText('Searched 12 mailboxes. Found 2 copies.')).toBeInTheDocument();
    expect(api.calls.find((call) => call.key === SEARCH)?.body).toEqual({
      search_by: 'message_id', value: '<m1@example.test>', date_from: '2026-12-01', date_to: '2026-12-02',
    });
    expect(screen.getAllByRole('heading', { name: 'Invoice' })).toHaveLength(1);
    expect(screen.getByText('bad@example.test · Mon, 1 Dec 2026')).toBeInTheDocument();

    await user.click(screen.getByLabelText('Select every copy of Invoice'));
    await user.click(screen.getByRole('button', { name: /Move 2 to Trash/ }));
    await user.type(within(screen.getByRole('dialog')).getByRole('textbox'), 'phishing');
    await user.click(screen.getByRole('button', { name: 'Move to Trash' }));
    expect(await screen.findByText('Last move failed: Google was busy')).toBeInTheDocument();
    expect(trashed).toBe(true);
    expect(api.calls.find((call) => call.key === `${SEARCH}/j1/trash`)?.body).toEqual({ match_ids: ['a', 'b'], reason: 'phishing' });

    await user.click(screen.getByLabelText('Select the copy in a@example.test'));
    await user.click(screen.getByRole('button', { name: /Move 1 back/ }));
    await user.type(within(screen.getByRole('dialog')).getByRole('textbox'), 'not phishing');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Move back' }));
    expect(await screen.findByText('Moved back')).toBeInTheDocument();
    expect(api.calls.find((call) => call.key === `${SEARCH}/j1/restore`)?.body).toEqual({ match_ids: ['a'], reason: 'not phishing' });
  });

  it('a search by sender without dates sends none', async () => {
    const api = fakeApi({ [STATUS]: READY, [HISTORY]: page([]), [SEARCH]: ok({ job: job({ match_count: 0, mailboxes_searched: 1 }), matches: [] }) });
    const { user } = renderPage(<EmailSecurity />, { permissions: ['admin:full'] });

    await user.type(await screen.findByLabelText('Sender address or domain'), 'bad@example.test');
    await user.click(screen.getByRole('button', { name: /Search$/ }));
    expect(await screen.findByText('Searched 1 mailbox. No copies found.')).toBeInTheDocument();
    expect(api.calls.find((call) => call.key === SEARCH)?.body).toEqual({ search_by: 'sender', value: 'bad@example.test', date_from: null, date_to: null });
  });

  it('lists the recent searches and opens one, with the mailboxes it could not search', async () => {
    fakeApi({
      [STATUS]: READY,
      [HISTORY]: page([
        job(), job({ id: 'j2', search_by: 'message_id', search_value: '<x@example.test>', match_count: 1, status: 'partial', created_by_email: 'kim@example.test' }),
        job({ id: 'j3', search_by: 'subject', search_value: 'Invoice', match_count: 5 }),
      ]),
      [`${HISTORY}/j2`]: ok({ job: job({ id: 'j2', status: 'partial', mailboxes_failed: 3 }), matches: [] }),
      [`${HISTORY}/j3`]: ok({ job: job({ id: 'j3', status: 'failed', error_message: 'Google refused' }), matches: [] }),
      [`${HISTORY}/j1`]: ok({ job: job({ status: 'partial', mailboxes_failed: 1 }), matches: [] }),
    });
    const { user } = renderPage(<EmailSecurity />, { permissions: ['admin:full'] });

    const list = await screen.findByRole('region', { name: 'Recent searches' });
    const when = new Date('2026-12-01T12:00:00Z').toLocaleString();
    const lines = within(list).getAllByRole('button');
    expect(lines.map((line) => [...line.children].map((part) => part.textContent))).toEqual([
      [when, 'Sender: bad@example.test', '2 copies', 'ada@example.test'],
      [when, 'Message ID: <x@example.test>', '1 copy (incomplete)', 'kim@example.test'],
      [when, 'Subject: Invoice', '5 copies', 'ada@example.test'],
    ]);
    await user.click(lines[1]);
    expect(await screen.findByText(/3 mailboxes could not be searched/)).toBeInTheDocument();
    await user.click(lines[0]);
    expect(await screen.findByText(/1 mailbox could not be searched/)).toBeInTheDocument();
    await user.click(lines[2]);
    expect(await screen.findByText('The search failed: Google refused')).toBeInTheDocument();
  });

  it('says when the permission is missing, and when it could not be checked', async () => {
    fakeApi({ [STATUS]: ok({ connected: true, scope_granted: false, scope: 'mail.scope' }), [HISTORY]: page([]) });
    const first = renderPage(<EmailSecurity />, { permissions: ['admin:full'] });
    expect(await screen.findByText(/its Google permission is not granted/)).toBeInTheDocument();
    first.unmount();
    fakeApi({ [STATUS]: ok({ connected: true, scope_granted: null, scope: 'mail.scope' }), [HISTORY]: page([]) });
    renderPage(<EmailSecurity />, { permissions: ['admin:full'] });
    expect(await screen.findByText(/could not check the Mail Search permission/)).toBeInTheDocument();
  });
});

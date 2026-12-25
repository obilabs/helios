/**
 * External sharing, drawn: the counts, the shares a scan found, finding and
 * sorting them, removing one and several, and what an export asks for.
 */
import { describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { ExternalSharingManager } from './ExternalSharingManager';
import { fakeApi, ok, renderPage, type FakeRoute } from '../../test/renderPage';

const BASE = '/api/v1/external-sharing';
const share = (n: number, risk_level: string, over: object = {}) => ({
  file_id: `f${n}`, permission_id: `p${n}`, file_name: `File ${n}`, file_type: `type/${n}`, shared_with: `friend${n}@example.test`, share_type: 'user', role: 'reader',
  is_personal_account: false, shared_by_email: `owner${n}@example.test`, risk_level, web_view_link: `https://drive.example.test/f${n}`, ...over,
});
const summary = (over: object = {}) => ({
  total_files: 90, total_shared_externally: 31, shared_with_external_domains: 5, shared_with_personal_accounts: 6, shared_with_anyone: 7,
  high_risk_files: 8, medium_risk_files: 9, low_risk_files: 10, last_scan_at: '2026-12-01T00:00:00Z', accounts_scanned: 2, accounts_not_scanned: [] as object[], truncated: false, ...over,
});
/** The figure above a card's label. */
const card = (label: string) => screen.getAllByText(label).find((el) => el.tagName !== 'OPTION')?.previousElementSibling?.textContent;
const files = () => screen.getAllByRole('row').slice(1).map((row) => within(row).getByText(/^File \d$/).textContent);
const row = (n: number) => screen.getByText(`File ${n}`).closest('tr') as HTMLElement;

async function draw(shares: object[], routes: Record<string, FakeRoute> = {}) {
  const api = fakeApi({ [`GET ${BASE}/summary`]: ok(summary()), [`POST ${BASE}/scan`]: ok({ shares, summary: summary() }), ...routes });
  const view = renderPage(<ExternalSharingManager />, { permissions: ['admin:full'] });
  await view.user.click(await screen.findByRole('button', { name: 'List the files' }));
  await screen.findByRole('table');
  return { api, ...view };
}

describe('External sharing', () => {
  it('shows the counts and every share a scan found', async () => {
    const { api } = await draw([
      share(1, 'high', { share_type: 'anyone', shared_with: 'Anyone with link', web_view_link: undefined }), share(2, 'low', { is_personal_account: true, shared_by_email: undefined }),
    ]);
    expect([card('External Shares'), card('High Risk'), card('Personal Accounts'), card('Anyone with Link')]).toEqual(['31', '8', '6', '7']);
    expect(api.calls.find((call) => call.key === `POST ${BASE}/scan`)?.body).toEqual({ max_files: 1000 });
    const text = (n: number, label: string) => row(n).querySelector(`[data-label="${label}"]`)?.textContent;
    const labels = ['File Name', 'Shared With', 'Type', 'Risk', 'Owner'];
    expect(labels.map((l) => text(1, l))).toEqual(['File 1type/1', 'Anyone with link', 'anyone', 'high', 'owner1@example.test']);
    expect(labels.map((l) => text(2, l))).toEqual(['File 2type/2', 'friend2@example.testPersonal', 'user', 'low', 'Unknown']);
    expect(within(row(1)).getByText('high')).toHaveClass('risk-high');
    expect(row(1).querySelector('.lucide-globe')).not.toBeNull();
    expect(row(2).querySelector('.lucide-globe')).toBeNull();
    expect(within(row(2)).getByRole('link')).toHaveAttribute('href', 'https://drive.example.test/f2');
    expect(within(row(1)).queryByRole('link')).not.toBeInTheDocument();
  });

  it('says how many shares there are before the first scan, and which accounts it could not read', async () => {
    let one = summary({ accounts_not_scanned: [{ email: 'sam@example.test', reason: 'Account is suspended' }] });
    fakeApi({ [`GET ${BASE}/summary`]: () => ok(one) });
    const first = renderPage(<ExternalSharingManager />, { permissions: ['security:read'] });
    expect(await screen.findByText('31 external shares found')).toBeInTheDocument();
    expect(screen.getByTestId('scan-incomplete')).toHaveTextContent('Not scanned: sam@example.test (Account is suspended).');
    first.unmount();
    one = summary({ total_shared_externally: 1 });
    const second = renderPage(<ExternalSharingManager />, { permissions: ['security:read'] });
    expect(await screen.findByText('1 external share found')).toBeInTheDocument();
    expect(screen.queryByTestId('scan-incomplete')).not.toBeInTheDocument();
    second.unmount();
    one = summary({ total_shared_externally: 0 });
    renderPage(<ExternalSharingManager />, { permissions: ['security:read'] });
    expect(await screen.findByText('No external shares found')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start Scan' })).toBeInTheDocument();
  });

  it('sorts and finds the shares by each field', async () => {
    const { user } = await draw([share(1, 'low', { share_type: 'anyone' }), share(2, 'high', { share_type: 'user' }), share(3, 'medium', { share_type: 'domain' })]);
    expect(files()).toEqual(['File 2', 'File 3', 'File 1']);
    expect(screen.getByRole('columnheader', { name: 'Risk' }).querySelector('svg')).not.toBeNull();
    await user.click(screen.getByRole('columnheader', { name: 'Risk' }));
    expect(files()).toEqual(['File 1', 'File 3', 'File 2']);
    await user.click(screen.getByRole('columnheader', { name: 'File Name' }));
    expect(files()).toEqual(['File 3', 'File 2', 'File 1']);
    expect(screen.getByRole('columnheader', { name: 'File Name' }).querySelector('svg')).not.toBeNull();
    await user.click(screen.getByRole('columnheader', { name: 'Type' }));
    expect(files()).toEqual(['File 2', 'File 3', 'File 1']);
    expect(screen.getByRole('columnheader', { name: 'Type' }).querySelector('svg')).not.toBeNull();
    const search = screen.getByPlaceholderText('Search files or users...');
    for (const [text, found] of [['file 1', 'File 1'], ['friend2', 'File 2'], ['owner3', 'File 3']]) {
      await user.clear(search);
      await user.type(search, text);
      expect(files()).toEqual([found]);
    }
    await user.clear(search);
    await user.selectOptions(screen.getByRole('combobox'), 'medium');
    expect(files()).toEqual(['File 3']);
  });

  it('removes one share, and only that one', async () => {
    // Two shares of one file, and the same permission id on another file.
    const { api, user } = await draw([share(1, 'high'), share(2, 'low', { file_id: 'f1' }), share(3, 'medium', { permission_id: 'p1' })],
      { [`POST ${BASE}/revoke`]: ok({ revoked: true, file_id: 'f1', permission_id: 'p1' }) });
    await user.click(within(row(1)).getByRole('button', { name: 'Revoke access' }));
    expect(await screen.findByText(/Revoke external access for "File 1"/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(files()).toEqual(['File 3', 'File 2']));
    expect(api.calls.find((call) => call.key === `POST ${BASE}/revoke`)?.body).toEqual({ file_id: 'f1', permission_id: 'p1', owner_email: 'owner1@example.test' });
  });

  it('removes the chosen shares, keeps the ones Google refused, and says how many', async () => {
    const { api, user } = await draw([share(1, 'high'), share(2, 'medium', { file_id: 'f1' }), share(3, 'low', { permission_id: 'p1' })], {
      [`POST ${BASE}/bulk-revoke`]: ok({ succeeded: false, success_count: 1, failure_count: 2, results: [
        { file_id: 'f1', permission_id: 'p1', success: true }, { file_id: 'f1', permission_id: 'p2', success: false },
      ] }),
      // The counts are read again afterwards; that read clears nothing the test looks at.
    });
    const pick = (n: number) => within(row(n)).getByRole('checkbox');
    await user.click(pick(1));
    expect([pick(1), pick(2), pick(3)].map((box) => (box as HTMLInputElement).checked)).toEqual([true, false, false]);
    await user.click(screen.getAllByRole('checkbox')[0]);
    expect([pick(1), pick(2), pick(3)].map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, true]);
    await user.click(pick(3));
    await user.click(screen.getByRole('button', { name: 'Revoke 2 Selected' }));
    await user.click(await screen.findByRole('button', { name: 'Revoke Access' }));
    await waitFor(() => expect(files()).toEqual(['File 2', 'File 3']));
    expect(api.calls.find((call) => call.key === `POST ${BASE}/bulk-revoke`)?.body).toEqual({ shares: [
      { file_id: 'f1', permission_id: 'p1', owner_email: 'owner1@example.test' }, { file_id: 'f1', permission_id: 'p2', owner_email: 'owner2@example.test' },
    ] });
    expect(await screen.findByText('2 revocation(s) failed. 1 succeeded.')).toBeInTheDocument();
  });

  it('exports the level shown, or every share', async () => {
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined }));
    const { api, user } = await draw([share(1, 'high')], { [`POST ${BASE}/export`]: ok('csv') });
    const sent = () => api.calls.filter((call) => call.key === `POST ${BASE}/export`).map((call) => call.body);
    await user.click(screen.getByRole('button', { name: /Export/ }));
    await waitFor(() => expect(sent()).toEqual([{}]));
    await user.selectOptions(screen.getByRole('combobox'), 'high');
    await waitFor(() => expect(screen.getByRole('button', { name: /Export/ })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: /Export/ }));
    await waitFor(() => expect(sent()).toEqual([{}, { risk_level: 'high' }]));
  });
});

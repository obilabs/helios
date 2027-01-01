/** The Microsoft 365 setup: the permissions it lists, and what the connection test says is not granted. */
import { expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import Microsoft365Wizard from './Microsoft365Wizard';
import { fakeApi, ok, renderPage } from '../../test/renderPage';

const GUID = '11111111-2222-3333-4444-555555555555';

it.each([[['User.DeleteRestore.All']], [undefined]])('the connection test names what is not granted: %j', async (missing) => {
  fakeApi({
    'GET /api/v1/microsoft/status': ok({ is_configured: false, is_active: false, sync_status: 'idle', last_sync_at: null, stats: { users: 0, groups: 0, licenses: 0 } }),
    'POST /api/v1/microsoft/test': ok({ message: 'ok', details: { display_name: 'Example', missing_permissions: missing } }),
  });
  const { user } = renderPage(<Microsoft365Wizard onClose={vi.fn()} onSuccess={vi.fn()} />);
  expect(screen.getByText('User.DeleteRestore.All')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: /next/i }));
  for (const field of screen.getAllByPlaceholderText(/^xxxxxxxx/)) { await user.click(field); await user.paste(GUID); }
  await user.click(screen.getByPlaceholderText(/client secret/));
  await user.paste('not-a-secret');
  await user.click(screen.getByRole('button', { name: /next/i }));
  await user.click(screen.getByRole('button', { name: 'Test Connection' }));
  expect(await screen.findByText(/Connection Verified/)).toBeInTheDocument();
  if (missing) expect(screen.getByRole('status')).toHaveTextContent(/^Not granted: User\.DeleteRestore\.All\. Without it, restoring a person does not bring back/);
  else expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

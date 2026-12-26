/**
 * The view an administrator last chose is asked for as `view_preference`, and
 * a switch is saved under the same name with the view it came from.
 */
import { expect, it, vi } from 'vitest';
import { useEffect } from 'react';
import { screen, waitFor } from '@testing-library/react';
import { fakeApi, ok, renderPage } from '../test/renderPage';
import { ViewProvider, useView } from './ViewContext';

const PATH = '/api/v1/me/view-preference';

function Shown() {
  const { currentView, setCurrentView, setCapabilities } = useView();
  useEffect(() => { setCapabilities({ isAdmin: true, isEmployee: true } as Parameters<typeof setCapabilities>[0]); }, [setCapabilities]);
  return <button onClick={() => setCurrentView('admin')}>{currentView}</button>;
}

it('the saved view opens, and a switch is saved', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  const api = fakeApi({ [`GET ${PATH}`]: ok({ view_preference: 'user' }), [`PUT ${PATH}`]: ok({ view_preference: 'admin' }) });
  const { user } = renderPage(<ViewProvider><Shown /></ViewProvider>);
  await user.click(await screen.findByRole('button', { name: 'user' }));
  await waitFor(() => expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({ view_preference: 'admin', from_view: 'user' }));
});

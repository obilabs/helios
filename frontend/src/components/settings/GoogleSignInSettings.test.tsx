/**
 * Settings > Security > Sign in with Google, drawn: where the client comes
 * from, the address to register, the project the Google links open, and what an
 * upload and a removal show afterwards.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { GoogleSignInSettings } from './GoogleSignInSettings';
import { fakeApi, ok, renderPage } from '../../test/renderPage';

const PATH = '/api/v1/settings/google-sign-in';
const OFF = { on: false, source: null, client_id: null, redirect_uri: null, project_id: null, updated_at: null };
const ON = { on: true, source: 'settings', client_id: '123-abc.apps.googleusercontent.com', redirect_uri: 'https://helios.example.test/callback', project_id: 'proj-1', updated_at: '2026-12-01T12:00:00Z' };
const href = (name: RegExp) => screen.getByRole('link', { name }).getAttribute('href');

describe('Sign in with Google settings', () => {
  it('uploads a client file, copies the address to register, and turns it off again', async () => {
    const api = fakeApi({ [`GET ${PATH}`]: ok(OFF), [`PUT ${PATH}`]: ok({ ...ON, warning: null }), [`DELETE ${PATH}`]: ok(OFF) });
    const { user } = renderPage(<GoogleSignInSettings />, { permissions: ['admin:full'] });

    expect(await screen.findByText(/Helios does not know its own address yet/)).toBeInTheDocument();
    expect(href(/Google Auth Platform/)).toBe('https://console.cloud.google.com/auth/overview');

    await user.upload(screen.getByLabelText('Upload the Google OAuth client file'), new File(['{"web":{}}'], 'client.json', { type: 'application/json' }));
    expect(await screen.findByText(`On, using the client uploaded here on ${new Date(ON.updated_at).toLocaleDateString()}. Client 123-abc.`)).toBeInTheDocument();
    expect(api.calls.find((call) => call.method === 'PUT')?.body).toEqual({ file: '{"web":{}}' });
    expect(screen.getByText('https://helios.example.test/callback')).toBeInTheDocument();
    expect(screen.getByText(/\(proj-1\)/)).toBeInTheDocument();
    expect(href(/Google Auth Platform/)).toBe('https://console.cloud.google.com/auth/overview?project=proj-1');

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe('https://helios.example.test/callback');

    await user.click(screen.getByRole('button', { name: /Turn off/ }));
    expect(await screen.findByText(/Sign in with Google is off/)).toBeInTheDocument();
  });
});

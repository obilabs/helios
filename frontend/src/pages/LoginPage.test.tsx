/**
 * The sign-in page shows why a sign-in was refused: the sign-in library's own
 * refusal (`{ message, code }`) and the attempt limit Helios puts in front of
 * it, which answers core's `{ error: { code, message } }` with 429.
 *
 * The sign-in library's client is replaced by one that posts through the
 * faked `fetch` and returns a refusal the way the library does (the reply's
 * body spread into `error`, with `status` and `statusText`), so the page and
 * lib/auth-client.ts read it as they would in the browser.
 */
import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';

vi.mock('better-auth/react', () => ({
  createAuthClient: () => ({
    signIn: {
      email: async (body: unknown) => {
        const res = await fetch('/api/auth/sign-in/email', { method: 'POST', body: JSON.stringify(body) });
        const parsed = await res.json().catch(() => ({}));
        return res.ok
          ? { data: parsed, error: null }
          : { data: null, error: { ...parsed, status: res.status, statusText: res.statusText } };
      },
    },
    getSession: async () => ({ data: null }),
  }),
}));
vi.mock('better-auth/client/plugins', () => ({ twoFactorClient: () => ({}) }));
vi.mock('@better-auth/passkey/client', () => ({ passkeyClient: () => ({}) }));

const { LoginPage } = await import('./LoginPage');
const { fakeApi, ok, refuse, renderPage } = await import('../test/renderPage');

const LIMIT = 'Too many sign-in attempts. Wait 15 minutes and try again.';

async function signIn(routes: Record<string, { status: number; body?: unknown }>) {
  const api = fakeApi({ 'GET /api/v1/auth/methods': ok({ google: false, address: null }), ...routes });
  const onLoginSuccess = vi.fn();
  const { user } = renderPage(<LoginPage onLoginSuccess={onLoginSuccess} />);
  await user.type(await screen.findByLabelText(/email/i), 'pat@example.test');
  await user.type(screen.getByLabelText(/password/i), 'not-the-password');
  await user.click(screen.getByRole('button', { name: /sign in/i }));
  return { api, onLoginSuccess };
}

describe('LoginPage refusals', () => {
  it('shows the attempt limit\'s message on a 429', async () => {
    const { onLoginSuccess } = await signIn({
      'POST /api/auth/sign-in/email': refuse(429, 'rate_limited', LIMIT),
    });
    expect(await screen.findByText(LIMIT)).toBeInTheDocument();
    expect(onLoginSuccess).not.toHaveBeenCalled();
  });

  it('shows the sign-in library\'s own refusal', async () => {
    const { onLoginSuccess } = await signIn({
      'POST /api/auth/sign-in/email': { status: 401, body: { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' } },
    });
    expect(await screen.findByText('Invalid email or password')).toBeInTheDocument();
    expect(onLoginSuccess).not.toHaveBeenCalled();
  });

  it('falls back to a plain sentence when a refusal names no reason', async () => {
    await signIn({ 'POST /api/auth/sign-in/email': { status: 500, body: {} } });
    expect(await screen.findByText(/sign in failed/i)).toBeInTheDocument();
  });
});

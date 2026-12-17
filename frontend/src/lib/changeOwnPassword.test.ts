import { describe, it, expect, vi, afterEach } from 'vitest';
import { changeOwnPassword, passwordFormProblem } from './changeOwnPassword';

describe('passwordFormProblem', () => {
  it('accepts matching passwords of at least 8 characters', () => {
    expect(passwordFormProblem('long-enough', 'long-enough')).toBeNull();
  });
  it('says when the two new passwords differ', () => {
    expect(passwordFormProblem('long-enough', 'long-enougH')).toMatch(/do not match/);
  });
  it('says when the new password is too short', () => {
    expect(passwordFormProblem('short', 'short')).toMatch(/at least 8/);
  });
});

describe('changeOwnPassword reads core reply shapes', () => {
  const reply = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));

  afterEach(() => vi.unstubAllGlobals());

  it('a change is `{ data: { signedOut: true } }`', async () => {
    vi.stubGlobal('fetch', reply(200, { data: { signedOut: true, message: 'Password changed.' } }));
    expect(await changeOwnPassword('current-pass-1', 'brand-new-pass-2')).toEqual({ ok: true });
  });

  it('a refusal shows the message of core\'s error body', async () => {
    vi.stubGlobal('fetch', reply(401, { error: { code: 'wrong_password', message: 'Current password is incorrect' } }));
    expect(await changeOwnPassword('nope-nope-1', 'brand-new-pass-2')).toEqual({ ok: false, error: 'Current password is incorrect' });
  });

  it('the attempt limit (old body, 7c-8 moves it) is shown too', async () => {
    vi.stubGlobal('fetch', reply(429, { success: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many attempts to change the password.' } }));
    expect(await changeOwnPassword('nope-nope-1', 'brand-new-pass-2')).toEqual({ ok: false, error: 'Too many attempts to change the password.' });
  });

  it('the old `{ success: true }` body alone is not read as a change', async () => {
    vi.stubGlobal('fetch', reply(200, { success: true }));
    expect((await changeOwnPassword('current-pass-1', 'brand-new-pass-2')).ok).toBe(false);
  });
});

import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  GOOGLE_SETUP_WINDOW_MS,
  googleSetupRemainingMs,
  isGoogleSetupRefusal,
  markGoogleAccountCreated,
  resetGoogleSetupState,
  waitForGoogleSetup,
} from '../lib/google-setup.js';

const noSleep = async (): Promise<void> => undefined;

describe('Google setup window for a new account', () => {
  beforeEach(() => resetGoogleSetupState());

  it('counts down from the create and ends after the window', () => {
    markGoogleAccountCreated('A.Person@example.com', 1_000);
    expect(googleSetupRemainingMs('a.person@example.com', 1_000)).toBe(GOOGLE_SETUP_WINDOW_MS);
    expect(googleSetupRemainingMs('a.person@example.com', 6_000)).toBe(GOOGLE_SETUP_WINDOW_MS - 5_000);
    expect(googleSetupRemainingMs('a.person@example.com', 1_000 + GOOGLE_SETUP_WINDOW_MS)).toBe(0);
  });

  it('is 0 for an account Helios did not just create', () => {
    expect(googleSetupRemainingMs('someone@example.com')).toBe(0);
  });

  it("recognises Google's answer for an account still being set up, and nothing else", () => {
    expect(isGoogleSetupRefusal('User creation is not complete.')).toBe(true);
    expect(isGoogleSetupRefusal('Resource Not Found: userKey')).toBe(false);
    expect(isGoogleSetupRefusal(undefined)).toBe(false);
  });
});

describe('waitForGoogleSetup', () => {
  const refused = (r: { ok: boolean; error?: string }) => !r.ok && isGoogleSetupRefusal(r.error);

  it('tries again only while Google says the account is being set up', async () => {
    const answers = [
      { ok: false, error: 'User creation is not complete.' },
      { ok: false, error: 'User creation is not complete.' },
      { ok: true },
    ];
    let calls = 0;
    const out = await waitForGoogleSetup(async () => answers[calls++], refused, { stepMs: 3_000, sleep: noSleep });
    expect(calls).toBe(3);
    expect(out.result.ok).toBe(true);
    expect(out.waits).toBe(2);
    expect(out.waitedMs).toBe(6_000);
  });

  it('returns any other refusal at once', async () => {
    let calls = 0;
    const out = await waitForGoogleSetup(async () => { calls++; return { ok: false, error: 'No licences left' }; }, refused, { sleep: noSleep });
    expect(calls).toBe(1);
    expect(out.waits).toBe(0);
  });

  it('stops after the limit and returns the last answer', async () => {
    let calls = 0;
    const out = await waitForGoogleSetup(
      async () => { calls++; return { ok: false, error: 'User creation is not complete.' }; },
      refused,
      { stepMs: 3_000, maxWaitMs: 9_000, sleep: noSleep },
    );
    expect(calls).toBe(4);
    expect(out.result.ok).toBe(false);
    expect(out.waitedMs).toBe(9_000);
  });
});

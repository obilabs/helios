import { describe, it, expect } from 'vitest';
import { readWelcomeEmailOutcome, welcomeEmailNotice, welcomeEmailPlan } from './welcomeEmailNotice';

const TO = 'new.person@example.invalid';
const sent = { outcome: 'sent' as const, message: `A welcome email was sent to ${TO}.` };
const skipped = { outcome: 'skipped' as const, message: 'No welcome email was sent. Email is not configured.' };
const failed = { outcome: 'failed' as const, message: `The welcome email to ${TO} was not sent: refused.` };
const queued = {
  outcome: 'queued' as const,
  message: `The welcome email to ${TO} has not been sent yet: the first try failed, and Helios will try again.`,
};

describe('welcomeEmailNotice (onboarding result screen)', () => {
  const now = { asked: true, scheduled: false, personalEmail: TO };

  it('says what the server reported, in the server\'s words', () => {
    expect(welcomeEmailNotice({ ...now, outcome: sent })).toBe(sent.message);
    expect(welcomeEmailNotice({ ...now, outcome: skipped })).toBe(skipped.message);
  });

  it('never claims Helios cannot send email, and never claims a send the server did not report', () => {
    for (const outcome of [sent, skipped, failed, queued, null]) {
      const line = welcomeEmailNotice({ ...now, outcome }) ?? '';
      expect(line).not.toMatch(/does not send email yet/i);
      if (outcome?.outcome !== 'sent') expect(line).not.toMatch(/was sent to/i);
    }
  });

  it('shows a queued welcome email as not sent yet, never as sent', () => {
    const line = welcomeEmailNotice({ ...now, outcome: queued });
    expect(line).toBe(queued.message);
    expect(line).toMatch(/has not been sent yet/);
    expect(line).not.toMatch(/was sent to/i);
  });

  it('leaves a failed send to the list of steps that did not finish', () => {
    expect(welcomeEmailNotice({ ...now, outcome: failed })).toBeNull();
  });

  it('says nothing when the server reported nothing, or no welcome email was asked for', () => {
    expect(welcomeEmailNotice({ ...now, outcome: null })).toBeNull();
    expect(welcomeEmailNotice({ ...now, asked: false, outcome: sent })).toBeNull();
  });

  it('for a scheduled onboarding, promises only an attempt when it runs', () => {
    const line = welcomeEmailNotice({ asked: true, scheduled: true, personalEmail: TO, outcome: null });
    expect(line).toContain('is sent when the onboarding runs, if email is set up then');
    expect(welcomeEmailNotice({ asked: true, scheduled: true, personalEmail: '  ', outcome: null }))
      .toBe('No welcome email will be sent: no personal email address was given.');
  });
});

describe('welcomeEmailPlan (confirm step)', () => {
  it('names the address, or says nothing will be sent without one', () => {
    expect(welcomeEmailPlan(true, ` ${TO} `)).toBe(`Yes, to ${TO}`);
    expect(welcomeEmailPlan(true, '')).toBe('Not sent: no personal email address was given');
    expect(welcomeEmailPlan(false, TO)).toBe('No');
  });
});

describe('readWelcomeEmailOutcome', () => {
  it('accepts the four outcomes with a sentence, and nothing else', () => {
    expect(readWelcomeEmailOutcome(sent)).toEqual(sent);
    expect(readWelcomeEmailOutcome(queued)).toEqual(queued);
    expect(readWelcomeEmailOutcome({ outcome: 'delivered', message: 'x' })).toBeNull();
    expect(readWelcomeEmailOutcome({ outcome: 'sent' })).toBeNull();
    expect(readWelcomeEmailOutcome(undefined)).toBeNull();
    expect(readWelcomeEmailOutcome('sent')).toBeNull();
  });
});

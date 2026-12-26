/**
 * What the onboarding screens say about the welcome email.
 *
 * The server reports what happened to it (POST /lifecycle/onboard answers
 * `data.welcome_email`: sent, queued, failed or skipped, with a sentence;
 * queued means it has not gone yet and the outgoing queue keeps trying). These helpers
 * decide what to show; they never claim more than the server reported. Until
 * 2026-12-06 the result screen always said "Helios does not send email yet",
 * also on an install where email was set up.
 */

export interface WelcomeEmailOutcome {
  outcome: 'sent' | 'queued' | 'failed' | 'skipped';
  message: string;
}

/** Reads `data.welcome_email` from the onboard answer; null when it is absent or malformed. */
export function readWelcomeEmailOutcome(value: unknown): WelcomeEmailOutcome | null {
  if (!value || typeof value !== 'object') return null;
  const { outcome, message } = value as { outcome?: unknown; message?: unknown };
  if (outcome !== 'sent' && outcome !== 'queued' && outcome !== 'failed' && outcome !== 'skipped') return null;
  if (typeof message !== 'string' || !message) return null;
  return { outcome, message };
}

/** The "Welcome Email" row on the confirm step: what will be attempted, and where to. */
export function welcomeEmailPlan(asked: boolean, personalEmail: string): string {
  if (!asked) return 'No';
  const to = personalEmail.trim();
  return to ? `Yes, to ${to}` : 'Not sent: no personal email address was given';
}

/**
 * The line about the welcome email on the result screen, or null for none.
 *
 * A failed send is not repeated here: the server lists it with the steps that
 * did not finish, which the screen already shows.
 */
export function welcomeEmailNotice(o: {
  asked: boolean;
  scheduled: boolean;
  personalEmail: string;
  outcome: WelcomeEmailOutcome | null;
}): string | null {
  if (!o.asked) return null;
  if (o.scheduled) {
    return o.personalEmail.trim()
      ? `The welcome email to ${o.personalEmail.trim()} is sent when the onboarding runs, if email is set up then. Whether it was sent is recorded with the onboarding's steps.`
      : 'No welcome email will be sent: no personal email address was given.';
  }
  if (!o.outcome || o.outcome.outcome === 'failed') return null;
  return o.outcome.message;
}

/**
 * Changing a person's email address (PUT /organization/users/:id/email). Their
 * Google Workspace and Microsoft 365 accounts change with it, so the first call
 * may only ask: the reply says what happens to each account, and nothing is
 * changed until that is confirmed.
 */
import { ApiError, api, messageOf } from '../config/api';
import { PEOPLE_PATH } from '../config/apiPaths';

export type EmailPlatform = 'google_workspace' | 'microsoft_365';

export const PLATFORM_NAMES: Record<EmailPlatform, string> = { google_workspace: 'Google Workspace', microsoft_365: 'Microsoft 365' };

/** What a confirmed change does to one account. */
export interface PlannedAccount { source: EmailPlatform; will_change: boolean; message: string }

export type AccountOutcome = 'changed' | 'already_there' | 'stays' | 'not_changed' | 'unknown' | 'not_tried';

/** What happened to one account. */
export interface ChangedAccount { source: EmailPlatform; outcome: AccountOutcome; message: string }

interface HeliosSignIn { email: string; changes: boolean; message: string }

/** The question: `confirm` goes back unchanged. */
export interface EmailQuestion {
  kind: 'question';
  new_email: string;
  accounts: PlannedAccount[];
  helios_sign_in: HeliosSignIn | null;
  /** What else to know first: an address of the accounts is another person's. */
  warning: string | null;
  confirm: unknown;
}

/** What was done. `email`: the address in Helios now. */
export interface EmailResult {
  kind: 'done' | 'unfinished';
  email: string | null;
  new_email: string;
  accounts: ChangedAccount[];
  helios_sign_in: HeliosSignIn | null;
  message: string;
}

/** Refused, with nothing changed. */
export interface EmailRefusal { kind: 'refused'; message: string }

interface ReplyDetails {
  accounts?: unknown;
  email?: string | null;
  new_email?: string;
  helios_sign_in?: HeliosSignIn | null;
  confirm_email_change?: unknown;
  warning?: string | null;
}

const NO_REPLY = 'Helios did not get an answer to the change, so it is not known what was changed. Save the same address again: Helios looks at the accounts first and changes only what is left.';

export async function changePersonEmail(personId: string, email: string, confirm?: unknown): Promise<EmailQuestion | EmailResult | EmailRefusal> {
  try {
    const done = await api<Omit<EmailResult, 'kind' | 'new_email'> & { email: string }>(`${PEOPLE_PATH}/${encodeURIComponent(personId)}/email`, {
      method: 'PUT', json: { email, ...(confirm === undefined ? {} : { confirm_email_change: confirm }) },
    });
    return { ...done, kind: 'done', new_email: done.email };
  } catch (e) {
    const details = e instanceof ApiError ? e.details as ReplyDetails | undefined : undefined;
    if (e instanceof ApiError && Array.isArray(details?.accounts) && details.new_email) {
      const { new_email, helios_sign_in = null } = details;
      if (e.code === 'account_confirmation_required') {
        return { kind: 'question', new_email, accounts: details.accounts as PlannedAccount[], helios_sign_in, warning: details.warning ?? null, confirm: details.confirm_email_change };
      }
      return { kind: 'unfinished', email: details.email ?? null, new_email, accounts: details.accounts as ChangedAccount[], helios_sign_in, message: e.message };
    }
    // Asking changes nothing, so only a confirmed call can have been cut off half way.
    const answered = e instanceof ApiError && !e.code.startsWith('http_') && e.code !== 'bad_reply';
    return { kind: 'refused', message: confirm !== undefined && !answered ? NO_REPLY : messageOf(e, 'The email address was not changed') };
  }
}

/**
 * Changing a person's email address, with their Google Workspace and Microsoft
 * 365 accounts.
 *
 * The person's linked accounts are changed at the vendor first, each by its
 * unique id, and Helios follows:
 *
 *   1. Nothing is asked of a vendor that Helios can refuse itself.
 *   2. Each linked account is read live. Google leads the address of a person
 *      who has both (a sync takes it from there too); Microsoft leads when it is
 *      the only one. A Microsoft name that is not the person's old address (a
 *      sign-in name on another domain) stays as it is, and the answer says so.
 *   3. The caller confirms exactly the accounts, names and addresses that
 *      change (409 `account_confirmation_required`). When any of them is
 *      different by then, the question is asked again.
 *   4. The leading account is changed. When that did not happen, nothing else
 *      is tried and Helios keeps the old address.
 *   5. The other account is changed; then everything Helios stores of the
 *      address is written in one transaction.
 *
 * A vendor that refuses, or does not answer, is asked what the account is
 * called now: the answer is what is reported. Sending the same address again
 * finishes what was left: an account that has it already is not touched.
 */
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { microsoftGraphService } from '../services/microsoft-graph.service.js';
import type { Outcome } from '../services/security-audit.service.js';
import { cacheService } from '../services/cache.service.js';
import { isEmailFormat } from '../utils/email-format.js';
import { logger } from '../utils/logger.js';
import {
  addressesLeftBehind, EMAIL_CHANGE_ACTION, formerAddresses, moveKeptByAddress, storeAccountNames,
  type AccountNameKind, type AccountNamesNow, type AccountToChange, type HeldAddress, type RemovedEntries,
} from './account-address.js';
import { askedOf, decideTarget, peopleNamed } from './account-guard.js';
import { AUDIT_REFUSAL, type AuditedChange, type OpenAudit } from './audited-change.js';
import { updatePerson, type PlatformSource } from './person-store.js';
import { forgetRequestAccess } from './session-gate.js';
import {
  asGoogleAccountId, asMicrosoftAccountId, NOT_AN_ACCOUNT_ID, readMicrosoftAccount, type GoogleAccountId, type MicrosoftAccountId,
} from './vendor-account.js';

export const CONFIRM_FIELD = 'confirm_email_change';

const NAME: Record<PlatformSource, string> = { google_workspace: 'Google Workspace', microsoft_365: 'Microsoft 365' };
const NOTHING_CHANGED = 'Nothing was changed.';

/** How long a vendor may take to answer one call before it counts as not answering. */
export const vendorAnswer = { timeoutMs: 30_000 };

/**
 * changed        the vendor has the new address, and had another before
 * already_there  it had the new address already
 * stays          not part of the change; the message says why
 * not_changed    the vendor refused, or did not do it
 * unknown        the vendor did not answer, or with an error of its own, so nobody can tell yet
 * not_tried      an earlier account was not changed, so this one was not asked for
 */
export type AccountOutcome = 'changed' | 'already_there' | 'stays' | 'not_changed' | 'unknown' | 'not_tried';

export interface AccountResult {
  source: PlatformSource;
  external_id: string;
  outcome: AccountOutcome;
  /** Which names of the account change, and from what. Empty when it stays. */
  names: AccountNameKind[];
  old_emails: string[];
  new_email: string;
  message: string;
  /** The other addresses the vendor shows on the account afterwards; null when it was not read. */
  other_addresses: string[] | null;
}

/** What happens to the address the person signs in to Helios with. Null without a Helios account. */
export interface HeliosSignIn { email: string; changes: boolean; message: string }

export interface EmailChangeResult {
  person_id: string;
  email: string;
  old_email: string | null;
  accounts: AccountResult[];
  helios_sign_in: HeliosSignIn | null;
  message: string;
}

export interface EmailChangeRefusal { ok: false; status: number; code: string; message: string; details?: Record<string, unknown> }
export type EmailChangeAnswer = { ok: true; result: EmailChangeResult } | EmailChangeRefusal;

export interface EmailChangeRequest {
  organizationId: string;
  actorAccountId: string;
  personId: string;
  newEmail: unknown;
  /** The value of `confirm_email_change`, as the reply asked for it. */
  confirmed?: unknown;
  /** The caller holds accounts:write: what someone signs in with is more than a profile field. */
  mayChangeAccounts: boolean;
  /** Records the change before it is made; null when it could not be recorded. */
  audit: (change: AuditedChange) => Promise<OpenAudit | null>;
}

const refusal = (status: number, code: string, message: string, details?: Record<string, unknown>): EmailChangeRefusal =>
  ({ ok: false, status, code, message, ...(details ? { details } : {}) });

const lower = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const domainOf = (address: string): string => address.slice(address.lastIndexOf('@') + 1);
const listed = (items: string[]): string => items.join(' and ');

interface Person {
  id: string;
  email: string | null;
  name: string;
  deleted_at: Date | null;
  account: { email: string; status: string; provider: string | null; onlyOwner: boolean } | null;
  links: Partial<Record<PlatformSource, string>>;
  organizationDomain: string | null;
}

async function loadPerson(organizationId: string, personId: string): Promise<Person | null> {
  const row = (await db.query(
    `SELECT p.id, p.email, trim(concat_ws(' ', p.first_name, p.last_name)) AS name, p.deleted_at,
            a.id AS account_id, a.email AS account_email, a.status AS account_status, sp.provider_key,
            COALESCE(helios_is_last_active_owner(a.id), false) AS only_owner, o.domain,
            (SELECT jsonb_object_agg(pa.source, pa.external_id) FROM platform_accounts pa
              WHERE pa.organization_id = $1 AND pa.person_id = p.id AND pa.platform_state <> 'deleted') AS links
       FROM people p
       JOIN organizations o ON o.id = p.organization_id
       LEFT JOIN accounts a ON a.person_id = p.id AND a.status <> 'deleted'
       LEFT JOIN sign_in_providers sp ON sp.id = a.sign_in_provider_id
      WHERE p.organization_id = $1 AND p.id = $2`,
    [organizationId, personId],
  )).rows[0];
  if (!row) return null;
  return {
    id: row.id, email: row.email, name: row.name || row.email || 'This person', deleted_at: row.deleted_at,
    account: row.account_id
      ? { email: row.account_email, status: row.account_status, provider: row.provider_key, onlyOwner: row.only_owner === true } : null,
    links: row.links ?? {}, organizationDomain: row.domain,
  };
}

/**
 * Whether anyone else in Helios has this address: their own, the one they sign
 * in with, or one of their outside accounts'. A deleted person counts while
 * their Helios account still has it.
 */
async function heldInHelios(organizationId: string, actorAccountId: string, personId: string, address: string): Promise<EmailChangeRefusal | null> {
  const others = (await peopleNamed(actorAccountId, [address])).map((p) => p.personId).filter((id) => id !== personId);
  if (others.length === 0) return null;
  const holder = (await db.query(
    `SELECT p.id, trim(concat_ws(' ', p.first_name, p.last_name)) AS name, p.email, p.deleted_at
       FROM people p LEFT JOIN accounts a ON a.person_id = p.id
      WHERE p.organization_id = $1 AND p.id = ANY($2::uuid[])
        AND (p.deleted_at IS NULL OR (lower(a.email) = lower($3) AND a.status <> 'deleted'))
      ORDER BY p.deleted_at NULLS FIRST, p.id LIMIT 1`,
    [organizationId, others, address],
  )).rows[0];
  if (!holder) return null;
  const who = `${holder.name || holder.email || 'Someone else'}${holder.deleted_at ? ' (deleted in Helios)' : ''}`;
  return refusal(409, 'email_held', `${address} belongs to ${who} in Helios. ${NOTHING_CHANGED}`, {
    held_by: { source: 'helios', person_id: holder.id, name: who },
  });
}

/** What the change means for signing in to Helios, or why it cannot be made. */
function heliosSignIn(person: Person, newEmail: string, mayChangeAccounts: boolean): HeliosSignIn | null | EmailChangeRefusal {
  const { account } = person;
  if (!account) return null;
  if (!mayChangeAccounts) {
    return { email: account.email, changes: false, message: `They go on signing in to Helios as ${account.email}. Changing that needs the accounts:write permission.` };
  }
  const changes = lower(account.email) !== newEmail;
  if (account.provider !== 'google') {
    return { email: newEmail, changes, message: changes ? 'They sign in to Helios with the new address and the same password.' : `They sign in to Helios as ${newEmail}.` };
  }
  // Sign in with Google takes accounts of the organization's own domain only (lib/google-first-sign-in.ts).
  if (domainOf(newEmail) === lower(person.organizationDomain)) {
    return { email: newEmail, changes, message: 'They go on signing in to Helios with Google.' };
  }
  if (account.onlyOwner) {
    return refusal(409, 'last_owner', `${person.name} is the only active owner and signs in to Helios with Google, which takes only addresses at ${person.organizationDomain}. Make someone else an owner first. ${NOTHING_CHANGED}`);
  }
  return { email: newEmail, changes, message: `They will no longer be able to sign in to Helios: Sign in with Google takes only addresses at ${person.organizationDomain}.` };
}

const isRefusal = (value: unknown): value is EmailChangeRefusal => (value as EmailChangeRefusal | null)?.ok === false;

/** One linked account as it is now, and what this change does to it. */
interface AccountPlan {
  source: PlatformSource;
  externalId: string;
  live: LiveNames;
  /** The person's address follows this account's. */
  leads: boolean;
  names: AccountNameKind[];
  oldEmails: string[];
  /** Why the account, or one of its names, is left as it is. */
  staysBecause: string | null;
}
interface LiveNames { signInName: string; email: string | null; addresses: string[]; guest: boolean; directorySynced: boolean; hasFederationId: boolean }

class NoAnswer extends Error {}

async function answered<T>(call: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([call, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new NoAnswer(`no answer in ${vendorAnswer.timeoutMs / 1000} seconds`)), vendorAnswer.timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

type Read = { ok: true; live: LiveNames } | { ok: false; code: string; message: string };

const readAccount = (...account: Parameters<typeof askForAccount>): Promise<Read> =>
  answered(askForAccount(...account)).catch((error: Error) => ({ ok: false, code: 'lookup_failed', message: error.message }));

async function askForAccount(organizationId: string, source: PlatformSource, externalId: string, action?: string): Promise<Read> {
  if (source === 'google_workspace') {
    const answer = await googleWorkspaceService.readAccount(organizationId, externalId as GoogleAccountId, action);
    if (answer.ok === false) return answer;
    const primary = lower(answer.account.primaryEmail);
    return { ok: true, live: { signInName: primary, email: primary, addresses: answer.addresses, guest: false, directorySynced: false, hasFederationId: false } };
  }
  if (!(await microsoftGraphService.initialize(organizationId))) return { ok: false, code: 'not_configured', message: 'Microsoft 365 is not connected.' };
  const answer = await readMicrosoftAccount((id) => microsoftGraphService.readAccount(id), externalId as MicrosoftAccountId);
  if (answer.ok === false) return answer;
  const { email, addresses, guest, directorySynced, hasFederationId } = answer;
  return { ok: true, live: { signInName: lower(answer.account.signInName), email, addresses, guest, directorySynced, hasFederationId } };
}

function unread(source: PlatformSource, answer: { code: string; message: string }): EmailChangeRefusal {
  const name = NAME[source];
  switch (answer.code) {
    case 'account_gone':
      return refusal(409, 'account_not_found', `${name} no longer has the account this person is linked to. ${NOTHING_CHANGED} Run a sync, or link the right account.`);
    case 'not_configured':
      return refusal(409, 'not_configured', `This person is linked to a ${name} account, but ${name} is not connected, so the address cannot be changed there. ${NOTHING_CHANGED}`);
    case 'protected_admin':
      return refusal(409, 'protected_admin', `This is the ${name} admin account Helios connects with. A new address would break that connection. Connect Helios with another admin account first, then change this one. ${NOTHING_CHANGED}`);
    default:
      return refusal(502, 'upstream_error', `Helios could not read this person's account in ${name}. ${NOTHING_CHANGED} Try again.`);
  }
}

/** What a change to `newEmail` does to an account, given the addresses the person is being changed from. */
function planAccount(source: PlatformSource, externalId: string, live: LiveNames, leads: boolean, former: Set<string>, newEmail: string): AccountPlan {
  const plan: AccountPlan = { source, externalId, live, leads, names: [], oldEmails: [], staysBecause: null };
  if (source === 'google_workspace') {
    if (live.signInName !== newEmail) plan.names = ['email'];
  } else {
    const lead: AccountNameKind = live.email ? 'email' : 'sign_in_name';
    const value = { sign_in_name: live.signInName, email: live.email };
    for (const name of ['sign_in_name', 'email'] as const) {
      const now = value[name];
      if (now && now !== newEmail && (former.has(now) || (leads && name === lead))) plan.names.push(name);
    }
    if (plan.names.length > 0 && (live.directorySynced || live.guest)) {
      plan.staysBecause = live.directorySynced
        ? 'This account comes from your on-premises Active Directory, and Microsoft takes no address change for it in the cloud. Change it in Active Directory; the next sync brings it here.'
        : 'This is a guest account. Its address belongs to the organization it comes from.';
      plan.names = [];
    } else if (plan.names.length === 0 && live.signInName !== newEmail && live.email !== newEmail) {
      plan.staysBecause = `Its address is ${live.email && live.email !== live.signInName ? `${live.email}, and it signs in as ${live.signInName}` : live.signInName}, not this person's old address.`;
    } else if (!plan.names.includes('sign_in_name') && live.signInName !== newEmail) {
      plan.staysBecause = `They go on signing in to Microsoft as ${live.signInName}.`;
    }
  }
  const value = { sign_in_name: live.signInName, email: live.email };
  plan.oldEmails = [...new Set(plan.names.map((name) => value[name]!))];
  return plan;
}

const toConfirm = (plan: AccountPlan, newEmail: string): AccountToChange =>
  ({ source: plan.source, external_id: plan.externalId, names: plan.names, old_emails: plan.oldEmails, new_email: newEmail });

/** Has the form of a confirmation; what it confirms is looked at later. */
function isConfirmation(value: unknown): value is AccountToChange[] {
  const texts = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === 'string');
  return Array.isArray(value) && value.every((a: Record<string, unknown> | null) => typeof a === 'object' && a !== null
    && [a['source'], a['external_id'], a['new_email']].every((text) => typeof text === 'string') && texts(a['names']) && texts(a['old_emails']));
}

/** The confirmation names exactly the accounts, names and addresses that change now. */
function isConfirmed(confirmed: AccountToChange[] | null, wanted: AccountToChange[]): boolean {
  if (confirmed?.length !== wanted.length) return false;
  const key = (a: AccountToChange) => JSON.stringify([
    a.source, lower(a.external_id), [...a.names].sort(), a.old_emails.map(lower).sort(), lower(a.new_email),
  ]);
  const given = new Set(confirmed.map(key));
  return wanted.every((a) => given.has(key(a)));
}

/** What the vendor does with an account when its address changes. Only what the vendors document. */
function consequences(plan: AccountPlan, newEmail: string): string {
  const old = listed(plan.oldEmails);
  if (plan.source === 'google_workspace') {
    return `The Google Workspace account changes from ${old} to ${newEmail}. They sign in to Google with the new address; the old one no longer works for that. `
      + `Google keeps ${old} as an alias, so mail to it still arrives. Their mail, files and sharing stay. Apps outside Google that know them by ${old}, and a Chromebook or Android work profile, can treat them as someone new. It can take 10 minutes to reach every Google service.`;
  }
  const signIn = plan.names.includes('sign_in_name');
  const what = plan.names.length === 2 ? 'sign-in name and email address change' : signIn ? 'sign-in name changes' : 'email address changes';
  return [
    `The Microsoft 365 account's ${what} from ${old} to ${newEmail}.`,
    signIn
      ? 'They sign in to Microsoft with the new address, and may have to sign in or register again on their devices and in Microsoft Authenticator. The address of their OneDrive changes, so links to files they shared can stop working.'
      : plan.staysBecause,
    `Microsoft does not promise to keep ${old}: Helios tells you afterwards which addresses the account has.`,
  ].join(' ');
}

/** Whether the new address is free at the vendor and on a domain it takes. */
async function refusedAtVendor(organizationId: string, plan: AccountPlan, newEmail: string): Promise<EmailChangeRefusal | null> {
  const name = NAME[plan.source];
  const domain = domainOf(newEmail);
  const notAnswered = (what: string) => refusal(502, 'upstream_error', `Helios could not check ${what} in ${name}. ${NOTHING_CHANGED} Try again.`);
  const notVerified = () => refusal(409, 'domain_not_verified', `${domain} is not a verified domain that accounts can have in ${name}. ${NOTHING_CHANGED}`);
  const held = (kind: string, id: string | null, who: string | null) => refusal(409, 'email_held',
    `${newEmail} already belongs to ${who ? `the ${kind} ${who}` : `another ${kind}`} in ${name}. ${NOTHING_CHANGED}`,
    { held_by: { source: plan.source, kind, external_id: id, name: who } });

  if (plan.source === 'google_workspace') {
    const domains = await googleWorkspaceService.listGoogleWorkspaceDomains(organizationId);
    if (!domains.success) return notAnswered('the verified domains');
    if (!domains.domains?.some((d) => lower(d.domainName) === domain && d.verified === true)) return notVerified();
    const user = await googleWorkspaceService.readAccountAt(organizationId, newEmail);
    if (user.ok === true) return user.account.id === plan.externalId ? null : held('account', user.account.id, lower(user.account.primaryEmail));
    if (user.code !== 'account_gone') return notAnswered(`whether ${newEmail} is free`);
    const group = await googleWorkspaceService.groupAt(organizationId, newEmail);
    if (group.ok === false) return notAnswered(`whether ${newEmail} is free`);
    return group.group ? held('group', null, group.group.email) : null;
  }

  // What Microsoft lets a sign-in name be made of.
  if (!/^[A-Za-z0-9'.\-_!#^~]+@/.test(newEmail)) {
    return refusal(400, 'invalid_request', `Microsoft 365 takes only letters without accents, digits and ' . - _ ! # ^ ~ before the @. ${NOTHING_CHANGED}`);
  }
  try {
    const own = (await microsoftGraphService.getVerifiedDomains()).find((d) => d.name === domain && d.isVerified);
    if (!own) return notVerified();
    if (plan.names.includes('sign_in_name') && own.authenticationType === 'Federated' && domain !== domainOf(plan.live.signInName) && !plan.live.hasFederationId) {
      return refusal(409, 'domain_not_verified', `${domain} signs people in through another identity provider, and Microsoft moves only accounts that provider knows to it. ${NOTHING_CHANGED}`);
    }
    const other = (await microsoftGraphService.addressHolders(newEmail)).find((h) => h.id.toLowerCase() !== plan.externalId.toLowerCase());
    return other ? held(other.kind === 'user' ? 'account' : 'group', other.id, other.display_name) : null;
  } catch (error: any) {
    logger.warn('Could not check an address with Microsoft 365', { organizationId, error: error?.message });
    return notAnswered(`whether ${newEmail} is free`);
  }
}

/** Asks the vendor for the change. Null when it accepted; else what it said, and its status when it gave one. */
async function askForChange(organizationId: string, plan: AccountPlan, newEmail: string): Promise<{ status?: number; message: string } | null> {
  try {
    if (plan.source === 'google_workspace') {
      const done = await answered(googleWorkspaceService.renameUserPrimaryEmail(organizationId, plan.externalId, newEmail));
      return done.success ? null : { message: done.error || 'no reason given', ...(done.status ? { status: done.status } : {}) };
    }
    await answered(microsoftGraphService.updateUser(plan.externalId, {
      ...(plan.names.includes('sign_in_name') ? { sign_in_name: newEmail } : {}),
      ...(plan.names.includes('email') ? { email: newEmail } : {}),
    }));
    return null;
  } catch (error: any) {
    const status = Number(error?.statusCode);
    return { message: error?.message || 'no reason given', ...(status >= 100 && status <= 599 ? { status } : {}) };
  }
}

/** The address a person takes from their leading account: its mail address, or its sign-in name when it has none. */
const leadingAddress = (names: AccountNamesNow): string => names.email ?? names.signInName;

interface Changed { result: AccountResult; now: AccountNamesNow | null }

/** Changes one account, then asks what it is called now: the outcome is what the vendor shows, not what it answered. */
async function changeAccount(organizationId: string, plan: AccountPlan, newEmail: string): Promise<Changed> {
  const vendor = plan.source === 'google_workspace' ? 'Google' : 'Microsoft';
  const problem = await askForChange(organizationId, plan, newEmail);
  const read = await readAccount(organizationId, plan.source, plan.externalId);
  const live = read.ok ? read.live : null;
  const value = (names: LiveNames) => ({ sign_in_name: names.signInName, email: names.email });
  const wanted = (names: LiveNames) => plan.names.filter((name) => value(names)[name] === newEmail);
  const others = live && live.addresses.filter((a) => a !== newEmail);
  const base = { source: plan.source, external_id: plan.externalId, names: plan.names, old_emails: plan.oldEmails, new_email: newEmail, other_addresses: others };
  const said = (outcome: AccountOutcome, message: string, now: AccountNamesNow | null = null): Changed => ({ result: { ...base, outcome, message }, now });
  const as = (names: AccountNameKind[]) => ({
    signInName: names.includes('sign_in_name') || plan.source === 'google_workspace' ? newEmail : plan.live.signInName,
    email: names.includes('email') ? newEmail : plan.live.email,
  });

  if (!problem || (live && wanted(live).length === plan.names.length)) {
    const kept = plan.oldEmails.filter((a) => others?.includes(a));
    const lost = plan.oldEmails.filter((a) => !kept.includes(a));
    // Accepted, but still shown under the old name: the read is behind.
    const settled = !!live && wanted(live).length === plan.names.length;
    return said('changed', [
      `${vendor} changed ${plan.names.length === 2 ? 'the sign-in name and the email address' : plan.names[0] === 'sign_in_name' ? 'the sign-in name' : 'the address'} to ${newEmail}.`,
      kept.length && settled ? `The account keeps ${listed(kept)} as well, so mail to it still arrives.` : '',
      !settled ? `${vendor} does not show it everywhere yet.`
        : lost.length ? `${vendor} does not show ${listed(lost)} on the account${plan.source === 'google_workspace' ? ' yet' : ', so mail to it may not arrive'}.` : '',
      plan.source === 'microsoft_365' && plan.staysBecause ? plan.staysBecause : '',
    ].filter(Boolean).join(' '), settled ? { ...as(plan.names), addresses: live.addresses } : as(plan.names));
  }

  const why = problem.message.replace(/\.?$/, '.');
  const part = live ? wanted(live) : [];
  if (live && part.length > 0) {
    return said('not_changed', `${vendor} changed only the ${part[0] === 'email' ? 'email address' : 'sign-in name'} to ${newEmail}. The rest was not changed: ${why}`, { ...as(part), addresses: live.addresses });
  }
  // A 4xx is a refusal. After anything else the change can still have been made, although the account does not show it.
  if (problem.status && problem.status >= 400 && problem.status < 500 && problem.status !== 408) {
    const role = plan.source === 'microsoft_365' && problem.status === 403
      ? ' Microsoft lets an app change the address of someone with an administrator role only when the app itself holds a high enough role.' : '';
    return said('not_changed', `${vendor} refused the change: ${why}${role} The account still has ${listed(plan.oldEmails)}.`);
  }
  return said('unknown', `${vendor} did not confirm the change (${why.slice(0, -1)}), so it is not known whether the address changed${live ? `; it still showed ${listed(plan.oldEmails)} just now` : ''}. Save the same address again: Helios looks first, and changes only what is left.`);
}

/** Held while a person, or a new address, is part of a change. Null when another change holds one of them. */
async function alone<T>(keys: string[], work: () => Promise<T>): Promise<T | null> {
  const client = await db.getClient();
  const held: string[] = [];
  let broken = false;
  try {
    for (const key of keys) {
      const got = await client.query(`SELECT pg_try_advisory_lock(hashtext('helios.email_change'), hashtext($1)) AS got`, [key]);
      if (!got.rows[0]?.got) return null;
      held.push(key);
    }
    return await work();
  } finally {
    for (const key of held) {
      await client.query(`SELECT pg_advisory_unlock(hashtext('helios.email_change'), hashtext($1))`, [key]).catch((error: Error) => {
        // The lock goes with its connection.
        broken = true;
        logger.warn('Could not release an email change lock; closing its connection', { error: error.message });
      });
    }
    client.release(broken);
  }
}

/** The link was corrected while the account was being changed, so the person is not the account's any more. */
class LinkChangedError extends Error {}
class Rehearsed extends Error {}

interface ToStore { person: Person; newEmail: string; signInChanges: boolean; held: HeldAddress[]; former: string[]; accounts: Array<{ source: PlatformSource; externalId: string; now: AccountNamesNow }> }

/** Everything Helios keeps of the address, in one transaction. */
async function store(organizationId: string, change: ToStore): Promise<RemovedEntries> {
  const { person, newEmail } = change;
  // As storeAccountLink: a link is not corrected meanwhile.
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('helios.account_link:' || $1))`, [organizationId]);
  for (const { source, externalId, now } of change.accounts) await storeAccountNames(organizationId, source, externalId, now);
  const links = (await db.query(
    `SELECT source, external_id FROM platform_accounts WHERE organization_id = $1 AND person_id = $2 AND platform_state <> 'deleted'`,
    [organizationId, person.id],
  )).rows as Array<{ source: PlatformSource; external_id: string }>;
  if (change.accounts.some((a) => !links.some((l) => l.source === a.source && l.external_id.toLowerCase() === a.externalId.toLowerCase()))) {
    throw new LinkChangedError();
  }
  if (lower(person.email) !== newEmail) await updatePerson(person.id, { email: newEmail });
  if (change.signInChanges) await db.query(`UPDATE accounts SET email = $2 WHERE person_id = $1 AND status <> 'deleted'`, [person.id, newEmail]);
  return moveKeptByAddress({
    organizationId, personId: person.id, googleId: person.links.google_workspace ?? null, held: change.held, former: change.former, newEmail,
    arrives: lower(person.email) !== newEmail,
  });
}

/** Records the accounts' own names when the person keeps their address; the next sync writes what cannot be written here. */
async function storeWhatVendorsHave(organizationId: string, accounts: ToStore['accounts']): Promise<void> {
  for (const { source, externalId, now } of accounts) {
    await storeAccountNames(organizationId, source, externalId, now)
      .catch((e: Error) => logger.warn('Could not store the names of a changed account', { source, externalId, error: e.message }));
  }
}

/** Runs `store`, again when the database asked for that (another write held the same rows). */
async function storeNow(organizationId: string, change: ToStore): Promise<RemovedEntries> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.inTransaction(() => store(organizationId, change));
    } catch (error: any) {
      if (attempt === 3 || !['40P01', '40001'].includes(error?.code)) throw error;
    }
  }
}

/** Why the database would not take the new address, in words. */
function storeRefusal(error: any, newEmail: string): EmailChangeRefusal | null {
  if (error instanceof LinkChangedError) {
    return refusal(409, 'account_link_changed', `This person was linked to another account just now. ${NOTHING_CHANGED} Try again.`);
  }
  if (error?.code === '23505') return refusal(409, 'email_held', `${newEmail} belongs to someone else in Helios. ${NOTHING_CHANGED}`);
  if (error?.code === '23514' && /^sign-in rules/.test(error.message ?? '')) {
    return refusal(409, 'sign_in_rule', `The sign-in rules for ${domainOf(newEmail)} do not allow the role this person has in Helios. ${NOTHING_CHANGED}`);
  }
  return null;
}

/** Writes the change and takes it back, so what the database refuses is known before a vendor is asked. */
async function rehearse(organizationId: string, change: ToStore): Promise<EmailChangeRefusal | null> {
  try {
    await db.inTransaction(async () => {
      await store(organizationId, change);
      throw new Rehearsed();
    });
  } catch (error: any) {
    if (error instanceof Rehearsed) return null;
    const refused = storeRefusal(error, change.newEmail);
    if (!refused) throw error;
    return refused;
  }
  return null;
}

/** The new address in the form it is stored, or why it is none. */
export function newAddress(value: unknown): string | EmailChangeRefusal {
  const email = typeof value === 'string' ? lower(value) : '';
  // The database takes no control characters in text (a NUL), and no address has one.
  return isEmailFormat(email) && !/[\u0000-\u001f\u007f]/.test(email) ? email
    : refusal(400, 'invalid_request', 'email must be a full email address, such as name@example.com.');
}

export async function changeEmail(request: EmailChangeRequest): Promise<EmailChangeAnswer> {
  const newEmail = newAddress(request.newEmail);
  if (typeof newEmail !== 'string') return newEmail;
  const given = request.confirmed ?? null;
  const confirmed = isConfirmation(given) ? given : null;
  if (given !== null && !confirmed) {
    return refusal(400, 'invalid_request', `${CONFIRM_FIELD} must be sent back exactly as the reply gave it in details.${CONFIRM_FIELD}. ${NOTHING_CHANGED}`);
  }
  const answer = await alone([`${request.organizationId}:${request.personId}`, `${request.organizationId}:${newEmail}`], () => change(request, newEmail, confirmed));
  return answer ?? refusal(409, 'email_change_running',
    `Another change of this person's email, or to ${newEmail}, is being made right now. ${NOTHING_CHANGED} Look at the person again in a moment.`);
}

async function change(request: EmailChangeRequest, newEmail: string, confirmed: AccountToChange[] | null): Promise<EmailChangeAnswer> {
  const { organizationId, actorAccountId, personId, mayChangeAccounts } = request;
  const person = await loadPerson(organizationId, personId);
  if (!person) return refusal(404, 'not_found', 'User not found');
  if (person.deleted_at) return refusal(409, 'person_deleted', `${person.name} is deleted in Helios. Restore them first. ${NOTHING_CHANGED}`);

  const links = Object.entries(person.links) as Array<[PlatformSource, string]>;
  if (links.length > 0 && !mayChangeAccounts) {
    return refusal(403, 'forbidden', 'This person has a Google Workspace or Microsoft 365 account, and the address they sign in there with changes too. That needs the accounts:write permission.', { permission: 'accounts:write' });
  }
  const signIn = heliosSignIn(person, newEmail, mayChangeAccounts);
  if (isRefusal(signIn)) return signIn;
  const heldHere = await heldInHelios(organizationId, actorAccountId, personId, newEmail);
  if (heldHere) return heldHere;

  // Each linked account as it is now. Google first: it leads.
  const accounts: Array<{ source: PlatformSource; externalId: string; live: LiveNames }> = [];
  for (const source of ['google_workspace', 'microsoft_365'] as const) {
    const linked = person.links[source];
    if (!linked) continue;
    const externalId = source === 'google_workspace' ? asGoogleAccountId(linked) : asMicrosoftAccountId(linked);
    if (!externalId) return refusal(409, 'not_linked', `${NOT_AN_ACCOUNT_ID} ${NOTHING_CHANGED}`);
    const read = await readAccount(organizationId, source, externalId, 'rename');
    if (read.ok === false) return unread(source, read);
    accounts.push({ source, externalId, live: read.live });
  }

  // The target rule, about the person and everyone these accounts' ids and addresses name.
  const people = await peopleNamed(actorAccountId, [personId, ...accounts.flatMap((a) => [a.externalId, ...a.live.addresses])]);
  const decision = decideTarget(people);
  if (decision.code === 'not_found') return refusal(404, 'not_found', 'User not found');
  if (!decision.ok) {
    return refusal(decision.status!, decision.code!, `One of this person's accounts belongs to someone whose account you cannot change. ${askedOf(decision.code)} ${NOTHING_CHANGED}`);
  }

  const former = new Set([lower(person.email), ...(await formerAddresses(organizationId, personId))]);
  const google = accounts.find((a) => a.source === 'google_workspace');
  if (google) former.add(google.live.signInName);
  former.delete('');
  former.delete(newEmail);
  const plans = accounts.map((a) => planAccount(a.source, a.externalId, a.live, a === accounts[0], former, newEmail));
  const lead = plans[0];
  // The address of a person follows the leading account, so when that one cannot change, nothing does.
  if (lead && lead.names.length === 0 && lead.live.signInName !== newEmail && lead.live.email !== newEmail) {
    return refusal(409, 'account_not_changeable', `${lead.staysBecause ?? ''} ${NOTHING_CHANGED}`.trim());
  }
  const toChange = plans.filter((plan) => plan.names.length > 0);
  for (const plan of toChange) {
    const refused = await answered(refusedAtVendor(organizationId, plan, newEmail)).catch((error: Error) => {
      if (!(error instanceof NoAnswer)) throw error;
      return refusal(502, 'upstream_error', `${NAME[plan.source]} did not answer whether ${newEmail} can be used. ${NOTHING_CHANGED} Try again.`);
    });
    if (refused) return refused;
  }

  // What is kept under the address the person has now is theirs, and what an earlier change left behind.
  const held: HeldAddress[] = [
    ...[person.email, google?.live.signInName].map((email): HeldAddress => ({ email: email ?? '', before: null })),
    ...(await addressesLeftBehind(organizationId, personId)),
  ];
  const names = (plan: AccountPlan): AccountNamesNow => ({
    signInName: plan.source === 'google_workspace' || plan.names.includes('sign_in_name') ? newEmail : plan.live.signInName,
    email: plan.names.includes('email') ? newEmail : plan.live.email,
  });
  const change: ToStore = {
    person, newEmail, signInChanges: signIn?.changes === true, held, former: [...former],
    accounts: plans.map((plan) => ({ source: plan.source, externalId: plan.externalId, now: names(plan) })),
  };
  const refused = await rehearse(organizationId, change);
  if (refused) return refused;

  const wanted = toChange.map((plan) => toConfirm(plan, newEmail));
  const others = plans.filter((plan) => plan.names.length === 0);
  const warning = people.some((p) => p.personId !== personId) ? 'One of the addresses of these accounts is another person\'s in Helios.' : null;
  if (wanted.length > 0 && !isConfirmed(confirmed, wanted)) {
    const stays = (plan: AccountPlan) => (plan.staysBecause ? `The ${NAME[plan.source]} account stays as it is. ${plan.staysBecause}` : `The ${NAME[plan.source]} account has ${newEmail} already.`);
    return refusal(409, 'account_confirmation_required', [
      `This changes more than Helios.`,
      ...toChange.map((plan) => consequences(plan, newEmail)),
      ...others.map(stays),
      signIn?.message ?? '',
      warning ?? '',
      'Nothing is changed until you confirm.',
    ].filter(Boolean).join(' '), {
      old_email: person.email, new_email: newEmail, confirm_field: CONFIRM_FIELD, [CONFIRM_FIELD]: wanted,
      accounts: plans.map((plan) => ({
        source: plan.source, external_id: plan.externalId, will_change: plan.names.length > 0,
        message: plan.names.length > 0 ? consequences(plan, newEmail) : stays(plan),
      })),
      helios_sign_in: signIn, warning,
    });
  }

  const audit = await request.audit({
    action: EMAIL_CHANGE_ACTION, targetType: 'person', targetId: personId, targetIdentifier: person.email ?? newEmail,
    changesBefore: {
      email: person.email, new_email: newEmail, accounts: wanted, ...(signIn?.changes ? { helios_sign_in: person.account!.email } : {}),
    },
  });
  if (!audit) return refusal(500, 'internal_error', AUDIT_REFUSAL);
  return makeChange(organizationId, change, plans, signIn, audit);
}

async function makeChange(
  organizationId: string, change: ToStore, plans: AccountPlan[], signIn: HeliosSignIn | null, audit: OpenAudit,
): Promise<EmailChangeAnswer> {
  const { person, newEmail } = change;
  const results: AccountResult[] = [];
  const toStore: ToStore['accounts'] = [];
  let leadDone = true;
  for (const plan of plans) {
    const base = { source: plan.source, external_id: plan.externalId, names: plan.names, old_emails: plan.oldEmails, new_email: newEmail, other_addresses: null as string[] | null };
    if (plan.names.length === 0) {
      const there = plan.live.signInName === newEmail || plan.live.email === newEmail;
      results.push({ ...base, outcome: there ? 'already_there' : 'stays', other_addresses: plan.live.addresses.filter((a) => a !== newEmail),
        message: [there ? `The account has ${newEmail} already.` : 'Left as it is.', plan.staysBecause ?? ''].filter(Boolean).join(' ') });
      toStore.push({ source: plan.source, externalId: plan.externalId, now: { ...plan.live } });
      continue;
    }
    if (!leadDone) {
      results.push({ ...base, outcome: 'not_tried', message: `Not asked for: the ${NAME[plans[0]!.source]} account comes first, and ${results[0]!.outcome === 'unknown' ? 'its change is not confirmed' : 'it was not changed'}.` });
      continue;
    }
    const { result, now } = await changeAccount(organizationId, plan, newEmail);
    results.push(result);
    if (now || result.outcome === 'not_changed') toStore.push({ source: plan.source, externalId: plan.externalId, now: now ?? { ...plan.live } });
    if (plan.leads) leadDone = leadingAddress(now ?? plan.live) === newEmail;
  }

  const summary = results.map(({ source, external_id, outcome, names, old_emails, new_email, message }) =>
    ({ source, external_id, outcome, names, old_emails, new_email, message }));
  let removed: RemovedEntries | undefined;
  const record = (outcome: Outcome, saved: boolean, error?: string) => audit.done(outcome, {
    changesAfter: { email: saved ? newEmail : person.email, saved_in_helios: saved, accounts: summary, ...(signIn && saved ? { helios_sign_in: signIn.email } : {}), ...(removed ? { removed_entries: removed } : {}) },
    ...(error ? { errorMessage: error } : {}),
  });
  const parts = results.filter((r) => r.outcome !== 'stays').map((r) => `${NAME[r.source]}: ${r.message}`);
  const details = (email: string | null) => ({ person_id: person.id, email, old_email: person.email, new_email: newEmail, accounts: results, helios_sign_in: email === newEmail ? signIn : null });

  if (!leadDone) {
    // A leading account that changed in part is stored as it is; the person keeps their address.
    await storeWhatVendorsHave(organizationId, toStore);
    const { outcome } = results[0]!;
    const message = [...parts, 'The address in Helios was not changed.'].join(' ');
    await record('failure', false, message);
    return outcome === 'unknown'
      ? refusal(502, 'outcome_unknown', message, details(person.email))
      : refusal(409, 'vendor_refused', message, details(person.email));
  }

  try {
    removed = await storeNow(organizationId, { ...change, accounts: toStore });
  } catch (error: any) {
    logger.error('The email changed at the vendor but not in Helios', { personId: person.id, error: error?.message });
    if (error instanceof LinkChangedError) await storeWhatVendorsHave(organizationId, toStore);
    const why = error instanceof LinkChangedError
      ? 'The address in Helios was not changed, because this person was linked to another account meanwhile.'
      : 'Helios could not save the new address. Save it again, or run a sync.';
    const message = [...parts, why].join(' ');
    await record('partial', false, message);
    return refusal(502, 'partially_applied', message, details(person.email));
  }
  if (change.signInChanges) forgetRequestAccess(person.id);
  await cacheService.invalidateDirectory(organizationId)
    .catch((error: Error) => logger.warn('Could not invalidate directory caches after an email change', { organizationId, error: error.message }));

  const left = results.filter((r) => ['not_changed', 'unknown'].includes(r.outcome));
  const message = [
    `The address in Helios is ${newEmail} now.`, ...parts, signIn?.message ?? '',
    left.length ? `To finish ${listed(left.map((r) => NAME[r.source]))}, save the same address again.` : '',
  ].filter(Boolean).join(' ');
  if (left.length > 0) {
    await record('partial', true, left.map((r) => r.message).join(' '));
    return refusal(502, 'partially_applied', message, details(newEmail));
  }
  await record('success', true);
  return { ok: true, result: { person_id: person.id, email: newEmail, old_email: person.email, accounts: results, helios_sign_in: signIn, message } };
}

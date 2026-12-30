/**
 * Whose Gmail mailbox a call acts on: the one place it is decided for email
 * settings, mail delegation and signatures.
 *
 *   person -> their linked Google Workspace account -> its primary address,
 *   as Google gives it for that account in the same request
 *
 * Gmail takes an address, not an id, so the address is read each time and the
 * one Helios has on file is never sent. A person with no linked account has no
 * mailbox here. The target rule (lib/account-guard.ts) is asked about everyone
 * the account's id and addresses name, for reading the settings as for
 * changing them: what a mailbox forwards, answers and shares is private.
 *
 * The mail settings of the admin account Helios connects with can be read but
 * not changed, as its other settings are not changed either.
 */
import { db } from '../database/connection.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { askedOf, checkKnownTarget, decideTarget, peopleNamed, peopleNamedByEach, type TargetFacts } from './account-guard.js';
import { delegationSubject, inWorkspaceDomains, personSubject } from './google-delegation-subject.js';
import {
  asGoogleAccountId, linkedId, NOT_AN_ACCOUNT_ID, type GoogleAccount, type GoogleAccountId, type GooglePrimaryAddress,
} from './vendor-account.js';

export interface Mailbox {
  readonly id: GoogleAccountId;
  /** The account's primary address, as Google gave it in this request. */
  readonly address: GooglePrimaryAddress;
}

export interface MailboxRefusal { ok: false; status: number; code: string; message: string }
export type MailboxAnswer = { ok: true; mailbox: Mailbox } | MailboxRefusal;
export type DelegateAnswer = { ok: true; address: GooglePrimaryAddress } | MailboxRefusal;

type Use = 'read' | 'change' | 'offboard';
type LiveAccount = { ok: true; account: GoogleAccount; addresses: string[]; suspended: boolean };

const refusal = (status: number, code: string, message: string): MailboxRefusal => ({ ok: false, status, code, message });

const NOT_LINKED = 'This person is not linked to a Google Workspace account, so there is no mailbox to act on. Link the account first.';
const DELEGATE_OUTSIDE = 'The delegate must belong to one of this organization\'s verified Workspace domains.';

/** Why an account could not be used, as the routes answer it. `gone` is the status when Google has no such account. */
function unread(answer: { code: string; message: string }, use: Use, gone = 502): MailboxRefusal {
  switch (answer.code) {
    case 'not_configured':
      return refusal(409, 'not_configured', 'Google Workspace is not configured for this organization.');
    case 'protected_admin':
      return refusal(409, 'protected_admin', use === 'offboard' ? answer.message
        : 'This is the Google Workspace admin account Helios connects with. Its mail settings cannot be changed from Helios; change them in Gmail. Nothing was changed.');
    case 'account_gone':
      return refusal(gone, gone === 404 ? 'not_found' : 'upstream_error', answer.message);
    default:
      return refusal(502, 'upstream_error', answer.message);
  }
}

/** `action` makes the Google service refuse the admin account Helios connects with. */
const actionFor = (use: Use) => ({ read: undefined, change: 'change the mail settings of', offboard: 'offboard' })[use];

async function usable(organizationId: string, live: LiveAccount): Promise<MailboxAnswer> {
  const { id, primaryEmail } = live.account;
  const who = await personSubject(organizationId, primaryEmail);
  if (who.refusal) return refusal(who.refusal.status, who.refusal.code, who.refusal.message);
  return { ok: true, mailbox: { id, address: primaryEmail } };
}

/** Why the caller may not act on this account: the target rule for everyone it names. A name Helios does not know is nobody's. */
export async function refusedOnAccount(
  actorAccountId: string, live: { account: GoogleAccount; addresses: string[] },
): Promise<MailboxRefusal | null> {
  return refusedOnPeople(await peopleNamed(actorAccountId, namesOf(live)));
}

type NamedAccount = { account: GoogleAccount; addresses: string[] };
const namesOf = (live: NamedAccount): string[] => [live.account.id, ...live.addresses];

/** `people` is everyone an account's names belong to. */
function refusedOnPeople(people: TargetFacts[]): MailboxRefusal | null {
  const decision = people.length > 0 ? decideTarget(people) : { ok: true };
  return decision.ok ? null
    : refusal(decision.status!, decision.code!, `This Google Workspace account belongs to someone whose account you cannot change. ${askedOf(decision.code)}`);
}

async function linkedAccount(organizationId: string, personId: string, use: Use): Promise<LiveAccount | MailboxRefusal> {
  const linked = await linkedId(organizationId, personId, 'google_workspace', db);
  if (!linked) return refusal(409, 'not_linked', NOT_LINKED);
  const id = asGoogleAccountId(linked);
  if (!id) return refusal(409, 'not_linked', NOT_AN_ACCOUNT_ID);
  const live = await googleWorkspaceService.readAccount(organizationId, id, actionFor(use));
  return live.ok === false ? unread(live, use) : live;
}

/** The person's mailbox, for work Helios does on its own (a signature it deploys): nobody is asking, so no target rule. */
export async function linkedMailbox(organizationId: string, personId: string): Promise<MailboxAnswer> {
  const live = await linkedAccount(organizationId, personId, 'read');
  return live.ok === false ? live : usable(organizationId, live);
}

/** The person's mailbox, for a request about them. The route has asked the target rule about the person already. */
export async function personMailbox(
  organizationId: string, personId: string, actorAccountId: string, use: Use,
): Promise<MailboxAnswer> {
  const live = await linkedAccount(organizationId, personId, use);
  if (live.ok === false) return live;
  return (await refusedOnAccount(actorAccountId, live)) ?? usable(organizationId, live);
}

/**
 * The account an address names. Google says which account has the address now.
 * When it is the address of a person in Helios, that must be their linked
 * account: an address that moved to someone else at Google does not follow the
 * name on file. An address Google no longer knows still names the person.
 * Also for an offboarding asked for by MTP, which names people by address.
 */
export async function accountNamed(organizationId: string, address: string, use: Use): Promise<LiveAccount | MailboxRefusal> {
  const onFile = (await db.query(
    `SELECT id, google_workspace_id FROM person_directory
      WHERE organization_id = $1 AND lower(email) = lower($2) AND deleted_at IS NULL`,
    [organizationId, address],
  )).rows as Array<{ id: string; google_workspace_id: string | null }>;
  const live = await googleWorkspaceService.readAccountAt(organizationId, address, actionFor(use));
  if (live.ok === false) {
    return live.code === 'account_gone' && onFile.length === 1
      ? linkedAccount(organizationId, onFile[0]!.id, use)
      : unread(live, use, 404);
  }
  if (onFile.length === 0 || onFile.some((p) => p.google_workspace_id === live.account.id)) return live;
  if (onFile.every((p) => !asGoogleAccountId(p.google_workspace_id))) {
    return refusal(409, 'not_linked', onFile.some((p) => p.google_workspace_id) ? NOT_AN_ACCOUNT_ID : NOT_LINKED);
  }
  return refusal(409, 'account_mismatch',
    'At Google this address belongs to another account than the one this person is linked to in Helios. Nothing was changed. Run a directory sync, then try again.');
}

/**
 * A mailbox named by its address. One that belongs to nobody in Helios (a
 * shared mailbox, one not synced yet) is allowed on the permission alone.
 */
export async function namedMailbox(
  organizationId: string, address: string, actorAccountId: string, use: Use,
): Promise<MailboxAnswer> {
  const known = await checkKnownTarget(actorAccountId, address);
  if (!known.ok) return refusal(known.status!, known.code!, known.error!);
  const who = await delegationSubject(organizationId, address);
  if (who.refusal) return refusal(who.refusal.status, who.refusal.code, who.refusal.message);
  const live = await accountNamed(organizationId, address, use);
  if (live.ok === false) return live;
  return (await refusedOnAccount(actorAccountId, live)) ?? usable(organizationId, live);
}

/**
 * The person who is given access to a mailbox, named by an address. Receiving
 * access is not being acted on, so the target rule is not asked: an owner may
 * be a delegate. Gmail takes only an account of the same organization, by its
 * primary address, and Helios gives a mailbox only to someone it knows: the
 * account must be linked to a person here. A suspended account cannot
 * use Gmail, so it is refused.
 */
export async function mailDelegate(organizationId: string, named: unknown, mailboxId: GoogleAccountId): Promise<DelegateAnswer> {
  const address = typeof named === 'string' ? named.trim() : '';
  const workspace = await delegationSubject(organizationId);
  if (workspace.refusal) return refusal(workspace.refusal.status, workspace.refusal.code, workspace.refusal.message);
  if (!(await inWorkspaceDomains(organizationId, workspace.domain, address))) {
    return refusal(400, 'delegate_outside_workspace', DELEGATE_OUTSIDE);
  }
  const live = await accountNamed(organizationId, address, 'read');
  if (live.ok === false) {
    return live.code === 'not_linked'
      ? refusal(409, 'delegate_not_linked', 'The delegate is not linked to a Google Workspace account in Helios. Link their account first.')
      : live;
  }
  if (live.account.id === mailboxId) return refusal(400, 'invalid_request', 'The delegate is the person whose mailbox this is. Choose someone else.');
  if (live.suspended) {
    return refusal(409, 'delegate_suspended', 'The delegate\'s Google Workspace account is suspended, so they could not open the mailbox. Choose someone else, or restore their account first.');
  }
  const person = await db.query(
    `SELECT 1 FROM person_directory WHERE organization_id = $1 AND google_workspace_id = $2 AND deleted_at IS NULL`,
    [organizationId, live.account.id],
  );
  if (person.rows.length === 0) {
    return refusal(409, 'delegate_not_linked', 'Nobody in Helios is linked to the delegate\'s Google Workspace account. Run a directory sync, then try again.');
  }
  return { ok: true, address: live.account.primaryEmail };
}

export interface LinkedMailboxes {
  mailboxes: GooglePrimaryAddress[];
  /** The people whose mailbox is not among them, by the address Helios has, and why. */
  errors: Array<{ mailbox: string; error: string }>;
}

/**
 * The mailboxes of everyone linked to Google Workspace whom the caller may act
 * on, at the addresses Google lists for them now (one listing and one question
 * to the target rule, not one of each per person).
 */
export async function linkedMailboxes(
  organizationId: string, actorAccountId: string,
): Promise<{ ok: true; list: LinkedMailboxes } | MailboxRefusal> {
  const people = (await db.query(
    `SELECT email, google_workspace_id FROM person_directory
      WHERE organization_id = $1 AND google_workspace_id IS NOT NULL
      ORDER BY email`,
    [organizationId],
  )).rows as Array<{ email: string; google_workspace_id: string }>;
  const list: LinkedMailboxes = { mailboxes: [], errors: [] };
  if (people.length === 0) return { ok: true, list };

  const who = await delegationSubject(organizationId);
  if (who.refusal) return refusal(who.refusal.status, who.refusal.code, who.refusal.message);
  const listed = await googleWorkspaceService.getUsers(organizationId, who.domain, who.subject, 500, { allPages: true });
  if (!listed.success || !listed.users) {
    return refusal(502, 'upstream_error', 'Helios could not read the accounts from Google Workspace. Try again.');
  }
  const accounts = new Map(listed.users.map((user) => [user.id, user]));
  const linked = people.map(({ email, google_workspace_id }): { email: string; id: GoogleAccountId | null; live: NamedAccount | null } => {
    const id = asGoogleAccountId(google_workspace_id);
    const user = id ? accounts.get(id) : undefined;
    if (!id || !user) return { email, id, live: null };
    const address = user.primaryEmail as GooglePrimaryAddress;
    const addresses = [address, ...(user.aliases ?? []), ...(user.nonEditableAliases ?? [])];
    return { email, id, live: { account: { id, primaryEmail: address }, addresses } };
  });
  const named = await peopleNamedByEach(actorAccountId, linked.map(({ live }) => (live ? namesOf(live) : [])));
  linked.forEach(({ email, id, live }, i) => {
    if (!live) {
      list.errors.push({ mailbox: email, error: id ? 'Google Workspace does not list this person\'s linked account. Run a directory sync.' : NOT_AN_ACCOUNT_ID });
    } else if (refusedOnPeople(named[i]!)) {
      list.errors.push({ mailbox: email, error: 'You cannot see the mail settings of this person.' });
    } else {
      list.mailboxes.push(live.account.primaryEmail);
    }
  });
  return { ok: true, list };
}

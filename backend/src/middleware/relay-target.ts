/**
 * The target rule (lib/account-guard.ts) for a relayed call, asked about the
 * accounts relay-reading.ts found in it and the one Google acts as.
 *
 * An account named by the id Helios has linked to a person is known. One named
 * by an address, or that Helios does not know, is read at the vendor once
 * before a change: the rule is asked about the id and every address the vendor
 * answers with, and the change is sent to that id where the vendor takes one.
 * When the address is now another account's than the one Helios has for it, or
 * the account cannot be read, nothing is sent; when the vendor has no such
 * account its own answer goes back to the caller.
 */
import { checkProxyTargets, linkedAccounts } from '../lib/account-guard.js';
import { inParallel } from '../lib/in-parallel.js';
import { asMicrosoftAccountId, readGoogleAccount, readGoogleAccountAt, asGoogleAccountId, readMicrosoftAccount } from '../lib/vendor-account.js';
import { isAPersons, RELAYED_RENAME, renames, type AccountNames } from './relayed-rename.js';
import { fromGraphAccountNames, GRAPH_ACCOUNT_NAMES_SELECT } from '../lib/microsoft-graph-user.js';
import { assertAccountIsNotTheAdmin } from '../services/admin-protection.js';
import type { PlatformSource } from '../lib/person-store.js';
import { withIds, type NamedAccount, type RelayReading } from './relay-reading.js';

export interface VendorAnswer { status: number; data: unknown }

/** The vendor, as a relay reaches it. */
export interface RelayVendor {
  source: PlatformSource;
  /** A read made for Helios itself. Any status is an answer; it throws when there is none. */
  read(path: string, query?: Record<string, string>): Promise<VendorAnswer>;
  /** Google only. */
  google?: {
    /** The account Helios connects with. */
    adminEmail: string;
    /** The account the caller asked to act as. */
    actingAs: string | null;
    /** Whether an address is in none of the workspace's domains. False when they could not be read. */
    isOutside(address: string): Promise<boolean>;
  };
}

export type RelayDecision =
  | {
    ok: true;
    path: string;
    body: unknown;
    /** How Helios's own copy may know the account in the path. */
    userKeys: string[];
    /** The group member the call adds, changes or removes, by its id where it was read; null when it names none. */
    memberKey: string | null;
    /** Ids read at the vendor for this call. */
    accountIds: string[];
  }
  | { ok: false; status: number; code: string; message: string; reason: string }
  /** The vendor's own answer: it has no such account. */
  | { ok: false; status: number; answer: unknown; reason: string };

type Lookup =
  | { found: 'yes'; id: string; primary: string; addresses: string[]; names: AccountNames }
  | { found: 'no' | 'outside'; answer: VendorAnswer | null }
  | { found: 'unread'; message: string };

const GONE = 404;
/** Accounts read at the vendor at the same time, for a call that names several. */
const READS_AT_ONCE = 10;
const CALENDARS = /@(?:[a-z0-9.-]+\.)?calendar\.google\.com$/i;

/** The vendor's own answer, on record as when the call itself had got it. */
const notThere = (answer: VendorAnswer): RelayDecision =>
  ({ ok: false, status: answer.status, answer: answer.data, reason: `Request failed with status code ${answer.status}` });

export async function decideRelayed(
  reading: RelayReading, call: { actor: string | null; organizationId: string | undefined; body: unknown; vendor: RelayVendor },
): Promise<RelayDecision> {
  const { actor, organizationId, body, vendor } = call;
  const google = vendor.google;
  const vendorName = google ? 'Google Workspace' : 'Microsoft 365';

  // Everyone the call is about: the account Google acts as, then those it names.
  interface Asked { account: NamedAccount; key: string; removesAccess: boolean }
  const asked: Asked[] = [];
  const ask = (account: NamedAccount, removesAccess = false) => {
    const key = account.key ?? google?.actingAs ?? google?.adminEmail ?? '';
    if (key && !asked.some((a) => a.key === key && a.account.segment === account.segment && !account.reference)) asked.push({ account, key, removesAccess });
  };
  if (google?.actingAs || (reading.family?.asSubject && reading.changes)) ask({ key: null, kind: 'user' });
  reading.accounts.forEach((account, i) => ask(account, i === 0 && reading.removesAccess));

  const rule = (names: string[], removesAccess: boolean) => checkProxyTargets(actor, organizationId, names, { removesAccess });
  const refused = async (names: string[], removesAccess: boolean): Promise<RelayDecision | null> => {
    const d = await rule(names, removesAccess);
    if (d.ok) return null;
    return { ok: false, status: d.status ?? 403, code: d.code ?? 'target_refused', message: d.error ?? 'You cannot change this person.', reason: `target-denied: ${d.code}` };
  };
  const unread = (message: string): RelayDecision => ({ ok: false, status: 502, code: 'lookup_failed', message, reason: 'target-unread' });

  for (const removesAccess of [true, false]) {
    const no = await refused(asked.filter((a) => a.removesAccess === removesAccess).map(({ key }) => key), removesAccess);
    if (no) return no;
  }
  const member = reading.about === 'members' || reading.about === 'member' ? reading.accounts.find((a) => a.kind === 'member') : undefined;
  const typed = { ok: true as const, memberKey: member?.key ?? null, path: reading.path, body, userKeys: reading.user === null ? [] : [reading.user], accountIds: [] as string[] };
  if (!reading.acts) return typed;

  // A thing that belongs to people: whose it is.
  if (reading.entity) {
    const { holds = [], nobodys, someones } = reading.family!;
    const unreadable = (why: string) => unread(`Helios could not read whose this is from ${vendorName}, so nothing was done (${why}). Try again.`);
    let answer: VendorAnswer;
    try { answer = await vendor.read(reading.entity.path); } catch { return unreadable('it did not answer'); }
    if (answer.status === GONE) return notThere(answer);
    const data = answer.data as Record<string, unknown> | null;
    const readable = answer.status < 400 && !!data && typeof data === 'object';
    const free = readable ? nobodys?.(data) : undefined;
    const owners = readable && !free ? holds.flatMap((field) => fieldAt(data, field)).filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];
    if (free === false && someones) return { ok: false, status: 400, code: 'refused_shape', message: someones, reason: 'someones-site' };
    // Where one can be nobody's the vendor says so; elsewhere an empty field does.
    if (!readable || (nobodys ? !free && owners.length === 0 : !holds.some((field) => fieldAt(data, field) !== undefined))) {
      return unreadable(readable ? 'the answer does not say' : `it answered ${answer.status}`);
    }
    const no = await refused(owners, false);
    if (no) return no;
    // Its id is enough to find an account by.
    const byId = owners.filter((key) => (google ? asGoogleAccountId(key) : asMicrosoftAccountId(key)));
    for (const key of byId.length > 0 ? byId : owners) ask({ key, kind: 'member' });
  }

  // A linked account named by its id needs no reading, except to tell whether it
  // is the one Helios connects with, and which address it has before it is given
  // another. Nor does the account Helios itself connects as.
  const linked = await linkedAccounts(organizationId, vendor.source, asked.map(({ key }) => key));
  const linkedTo = (key: string) => linked.get(key.toLowerCase());
  const isKnown = ({ account, key }: Asked) => linkedTo(key)?.includes(key.toLowerCase()) || (account.key === null && !google?.actingAs && !!linkedTo(key));
  const isRemoved = (a: Asked) => a.removesAccess && !!google;
  const isRenamed = (a: Asked) => reading.names.length > 0 && a.account === reading.accounts[0];
  const toRead = asked.filter((a) => (a.account.kind !== 'calendar' || (a.key.includes('@') && !CALENDARS.test(a.key)))
    && (isRemoved(a) || isRenamed(a) || !isKnown(a)));
  const connected = toRead.find((a) => isRemoved(a) && a.key.toLowerCase() === google!.adminEmail.toLowerCase());
  if (connected) return theAdmin(connected.key, [connected.key], google!.adminEmail)!;

  const reads = new Map<string, Promise<Lookup>>();
  const readOf = async ({ account, key }: Asked): Promise<Lookup> => {
    const name = key.toLowerCase();
    if (!reads.has(name)) reads.set(name, google ? googleAccount(vendor, key) : microsoftAccount(vendor, account, key, reading.names.some(({ of }) => of === 'local')));
    return reads.get(name)!;
  };
  // Nothing is sent when one cannot be read, so the first of those ends the reading.
  let unreadable: string | null = null;
  await inParallel(toRead, READS_AT_ONCE, async (a) => {
    if (unreadable !== null) return;
    const read = await readOf(a);
    if (read.found === 'unread') unreadable ??= read.message;
  });
  if (unreadable !== null) return unread(unreadable);

  const ids = new Map<NamedAccount, string>();
  const found: Array<{ a: Asked; read: Lookup & { found: 'yes' } }> = [];
  for (const a of toRead) {
    const read = await readOf(a);
    if (read.found === 'yes') {
      if (linkedTo(a.key)?.includes(read.id.toLowerCase()) === false) {
        return { ok: false, status: 409, code: 'address_moved', reason: 'address-moved',
          message: `In ${vendorName} this address is now another account's than the one Helios has for it. Run a directory sync, or name the account by its id.` };
      }
      found.push({ a, read });
      continue;
    }
    // Someone elsewhere, a group or a device can be a member; an account the call is about has to be there.
    if (a.account.kind === 'member' || a.account.kind === 'calendar' || reading.family?.mayBeGone) continue;
    if (read.found !== 'unread' && read.answer) return notThere(read.answer);
  }
  let userKeys = typed.userKeys;
  for (const removesAccess of [true, false]) {
    const no = await refused(found.filter(({ a }) => a.removesAccess === removesAccess).flatMap(({ read }) => [read.id, ...read.addresses]), removesAccess);
    if (no) return no;
  }
  for (const { a, read } of found) {
    const no = isRemoved(a) ? theAdmin(read.id, read.addresses, google!.adminEmail) : null;
    if (no) return no;
    if (isRenamed(a) && renames(reading.names, read.names) && await isAPersons(organizationId, vendor.source, read.id)) {
      return { ok: false, status: 409, code: 'use_person_email', message: RELAYED_RENAME, reason: 'use-person-email' };
    }
    ids.set(a.account, read.id);
    if (a.account.key !== null && a.account.key === reading.user) {
      userKeys = a.key.toLowerCase() === read.primary.toLowerCase() ? [a.key, read.id] : [read.id];
    }
  }
  return { ok: true, ...withIds(reading, body, ids), userKeys, memberKey: (member && ids.get(member)) ?? typed.memberKey, accountIds: [...new Set(ids.values())] };
}

/** The value of a field, with a dot between levels. */
const fieldAt = (data: unknown, field: string): unknown =>
  field.split('.').reduce<unknown>((at, name) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[name] : undefined), data);

/** A refusal when this is the account Helios connects to Google with. */
function theAdmin(id: string, addresses: string[], adminEmail: string): RelayDecision | null {
  try {
    assertAccountIsNotTheAdmin({ id, addresses }, adminEmail, 'suspend or delete');
    return null;
  } catch (error) {
    return { ok: false, status: 409, code: 'protected_admin', message: (error as Error).message, reason: 'protected-admin' };
  }
}

/** Google's account with this id or address. */
async function googleAccount(vendor: RelayVendor, key: string): Promise<Lookup> {
  let answer: VendorAnswer | null = null;
  const reader = {
    users: {
      get: async ({ userKey }: { userKey: string }) => {
        try {
          answer = await vendor.read(`admin/directory/v1/users/${encodeURIComponent(userKey)}`, { projection: 'basic' });
        } catch { throw new Error('Google Workspace did not answer'); }
        if (answer.status >= 400) throw Object.assign(new Error(`Google Workspace answered ${answer.status}`), { code: answer.status });
        return { data: answer.data as Record<string, any> };
      },
    },
  };
  const id = asGoogleAccountId(key);
  const read = id ? await readGoogleAccount(reader, id) : await readGoogleAccountAt(reader, key);
  if (read.ok === true) return { found: 'yes', id: read.account.id, primary: read.account.primaryEmail, addresses: read.addresses,
    names: { sign_in: [read.account.primaryEmail], main: [read.account.primaryEmail], local: [] } };
  if (read.code === 'account_gone') return { found: 'no', answer };
  // Google does not say anything about an address of another workspace.
  if ((answer as VendorAnswer | null)?.status === 403 && await vendor.google!.isOutside(key)) return { found: 'outside', answer };
  return { found: 'unread', message: read.message };
}

/** Microsoft's account with this id or sign-in name. A deleted one is read where Microsoft keeps it. */
async function microsoftAccount(vendor: RelayVendor, account: NamedAccount, key: string, withIdentities: boolean): Promise<Lookup> {
  const unread = (why: string): Lookup => ({ found: 'unread', message: `Helios could not read this account from Microsoft 365, so nothing was done (${why}). Try again.` });
  const deleted = account.kind === 'deleted';
  let answer: VendorAnswer;
  try {
    answer = await vendor.read(`v1.0/${deleted ? 'directory/deletedItems' : 'users'}/${encodeURIComponent(key)}`, deleted ? {} : { $select: `${GRAPH_ACCOUNT_NAMES_SELECT}${withIdentities ? ',identities' : ''}` });
  } catch { return unread('Microsoft 365 did not answer'); }
  if (answer.status === GONE) return { found: 'no', answer };
  if (answer.status >= 400) return unread(`Microsoft 365 answered ${answer.status}`);
  const names = fromGraphAccountNames((answer.data ?? {}) as Record<string, any>);
  // A deleted group or app is nobody's account.
  if (deleted && names.id && !names.sign_in_name) return { found: 'no', answer: null };
  const id = asMicrosoftAccountId(names.id);
  if (!id) return unread('Microsoft gave no account id');
  const read = await readMicrosoftAccount(async () => names, id);
  if (read.ok === false) return { found: 'unread', message: read.message };
  // Microsoft puts the id in front of a deleted account's sign-in name.
  const withoutId = (names: string[]) => (deleted ? [...names, ...names.map((a) => a.replace(/^[0-9a-f]{32}(?=[^@])/, ''))] : names);
  const addresses = withoutId(read.addresses);
  const asked = key.toLowerCase();
  if (asked !== id && !addresses.includes(asked)) return unread('Microsoft answered with a different account');
  const signIn = withoutId([read.account.signInName]);
  const identities = (answer.data as { identities?: Array<{ issuerAssignedId?: unknown }> }).identities;
  return {
    found: 'yes', id, primary: read.account.signInName, addresses: [...new Set(addresses)],
    names: {
      sign_in: signIn,
      // Without a mail address the sign-in name is what Helios has as the main one.
      main: names.email ? [names.email] : ['', ...signIn],
      local: (Array.isArray(identities) ? identities : []).map((identity) => String(identity?.issuerAssignedId ?? '')),
    },
  };
}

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
import { checkProxyTargets, holdsOwner, linkedAccounts } from '../lib/account-guard.js';
import { inParallel } from '../lib/in-parallel.js';
import { asMicrosoftAccountId, readGoogleAccount, readGoogleAccountAt, asGoogleAccountId, readMicrosoftAccount } from '../lib/vendor-account.js';
import { isAPersons, RELAYED_RENAME, RENAMES_THE_ADMIN, renames, type AccountNames } from './relayed-rename.js';
import { fromGraphAccountNames, GRAPH_ACCOUNT_NAMES_SELECT, graphAddressFilter } from '../lib/microsoft-graph-user.js';
import { assertAccountIsNotTheAdmin } from '../services/admin-protection.js';
import type { PlatformSource } from '../lib/person-store.js';
import type { Belongs } from './relay-families.js';
import { withIds, type NamedAccount, type RelayReading } from './relay-reading.js';

export interface VendorAnswer { status: number; data: unknown; /** Its Retry-After, when it asks to wait. */ retryAfter?: string }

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
  /** The vendor's own answer: it has no such account, or asks to wait. */
  | { ok: false; status: number; answer: unknown; retryAfter?: string; reason: string };

type Lookup =
  | { found: 'yes'; id: string; primary: string; addresses: string[]; names: AccountNames }
  | { found: 'no' | 'outside'; answer: VendorAnswer | null }
  | { found: 'busy'; answer: VendorAnswer }
  | { found: 'unread'; message: string };

const GONE = 404;
const BUSY = 429;
/** Accounts read at the vendor at the same time, for a call that names several. */
const READS_AT_ONCE = 10;
/** How long the look-ups of one call may take together. */
const LOOK_UPS_MS = 15_000;
const CALENDARS = /@(?:[a-z0-9.-]+\.)?calendar\.google\.com$/i;

/** Runs the look-ups of one call: each gets what is left of the time they share, and none starts after it. */
function sharedTime() {
  const end = Date.now() + LOOK_UPS_MS;
  return async <T>(lookUp: () => Promise<T>): Promise<T> => {
    const late = () => new Error('No answer in time');
    const left = end - Date.now();
    if (left <= 0) throw late();
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([lookUp(), new Promise<never>((_done, fail) => { timer = setTimeout(() => fail(late()), left); })]);
    } finally { clearTimeout(timer); }
  };
}

/** The vendor's own answer, on record as when the call itself had got it. */
const asAnswered = (answer: VendorAnswer): RelayDecision => ({
  ok: false, status: answer.status, answer: answer.data, reason: `Request failed with status code ${answer.status}`,
  ...(answer.retryAfter ? { retryAfter: answer.retryAfter } : {}),
});

export async function decideRelayed(
  reading: RelayReading, call: { actor: string | null; organizationId: string | undefined; body: unknown; vendor: RelayVendor },
): Promise<RelayDecision> {
  const { actor, organizationId, body } = call;
  const inTime = sharedTime();
  const google = call.vendor.google && { ...call.vendor.google, isOutside: (address: string) => inTime(() => call.vendor.google!.isOutside(address)).catch(() => false) };
  const vendor: RelayVendor = { ...call.vendor, read: (path, query) => inTime(() => call.vendor.read(path, query)), ...(google ? { google } : {}) };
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
  if (!reading.acts && reading.ownersOnly === null) return typed;
  // An owner may read anyone's, so there is nothing to find out.
  if (!reading.changes && !reading.family?.secret && await holdsOwner(actor)) return typed;

  // Things that belong to people: whose they are.
  let ownersOnly = reading.ownersOnly;
  // An owner may change anyone's file in Google Drive; elsewhere what cannot be read is not changed.
  const things = reading.family?.path.startsWith('drive/') && await holdsOwner(actor) ? [] : reading.things;
  // Nothing is sent when one cannot be read, so the first of those ends the reading.
  let stopped: RelayDecision | null = null;
  const whose: Known[] = [];
  await inParallel(things, READS_AT_ONCE, async ({ path, id, of }) => {
    if (stopped !== null) return;
    const holders = await holdersOf(vendor, of.at?.(path, id) ?? path, of, of.ownersOnly);
    if ('names' in holders) whose.push(holders);
    else stopped ??= holders.no === null ? unread(`Helios could not read whose this is from ${vendorName}, so nothing was done (${holders.why}). Try again.`) : asAnswered(holders.no);
  });
  if (stopped !== null) return stopped;
  for (const holders of whose) {
    ownersOnly ??= holders.unknown ?? null;
    const no = await refused(holders.names, false);
    if (no) return no;
    // Its id is enough to find an account by.
    const byId = holders.names.filter((key) => (google ? asGoogleAccountId(key) : asMicrosoftAccountId(key)));
    for (const key of byId.length > 0 ? byId : holders.names) ask({ key, kind: 'member' });
  }
  // What is not in a shared drive is the account's Google acts as.
  if (reading.ofSubject && !google?.actingAs && !(whose.length > 0 && whose.every((holders) => holders.names.length === 0))) {
    const no = await refused([google?.adminEmail ?? ''], false);
    if (no) return no;
    ask({ key: null, kind: 'user' });
  }
  if (ownersOnly !== null && !(await holdsOwner(actor))) {
    return { ok: false, status: 403, code: 'owner_only', message: ownersOnly, reason: 'target-denied: owner_only' };
  }

  // A linked account named by its id needs no reading, except to tell whether it
  // is the one Helios connects with, and which address it has before it is given
  // another. Nor does the account Helios itself connects as.
  const linked = await linkedAccounts(organizationId, vendor.source, asked.map(({ key }) => key));
  const linkedTo = (key: string) => linked.get(key.toLowerCase());
  const isKnown = ({ account, key }: Asked) => linkedTo(key)?.includes(key.toLowerCase()) || (account.key === null && !google?.actingAs && !!linkedTo(key));
  const isRemoved = (a: Asked) => !!google && (a.removesAccess || (reading.removesAdmin && a.account === reading.accounts[0]));
  const verb = reading.removesAdmin ? 'take the administrator role from' : 'suspend or delete';
  const isRenamed = (a: Asked) => reading.names.length > 0 && a.account === reading.accounts[0];
  const toRead = asked.filter((a) => (a.account.kind !== 'calendar' || !CALENDARS.test(a.key))
    && (isRemoved(a) || isRenamed(a) || !isKnown(a)));
  const connected = toRead.find((a) => isRemoved(a) && a.key.toLowerCase() === google!.adminEmail.toLowerCase());
  if (connected) return theAdmin(connected.key, [connected.key], google!.adminEmail, verb)!;

  const reads = new Map<string, Promise<Lookup>>();
  const readOf = async ({ account, key }: Asked): Promise<Lookup> => {
    const name = key.toLowerCase();
    if (!reads.has(name)) reads.set(name, google ? googleAccount(vendor, key) : microsoftAccount(vendor, account, key, reading.names.some(({ of }) => of === 'local')));
    return reads.get(name)!;
  };
  await inParallel(toRead, READS_AT_ONCE, async (a) => {
    if (stopped !== null) return;
    const read = await readOf(a);
    if (read.found === 'unread') stopped ??= unread(read.message);
    if (read.found === 'busy') stopped ??= asAnswered(read.answer);
  });
  if (stopped !== null) return stopped;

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
    if (read.found === 'no' || read.found === 'outside') { if (read.answer) return asAnswered(read.answer); }
  }
  let userKeys = typed.userKeys;
  for (const removesAccess of [true, false]) {
    const no = await refused(found.filter(({ a }) => a.removesAccess === removesAccess).flatMap(({ read }) => [read.id, ...read.addresses]), removesAccess);
    if (no) return no;
  }
  for (const { a, read } of found) {
    const no = isRemoved(a) ? theAdmin(read.id, read.addresses, google!.adminEmail, verb) : null;
    if (no) return no;
    if (isRenamed(a) && renames(reading.names, read.names)) {
      if (await isAPersons(organizationId, vendor.source, read.id)) {
        return { ok: false, status: 409, code: 'use_person_email', message: RELAYED_RENAME, reason: 'use-person-email' };
      }
      if (google && theAdmin(read.id, read.addresses, google.adminEmail, verb) && !(await holdsOwner(actor))) {
        return { ok: false, status: 403, code: 'owner_only', message: RENAMES_THE_ADMIN, reason: 'target-denied: owner_only' };
      }
    }
    ids.set(a.account, read.id);
    if (a.account.key !== null && a.account.key === reading.user) {
      userKeys = a.key.toLowerCase() === read.primary.toLowerCase() ? [a.key, read.id] : [read.id];
    }
  }
  return { ok: true, ...withIds(reading, body, ids), userKeys, memberKey: (member && ids.get(member)) ?? typed.memberKey, accountIds: [...new Set(ids.values())] };
}

/** The values of a field, with a dot between levels and [] for each of a list. */
const valuesOf = (data: unknown, field: string): unknown[] => field.split('.').reduce<unknown[]>((at, step) => at.flatMap((holder) => {
  const value = holder && typeof holder === 'object' ? (holder as Record<string, unknown>)[step.replace('[]', '')] : undefined;
  return value === undefined ? [] : step.endsWith('[]') ? (Array.isArray(value) ? value : []) : [value];
}), [data]);

/** Whose something is (relay-families.ts, Belongs). `no`: it could not be read, or the vendor's own answer. */
interface Known { names: string[]; /** Why only an owner may go on: it is not known whose it is. */ unknown?: string }
type Holders = Known | { no: VendorAnswer | null; why: string };

async function holdersOf(vendor: RelayVendor, path: string, of: Belongs, ownersOnly?: string): Promise<Holders> {
  let answer: VendorAnswer;
  try { answer = await vendor.read(path, of.query); } catch { return { no: null, why: 'it did not answer' }; }
  if (answer.status === BUSY) return { no: answer, why: '' };
  if (answer.status === GONE && of.elsewhere) return holdersOf(vendor, of.elsewhere.path, of.elsewhere.of, ownersOnly);
  if (answer.status === GONE && !ownersOnly) return { no: answer, why: '' };
  if (answer.status >= 400) return ownersOnly ? { names: [], unknown: ownersOnly } : { no: null, why: `it answered ${answer.status}` };
  const silent: Holders = { no: null, why: 'the answer does not say' };
  const data = answer.data as Record<string, any> | null;
  if (!data || typeof data !== 'object') return silent;

  const free = of.nobodys?.(data);
  if (free) return { names: [] };
  if (of.next) {
    const next = free === undefined && of.nobodys ? undefined : of.next(data);
    if (next) return holdersOf(vendor, next.path, next.of, ownersOnly);
    return ownersOnly ? { names: [], unknown: ownersOnly } : silent;
  }
  const { holds = [] } = of;
  // A list says so when it is there, empty or not; one that goes on for more pages does not.
  const said = typeof holds === 'function' ? holds(data)
    : holds.some((field) => (field.includes('[]') ? Array.isArray(data[field.split('[]')[0]!]) && !data['@odata.nextLink'] : valuesOf(data, field).length > 0))
      ? holds.flatMap((field) => valuesOf(data, field)).flat() : undefined;
  const names = (said ?? []).filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  if (names.length > 0) return said ? { names } : silent;
  if (ownersOnly) return { names: [], unknown: ownersOnly };
  // Where one can be nobody's the vendor says so; elsewhere an empty field does.
  return said && !of.nobodys ? { names } : silent;
}

/** A refusal when this is the account Helios connects to Google with. */
function theAdmin(id: string, addresses: string[], adminEmail: string, verb: string): RelayDecision | null {
  try {
    assertAccountIsNotTheAdmin({ id, addresses }, adminEmail, verb);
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
  if ((answer as VendorAnswer | null)?.status === BUSY) return { found: 'busy', answer: answer! };
  // Google does not say anything about an address of another workspace.
  if ((answer as VendorAnswer | null)?.status === 403 && await vendor.google!.isOutside(key)) return { found: 'outside', answer };
  return { found: 'unread', message: read.message };
}

/** Microsoft's account with this id or sign-in name. A deleted one is read where Microsoft keeps it. */
async function microsoftAccount(vendor: RelayVendor, account: NamedAccount, key: string, withIdentities: boolean): Promise<Lookup> {
  const unread = (why: string): Lookup => ({ found: 'unread', message: `Helios could not read this account from Microsoft 365, so nothing was done (${why}). Try again.` });
  const deleted = account.kind === 'deleted';
  let answer: VendorAnswer;
  const $select = `${GRAPH_ACCOUNT_NAMES_SELECT}${withIdentities ? ',identities' : ''}`;
  try {
    if (account.anyAddress && !asMicrosoftAccountId(key)) {
      // users/{address} finds an account by its sign-in name only.
      const { status, data, ...rest } = await vendor.read('v1.0/users', { $filter: graphAddressFilter('user', key), $select });
      const all = (data as { value?: unknown } | null)?.value;
      if (status < 400 && !Array.isArray(all)) return unread('the answer does not say');
      if (Array.isArray(all) && all.length > 1) return unread('more than one account has this address');
      answer = status >= 400 ? { status, data, ...rest } : Array.isArray(all) && all[0] ? { status, data: all[0] } : { status: GONE, data: null };
    } else {
      answer = await vendor.read(`v1.0/${deleted ? 'directory/deletedItems' : 'users'}/${encodeURIComponent(key)}`, deleted ? {} : { $select });
    }
  } catch { return unread('Microsoft 365 did not answer'); }
  if (answer.status === GONE) return { found: 'no', answer };
  if (answer.status === BUSY) return { found: 'busy', answer };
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

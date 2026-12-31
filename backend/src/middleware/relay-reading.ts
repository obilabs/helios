/**
 * One reading of a relayed call: the address that is sent, and the accounts
 * the call names. The relays use it for the relay rules, the audit entry, the
 * target rule, the request to the vendor and Helios's own copy, so all of
 * them are about the same thing. What it names comes from the list in
 * relay-families.ts.
 *
 * An address has to have one plain reading. Each part is decoded once; one
 * that a server could take in another way (a backslash, a dot segment, a
 * doubled slash, an encoded slash or control character, an encoded letter in
 * a fixed word) is not passed on.
 *
 * Letter case of the fixed words: Microsoft documents that Graph does not
 * look at it (learn.microsoft.com/graph/traverse-the-graph), so they are sent
 * as Microsoft writes them. Google documents its paths in one spelling and
 * says nothing about others, so another spelling is not passed on.
 */
import { storedId } from '../lib/stored-id.js';
import { asGoogleAccountId } from '../lib/vendor-account.js';
import {
  FAMILIES, HELD, LEADS_TO_PEOPLE, NOBODYS, NOT_LISTED, OF_A_DRIVE, OF_A_PLAN, OF_A_SHARED_DRIVE, OF_AN_OBJECT, ofAFile, OPEN_OF_A_DEVICE, OPEN_OF_A_PERSON, PEOPLE_IN_BODY,
  SEARCHED_BY_ANYONE, SECRET_OF_A_DEVICE, secretsOf, THEIR_OWN,
  type Belongs, type RelayFamily, type RelayProvider,
} from './relay-families.js';

export interface RelayedCall {
  provider: RelayProvider;
  method: string;
  /** Without the relay's own prefix, still percent-encoded. */
  path: string;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, unknown>;
}

export interface NamedAccount {
  /** The id or address, decoded; null for the account Google acts as ("me"). */
  key: string | null;
  kind: 'user' | 'member' | 'deleted' | 'calendar';
  /** Where its id can be written in place of the key: a part of the path, or a Graph reference in the body. */
  segment?: number;
  reference?: { holder: Record<string, unknown>; field: string; from: string };
  /** Microsoft takes any address of the account here, not only its sign-in name. */
  anyAddress?: true;
}

export interface RelayReading {
  /** The address to send. */
  path: string;
  family: RelayFamily | null;
  changes: boolean;
  /** Held to the target rule as an action: a change, or a read of someone's codes, passwords or grants. */
  acts: boolean;
  /** The accounts named, the one the call is mostly about first. */
  accounts: NamedAccount[];
  /** What the call is about that belongs to people: each is read first, to see whose it is. */
  things: Thing[];
  /** Why only an owner may make this call, whoever it is about, or null. */
  ownersOnly: string | null;
  /** Google: a read of what the account Google acts as has, unless `things` finds it in a shared drive. */
  ofSubject: boolean;
  /** The call takes the access of the account in the path away. */
  removesAccess: boolean;
  /** Google: the call takes the administrator role of the account in the path away. */
  removesAdmin: boolean;
  /** The addresses the call gives the first account it names. */
  names: NameSet[];
  group: string | null;
  /** What Helios's own copy follows, or null. */
  about: 'users' | 'user' | 'groups' | 'group' | 'members' | 'member' | null;
  /** The keys in the path: who or what `about` is. */
  user: string | null;
  member: string | null;
  /** Why the call is not passed on, or null. */
  refused: string | null;
}

/** Something that belongs to people: its address and its id, and how to tell whose it is. */
export interface Thing { path: string; id: string; of: Belongs }

/** An address a call gives an account: the one it signs in with, its main one, or another it signs in with. '' takes it away. */
export interface NameSet { of: 'sign_in' | 'main' | 'local'; to: string }

export type RelayReadingResult = ({ ok: true } & RelayReading) | { ok: false; message: string };

/** The most accounts, or devices, one call may name: Microsoft's own limit for adding members (conversationMember: add). */
const MOST_ACCOUNTS = 200;

const PLAIN_PATH = 'This path shape is not passed on. Use a plain path.';
const BY_ITS_ID = 'Name the site or drive by its own id: /sites/{id} or /drives/{id}. Reading /sites/{host}:/{path} gives the id of a site.';
const BY_ITSELF = 'Read this with a plain path, such as /users/{id}/messages, /users/{id}/drive or /groups/{id}/drive.';
const NOT_WHOSE = 'This does not say whose mail, calendar, chats, files or keys it is about, so only an owner can use it.';
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CHANGES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const WITH_BODY = new Set(['POST', 'PUT', 'PATCH']);
/** Other names a Google query can give an account the path already names. */
const NAMES_IN_QUERY = new Set(['userkey', 'memberkey', 'groupkey', 'userid', 'assignedto', 'oldowneruserid', 'calendarid']);
const REFERENCES = 'https://graph.microsoft.com/v1.0/directoryObjects/{id}';

/** Where Graph also takes a key in parentheses: applications(appId='...') is applications/{id}. */
const TAKES_OTHER_KEYS = /^(applications|servicePrincipals|devices|directoryRoles)(\([^()\/]+\))$/i;

interface Segment {
  raw: string;
  text: string;
  /** What it has in brackets, as in name('key') or name(id='key'); null when that is not one key. */
  key?: string | null;
}

/** The key in the brackets of a part of a path. This is the only place that reads one (keyOf finds whose it is). */
function inBrackets(text: string): string | null | undefined {
  const inside = /\((.*)$/s.exec(text)?.[1];
  if (inside === undefined || /^\s*\)?$/.test(inside)) return undefined;
  return /^(?:\w+=)?'?([^()']+)'?\)/.exec(inside)?.[1] ?? null;
}

/** The parts of a path, decoded once, or null when it has no single plain reading. */
function segmentsOf(path: string): Segment[] | null {
  // eslint-disable-next-line no-control-regex
  if (/[\\\x00-\x20\x7f?#]/.test(path)) return null;
  const parts = path.split('/');
  const segments: Segment[] = [];
  for (const [i, raw] of parts.entries()) {
    if (raw === '' && (i !== parts.length - 1 || i === 0)) return parts.length === 1 ? [] : null;
    if (raw === '') continue; // one slash at the end
    let text: string;
    try { text = decodeURIComponent(raw); } catch { return null; }
    // eslint-disable-next-line no-control-regex
    if (text === '.' || text === '..' || /[\/\\\x00-\x1f\x7f]/.test(text)) return null;
    const key = inBrackets(text);
    segments.push({ raw, text, ...(key === undefined ? {} : { key }) });
  }
  return segments;
}

/** True when the address library sends this path as it is written. */
const sentAsWritten = (path: string): boolean => {
  try { return new URL(`https://vendor.example/${path}`).pathname === `/${path}`; } catch { return false; }
};

const PLACEHOLDER = /^\{(\w+)\}$/;
const compiled = new Map<RelayFamily, Array<{ placeholder?: string; words?: string[]; rest?: true }>>();
function patternOf(family: RelayFamily) {
  let pattern = compiled.get(family);
  if (!pattern) {
    pattern = family.path.split('/').map((part) => {
      if (part === '**') return { rest: true as const };
      const placeholder = PLACEHOLDER.exec(part)?.[1];
      return placeholder ? { placeholder } : { words: part.split('|') };
    });
    compiled.set(family, pattern);
  }
  return pattern;
}

interface Match { family: RelayFamily; /** The listed word for each fixed part. */ words: Map<number, string>; keys: Array<{ name: string; at: number }>; restAt: number }

/** Graph's namespace, in full or by its alias: before an action, or before the name of a type. */
const NAMESPACE = /^(?:microsoft\.)?graph\./i;
/** A Graph word without its namespace: microsoft.graph.assignLicense is assignLicense. */
const graphWord = (text: string) => text.replace(NAMESPACE, '');

function match(provider: RelayProvider, segments: Segment[]): Match | null {
  for (const family of FAMILIES[provider]) {
    const pattern = patternOf(family);
    const open = pattern[pattern.length - 1]!.rest === true;
    if (open ? segments.length < pattern.length - 1 : segments.length !== pattern.length) continue;
    const found: Match = { family, words: new Map(), keys: [], restAt: open ? pattern.length - 1 : segments.length };
    const fits = pattern.every((part, i) => {
      if (part.rest) return true;
      if (part.placeholder) { found.keys.push({ name: part.placeholder, at: i }); return true; }
      const text = segments[i]!.text;
      const said = provider === 'microsoft' && i > 0 ? graphWord(text) : text;
      const word = part.words!.find((w) => w.toLowerCase() === said.toLowerCase());
      if (word === undefined) return false;
      found.words.set(i, text.slice(0, text.length - said.length).toLowerCase() + word);
      return true;
    });
    if (fits) return found;
  }
  return null;
}

const wordOf = (segment: Segment | undefined) => graphWord(segment?.text ?? '').replace(/[(:].*$/, '').toLowerCase();

/** After which a colon opens the path of a file, as in root:/a/b: or items/{id}:/a, or of a site ({host}:/a). */
const TAKES_A_PATH = /^(items|children|special|following|bundles|recent|sites|followedsites)$/;
/** For each part of a Graph path, whether it is in the name of a file or a site (`root:/a/b:/content`). */
function inNames(segments: Segment[]): boolean[] {
  let inside = false;
  return segments.map(({ text }, i) => {
    const was = inside;
    if (text.endsWith(':')) inside = !was && (/^(root|approot|driveitem)$/.test(wordOf(segments[i])) || TAKES_A_PATH.test(wordOf(segments[i - 1])));
    return was;
  });
}
/** The fixed words of a Graph path, without the names of files inside it. */
const graphWords = (segments: Segment[]): string[] => { const named = inNames(segments); return segments.filter((_segment, i) => !named[i]).map(wordOf); };
/** The first part from `at` that is not the name of a type. */
const pastTypes = (segments: Segment[], at: number) => { while (NAMESPACE.test(segments[at]?.text ?? '')) at++; return at; };
/** What follows a collection in Graph and is not the id of one of them. */
const NO_ID = /^(\$.*|delta|getall\w*|add|remove|count|executeaction|movedevicestoou|bulk\w*)$/;

/** One key in brackets: ('...') or (id='...'). A function names what it is given: (token='...'). */
const ONE_KEY = /\((?:id=)?'/i;

/**
 * The id of the one meant in the Graph collection at `i`, and the part that
 * ends with it: the part after the collection, or a key in brackets, after the
 * collection or after the name of a type. users/{id}, users('{id}'),
 * users/microsoft.graph.user/{id} and users/microsoft.graph.user('{id}') are
 * the same. null: the path names none.
 */
function keyOf(segments: Segment[], i: number): { key: string; raw: string; at: number; bracketed: boolean } | null {
  let at = i;
  while (segments[at] && (at === i || NAMESPACE.test(segments[at]!.text)) && (segments[at]!.key === undefined || (NO_ID.test(wordOf(segments[at])) && !ONE_KEY.test(segments[at]!.text)))) at++;
  const found = segments[at];
  if (!found) return null;
  const bracketed = at === i || NAMESPACE.test(found.text);
  const key = bracketed ? found.key : found.text;
  const next = segments[at + 1];
  // Brackets that are not one key, or a second key for the same one.
  if (typeof key !== 'string' || (next && NAMESPACE.test(next.text) && ONE_KEY.test(next.text))) throw new Refused(PLAIN_PATH);
  return { key, raw: bracketed ? encodeURIComponent(key) : found.raw, at, bracketed };
}

/** The person a Graph path starts from, users/{id} or users('{id}') and the same for directoryObjects, and where the rest of the path begins. */
function personOf(segments: Segment[]): { key: string; at: number; rest: number } | null {
  if (!/^(users|directoryobjects)$/.test(wordOf(segments[0]))) return null;
  const found = keyOf(segments, 0);
  if (!found) return null;
  let rest = found.at + 1;
  while (/^(user|directoryobject|agentuser)$/.test(wordOf(segments[rest])) && NAMESPACE.test(segments[rest]!.text)) rest++;
  return { key: found.key, at: found.at, rest };
}

/** Each thing of a person's (relay-families.ts, HELD) that a Graph path goes through, by its id, and where its id ends. */
function heldIn(segments: Segment[]): Array<{ held: typeof HELD[string]; id: string; raw: string; end: number }> {
  const all: ReturnType<typeof heldIn> = [];
  const named = inNames(segments);
  for (let i = 0; i < segments.length; i++) {
    const word = wordOf(segments[i]);
    // A list can have any title, one of these words too; printers are shared too; tasks and plans are Planner's; devices have their own area.
    const held = named[i] || (i > 0 && (wordOf(segments[i - 1]) === 'lists' || word === 'shares')) || (/^(plans|tasks|buckets)$/.test(word) && !segments.slice(0, i).some((s) => wordOf(s) === 'planner'))
      || (word === 'devices' && i > 0 && !(personOf(segments) && i === personOf(segments)!.rest)) || !Object.hasOwn(HELD, word) ? undefined : HELD[word];
    if (!named[i] && word === 'getbypath') {
      // The site it starts from is not the one it leads to.
      if (all.at(-1)?.end === i - 1) all.pop();
      while (i + 1 < segments.length && !segments[i]!.text.includes(')')) i++;
      all.push({ held: HELD['sites']!, id: ':', raw: '', end: i });
      continue;
    }
    const found = held ? keyOf(segments, i) : null;
    if (held && found && (found.bracketed || !NO_ID.test(found.key.toLowerCase().replace(/\(.*$/, '')))) {
      i = found.at;
      // {host}:/{path}: goes on to the next colon, or to the end.
      if (held.root === 'sites' && !found.bracketed && found.key.endsWith(':')) while (i + 1 < segments.length && !segments[++i]!.text.endsWith(':'));
      all.push({ held, id: found.key, raw: found.raw, end: i });
    }
  }
  return all;
}

/** Whose mail, calendar, files, chats or keys a Graph path is about. */
interface Whose {
  person: ReturnType<typeof personOf>;
  things: Thing[];
  /** It is in an area that is nobody's. */
  nobodys: boolean;
  /** It goes on through someone else (a manager, a member): whose it is then, the path does not say. */
  through: boolean;
}
const isPast = (word: string) => LEADS_TO_PEOPLE.has(word) || /^(users?|principal)$/.test(word);
function whoseIn(segments: Segment[], typed: (end: number) => string, reads: { shown: string[]; expands?: boolean } | null): Whose {
  const person = personOf(segments);
  const shown = reads?.shown ?? [];
  const words = graphWords(segments);
  const things: Thing[] = [];
  // A list of keys says which there are, not what they are.
  const listed = /^(devicelocalcredentials|recoverykeys)$/.test(wordOf(segments.at(-1))) && segments.at(-1)!.key === undefined;
  const secret = [...words.slice(0, listed ? -1 : undefined), ...shown].some((word) => SECRET_OF_A_DEVICE.test(word)) || (listed && shown.some((word) => /^(key|credentials)$/.test(word)));
  for (const { held, id, raw, end } of heldIn(segments)) {
    const next = wordOf(segments[pastTypes(segments, end + 1)] ?? segments[end + 1]);
    const isRead = !reads || held.reads === 'all' || (held.reads === 'secrets' && (secret || (next !== '' && !NO_ID.test(next) && !OPEN_OF_A_DEVICE.has(next))));
    if (isRead) {
      const path = (id.includes(':') && held.root === 'sites') || id.startsWith('(') ? typed(end).replace(/:$/, '') : `v1.0/${held.root}/${raw}`;
      things.push({ path, id, of: reads && held.reads === 'secrets' ? secretsOf(held.of) : held.of });
    }
  }
  const past = words.findIndex((word, i) => i >= (person?.rest ?? 1) && isPast(word) && words[i - 1] !== 'lists');
  const through = past >= 0 && (shown.some((word) => THEIR_OWN.has(word)) || words.slice(past + 1).some((word) => THEIR_OWN.has(word)));
  const [first = '', second = '', third = ''] = words;
  const nobodys = [first, `${first}/${second}`, `${first}/${second}/${third}`].some((area) => NOBODYS.has(area))
    // Of an area where only some is nobody's, $expand can show the rest; a roster's plans are its members'.
    && !(reads?.expands && [`${first}/`, `${first}/${second}/`].some((area) => NOBODYS.has(area) && `${words.join('/')}/` === area))
    && !(first === 'planner' && [...words.slice(2), ...shown].includes('plans'));
  return { person, things, through, nobodys: nobodys && !(secret && things.length === 0 && !person) };
}

const encodesPlainText = (raw: string) => /%(?:3[0-9]|4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a])/i.test(raw);

/** A calendar's id is an address: someone's own, or the calendar's. */
const isCalendarKey = (text: string): boolean => /^[^\s@%/\\?]+@[^\s@%/\\?]+$/.test(text) || asGoogleAccountId(text) === text;
const CALENDAR_ID = 'Name a calendar by its id, which is an address, or as primary.';

const hasNul = (value: unknown): boolean => (typeof value === 'string' ? value.includes('\0')
  : !!value && typeof value === 'object' && Object.entries(value).some(([name, held]) => name.includes('\0') || hasNul(held)));

/** Whether `text` can be the id or address of an account, read the same way by everyone. */
function isAccountKey(provider: RelayProvider, text: string): boolean {
  if (!text || text !== text.trim() || /[\s\\/?;:,()<>"]/.test(text) || /%[0-9a-f]{2}/i.test(text)) return false;
  return provider === 'google' || !(text.startsWith('$') || NAMESPACE.test(text));
}

/** A Graph id written with braces or without hyphens, as Graph writes it; anything else as it is. */
function plainKey(provider: RelayProvider, text: string): string {
  const id = provider === 'microsoft' && (/[{}]/.test(text) || !text.includes('-')) ? storedId(text) : null;
  return id ?? text;
}

/** A field name as the vendors compare it: Google also takes user_id for userId, OData also takes @id for @odata.id. */
const fieldName = (name: string) => name.toLowerCase().replace(/_/g, '').replace('@odata.', '@');
const baseName = (name: string) => fieldName(name).replace(/[@[.].*$/, '');

class Refused extends Error {}

type Found = { value: string; holder: Record<string, unknown>; field: string };

/** The values a body has at `where` (relay-families.ts), whatever their letter case. */
function valuesAt(body: unknown, where: string): Found[] {
  // "user@bind" is one name; a dot separates levels.
  const steps = where.split('.');
  const eachOfAList = steps.some((step) => step.endsWith('[]'));
  let at: unknown[] = [body];
  for (const [i, step] of steps.entries()) {
    const list = step.endsWith('[]');
    const name = fieldName(list ? step.slice(0, -2) : step);
    const next: unknown[] = [];
    const found: Found[] = [];
    for (const holder of at) {
      if (!holder || typeof holder !== 'object' || Array.isArray(holder)) continue;
      const before = found.length;
      for (const [field, value] of Object.entries(holder)) {
        if (fieldName(field) !== name || value === null || value === undefined || value === '') continue;
        if (i < steps.length - 1) next.push(...(Array.isArray(value) ? value : [value]));
        else {
          for (const one of list && Array.isArray(value) ? value : [value]) {
            if (typeof one !== 'string' && typeof one !== 'number') throw new Refused(`"${field}" must be the id or address of one account.`);
            found.push({ value: String(one), holder: holder as Record<string, unknown>, field });
          }
        }
      }
      if (eachOfAList && !list && i === steps.length - 1 && found.length === before) throw new Refused(`Name each member with ${step.replace('@bind', '@odata.bind')}.`);
    }
    if (i === steps.length - 1) return found;
    at = next;
  }
  return [];
}

/** The object a Graph reference is to. */
function referencedKey(value: string): string {
  const found = /^https:\/\/graph\.microsoft\.com\/(?:v1\.0|beta)\/(?:\$metadata#)?[a-z]+(?:\/([^/?#()]+)|\('([^/?#()']+)'\))$/i.exec(value);
  let key = '';
  try { key = decodeURIComponent(found?.[1] ?? found?.[2] ?? ''); } catch { /* not a reference */ }
  if (!isAccountKey('microsoft', key)) throw new Refused(`Name the account as ${REFERENCES}.`);
  return key;
}

const WATCH_PLAINLY = 'Name the resource with a plain path, such as users/{id}/messages.';
/** What a change notification is about: the person, the things of theirs, or something that does not say whose it is. */
function watched(resource: string): { user?: string; things: Thing[]; unknown?: true } {
  const segments = segmentsOf(resource.split('?')[0]!.replace(/^\//, ''));
  if (!segments || segments.length === 0) throw new Refused(WATCH_PLAINLY);
  const { person, things, nobodys, through } = whoseIn(segments, (end) => `v1.0/${segments.slice(0, end + 1).map(({ raw }) => raw).join('/')}`, { shown: [] });
  const words = graphWords(segments);
  if (words[0] === 'me' || through || (person ? !isAccountKey('microsoft', person.key) : words.slice(1).includes('users'))) throw new Refused(WATCH_PLAINLY);
  return { ...(person ? { user: person.key } : {}), things, ...(person || things.length > 0 || nobodys ? {} : { unknown: true }) };
}

const NOT_WATCHED = 'This subscription does not say whose mail, chats or files it is about, so only an owner can change it.';
/** A subscription is about its resource. */
const OF_A_SUBSCRIPTION: Belongs = {
  nobodys: (subscription) => {
    try { const { user, things, unknown } = watched(String(subscription['resource'] ?? '')); return !user && things.length === 0 && !unknown; } catch { return false; }
  },
  next: (subscription) => {
    try {
      const { user, things } = watched(String(subscription['resource'] ?? ''));
      const thing = things.at(-1);
      return thing ? { path: thing.of.at?.(thing.path, thing.id) ?? thing.path, of: thing.of } : user ? { path: `v1.0/users/${encodeURIComponent(user)}`, of: { query: { $select: 'id' }, holds: ['id'] } } : undefined;
    } catch { return undefined; }
  },
  ownersOnly: NOT_WATCHED,
};
/** Actions that show the calendars or the mail settings of the people the body names. */
const ASKED_ABOUT: Record<string, string> = { getschedule: 'schedules[]', getmailtips: 'emailaddresses[]', findmeetingtimes: 'attendees[].emailaddress.address' };
/** The address in one of those, which can be written as in a mail header: "Name <a@b>", smtp:a@b. */
function addressIn(value: string): string {
  const address = (/<([^<>]*)>\s*$/.exec(value)?.[1] ?? value).trim().replace(/^smtp:/i, '').trim();
  if (!isAccountKey('microsoft', address)) throw new Refused('Name each person by one address.');
  return address;
}

const KIND_OF: Record<string, NamedAccount['kind']> = { user: 'user', member: 'member', deleted: 'deleted', calendar: 'calendar' };
const ABOUT: Record<RelayProvider, Record<string, RelayReading['about']>> = {
  google: {
    'admin/directory/v1/users': 'users', 'admin/directory/v1/users/{user}': 'user',
    'admin/directory/v1/groups': 'groups', 'admin/directory/v1/groups/{group}': 'group',
    'admin/directory/v1/groups/{group}/members': 'members', 'admin/directory/v1/groups/{group}/members/{member}': 'member',
  },
  microsoft: { users: 'users', 'users/{user}': 'user', groups: 'groups', 'groups/{group}': 'group' },
};

/** The addresses the body gives the account (relay-families.ts, `names`). */
function namesSet(family: RelayFamily, body: unknown): NameSet[] {
  const sets: NameSet[] = [];
  const text = (value: unknown) => (typeof value === 'string' ? value : value === null || value === undefined ? '' : JSON.stringify(value));
  const fieldOf = (holder: unknown, name: string) =>
    (holder && typeof holder === 'object' ? Object.entries(holder).filter(([field]) => fieldName(field) === name.toLowerCase()).map(([, value]) => value) : []);
  const yes = (values: unknown[]) => values.some((value) => value === true || /^true$/i.test(String(value)));
  for (const [name, of] of Object.entries(family.names ?? {})) {
    for (const value of fieldOf(body, name)) {
      const entries: unknown[] = Array.isArray(value) ? value : [value];
      if (of === 'emails') {
        // Google: the entry marked as the primary one.
        for (const entry of entries) if (yes(fieldOf(entry, 'primary'))) sets.push({ of: 'sign_in', to: text(fieldOf(entry, 'address')[0]) });
      } else if (of === 'identities') {
        // Microsoft: a userPrincipalName identity sets the user's userPrincipalName; a federated one is another provider's.
        for (const entry of entries) {
          const type = text(fieldOf(entry, 'signInType')[0]).toLowerCase();
          if (type !== 'federated') sets.push({ of: type === 'userprincipalname' ? 'sign_in' : 'local', to: text(fieldOf(entry, 'issuerAssignedId')[0]) });
        }
      } else if (of === 'invited') {
        if (yes(fieldOf(body, 'resetRedemption'))) sets.push({ of: 'main', to: text(value) });
      } else {
        sets.push({ of, to: text(value) });
      }
    }
  }
  return sets;
}

/** Whether a body sets `field` to true. */
const turnsOn = (body: unknown, field: string) =>
  !!body && typeof body === 'object' && Object.entries(body).some(([name, value]) => fieldName(name) === field && /^true$/i.test(String(value)));

/** Whether every kind a Microsoft search asks for is one of these. */
function onlyFor(body: unknown, kinds: Set<string>): boolean {
  const field = (holder: unknown, name: string) => Object.entries(holder && typeof holder === 'object' ? holder : {}).filter(([n]) => fieldName(n) === name).flatMap(([, v]) => v as unknown);
  const requests = field(body, 'requests');
  return requests.length > 0 && requests.every((request) => {
    const asked = field(request, 'entitytypes');
    return asked.length > 0 && asked.every((kind) => typeof kind === 'string' && kinds.has(kind.toLowerCase()));
  });
}

/** The drive a file is copied or moved to: parentReference names it by its id, or in the folder's path. */
function foldersIn(body: unknown, path: string): Thing[] {
  const ids = valuesAt(body, 'parentReference.driveId').map(({ value }) => value);
  for (const { value } of valuesAt(body, 'parentReference.path')) {
    const drive = /^\/?(?:drives\/([^/:%]+)|drive)(?:\/root:?|$)/i.exec(value);
    if (!drive) throw new Refused('Name the folder by parentReference.driveId and parentReference.id.');
    if (drive[1]) ids.push(drive[1]);
  }
  // The one the file is in is judged already.
  return ids.filter((id) => !path.toLowerCase().includes(`/drives/${encodeURIComponent(id).toLowerCase()}/`) && !path.includes(`/drives/${id}/`))
    .map((id) => ({ path: `v1.0/drives/${encodeURIComponent(id)}`, id, of: OF_A_DRIVE }));
}

/** Whether the body turns the account off. */
function turnsOff(provider: RelayProvider, body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  return Object.entries(body).some(([name, value]) => {
    const field = fieldName(name);
    if (provider === 'google') return (field === 'suspended' || field === 'archived') && value !== null && !/^false$/i.test(String(value));
    return field === 'accountenabled' && !/^true$/i.test(String(value));
  });
}

/** Reads a relayed call. `ok: false`: its path has no single plain reading. */
export function readRelayed(call: RelayedCall): RelayReadingResult {
  try { return readCall(call); } catch (error) {
    if (error instanceof Refused) return { ok: false, message: error.message };
    throw error;
  }
}

function readCall(call: RelayedCall): RelayReadingResult {
  const { provider, body } = call;
  const method = call.method.toUpperCase();
  const all = segmentsOf(call.path);
  if (!all) return { ok: false, message: PLAIN_PATH };

  // Graph's version comes first and is not part of the list.
  const versioned = provider === 'microsoft';
  const version = versioned ? all[0]?.raw.toLowerCase() : undefined;
  const known = !versioned || version === 'v1.0' || version === 'beta';
  const segments = versioned && known ? all.slice(1) : all;
  const otherKey = versioned ? TAKES_OTHER_KEYS.exec(segments[0]?.raw ?? '') : null;
  if (otherKey) segments.splice(0, 1, ...otherKey.slice(1).map((raw) => ({ raw, text: raw })));
  const found = known && segments.length > 0 ? match(provider, segments) : null;
  const changes = !READS.has(method);

  const reading: RelayReading = {
    path: call.path, family: found?.family ?? null, changes, acts: changes, accounts: [], things: [], ownersOnly: null, ofSubject: false,
    removesAccess: false, removesAdmin: false, names: [], group: null, about: null, user: null, member: null, refused: null,
  };
  const refuse = (message: string) => { reading.refused ??= message; };

  // The address to send: fixed words as the vendor writes them, everything else as it came.
  const sent = segments.map(({ raw }) => raw);
  if (found) {
    for (const [at, word] of found.words) {
      const { raw, text } = segments[at]!;
      if (encodesPlainText(raw) || (provider === 'google' && raw !== word)) return { ok: false, message: PLAIN_PATH };
      if (text !== word || raw !== text) sent[at] = word;
    }
    for (const { name, at } of found.keys) {
      if (name === 'any' || name === 'calendar' || name === 'entity') continue;
      const written = provider === 'microsoft' ? keyOf(segments, at - 1) : null;
      const { text, raw } = written?.at === at ? { text: written.key, raw: written.raw } : segments[at]!;
      const key = plainKey(provider, text);
      if (key !== segments[at]!.text) { segments[at] = { raw: key === text ? raw : key, text: key }; sent[at] = segments[at]!.raw; }
    }
  } else if (all.some(({ raw }) => encodesPlainText(raw))) {
    return { ok: false, message: PLAIN_PATH };
  }
  const addressOf = (parts: string[], end = '') =>
    [...(versioned && known ? [version!] : []), ...(otherKey ? [parts.slice(0, 2).join(''), ...parts.slice(2)] : parts)].join('/') + end;
  reading.path = addressOf(sent, call.path.endsWith('/') ? '/' : '');
  if (!sentAsWritten(reading.path)) return { ok: false, message: PLAIN_PATH };

  // How the call is made, whatever it is about.
  if (hasNul(call.query) || hasNul(body)) return { ok: false, message: 'The query and the body cannot contain the character U+0000.' };
  for (const name of Object.keys(call.headers ?? {})) {
    if (/^x-(http-)?method(-override)?$/i.test(name)) refuse('A method given in a header is not passed on. Send the call with that method.');
  }
  const query = Object.entries(call.query ?? {});
  if (query.some(([name]) => /^\$http/i.test(name) || /method-?override/i.test(name))) refuse('A method given in the query is not passed on. Send the call with that method.');
  if (changes && !CHANGES.has(method)) refuse(`The relay passes on GET, POST, PUT, PATCH and DELETE, not ${method}.`);

  const family = found?.family;
  if (family?.refused && (changes || /batch/.test(family.path))) refuse(family.refused);
  const words = provider === 'microsoft' ? graphWords(segments) : [];

  // A file in Google Drive is its owner's, whatever is done with it.
  const [, , kind, id] = provider === 'google' && family?.path.startsWith('drive/') ? segments.map(({ text }) => text) : [];
  const only = (name: string) => query.filter(([key]) => key === name).map(([, value]) => value)[0];
  if (kind === 'files' && id && !/^(generateCseToken|trash)$/.test(id)) reading.things.push({ path: reading.path, id, of: ofAFile(id, only('useDomainAdminAccess') === 'true') });

  if (!changes) {
    if (family?.secret) reading.acts = true;
    if (provider === 'google' && !/^(admin|apps|groups|licensing|gmail|calendar|drive)$/.test(segments[0]?.text ?? '') && !/^v1\/(policies|groups|devices|customers)(\/|$)/.test(reading.path) && segments.length > 0) {
      if (family?.asSubject) reading.acts = true; else reading.ownersOnly = NOT_WHOSE;
    }
    if (provider === 'google' && /^(gmail|calendar|drive)$/.test(segments[0]?.text ?? '')) {
      // Someone's mail, calendars and files. Without a name in the path they are the account's Google acts as.
      reading.acts = family?.path !== 'calendar/v3/colors';
      reading.ofSubject = reading.acts && !family?.reads;
      const drive = only('driveId') ?? only('teamDriveId');
      if (kind === 'drives' || kind === 'teamdrives' || (kind === 'files' && id === 'generateIds')) reading.acts = reading.ofSubject = false;
      else if (kind === 'files' && id) { /* judged by its owner, above */ } else if (typeof drive === 'string' && drive && (kind === 'changes' || (kind === 'files' && (only('corpora') === 'drive' || only('corpora') === 'teamDrive') && only('corpus') === undefined))) {
        reading.things.push({ path: `drive/v3/drives/${encodeURIComponent(drive)}`, id: drive, of: OF_A_SHARED_DRIVE });
      }
    }
    if (provider === 'microsoft') {
      const expanded = query.filter(([name]) => /^\$?expand$/i.test(name)).map(([, value]) => JSON.stringify(value)).join();
      const secret = /authentication|oauth2permissiongrants/i;
      if (secret.test(expanded)) {
        if (family?.path === 'users/{user}') reading.acts = true;
        else refuse('Read this for one person at a time: /users/{id}/authentication or /users/{id}/oauth2PermissionGrants.');
      }
      const beneathSomeone = words.includes('authentication') || (/^(users|groups)$/.test(words[0] ?? '') && words.includes('oauth2permissiongrants'));
      if (beneathSomeone && !family?.secret && words[0] !== 'me') {
        refuse('Read this with a plain path: /users/{id}/authentication or /users/{id}/oauth2PermissionGrants.');
      }

      // Someone's mail, calendar, contacts, chats, notes, tasks and files, and the secrets of their devices.
      const shown = query.filter(([name]) => /^\$?(expand|select)$/i.test(name)).map(([, value]) => JSON.stringify(value).toLowerCase()).join().split(/[^a-z]+/);
      const theirs = shown.some((name) => THEIR_OWN.has(name));
      const { person, things, nobodys, through } = whoseIn(segments, (end) => addressOf(sent.slice(0, end + 1)), { shown, expands: expanded !== '' });
      const [next = '', ...later] = person ? segments.slice(person.rest).map(wordOf) : [];
      if (through || (theirs && (shown.some(isPast) || (!person && /^(users|directoryobjects)$/.test(words[0] ?? ''))))) refuse(BY_ITSELF);
      if (person && (next === '' ? theirs : (!/^\$/.test(next) && !OPEN_OF_A_PERSON.has(next)) || later.some((word) => THEIR_OWN.has(word)))) {
        reading.acts = true;
        if (!isAccountKey(provider, person.key)) refuse(BY_ITSELF);
        else if (!family?.path.startsWith('users/{user}') || person.at !== 1) reading.accounts.push({ key: plainKey(provider, person.key), kind: 'user' });
      }
      if (things.length > 0) { reading.acts = true; reading.things.push(...things); }
      if (!person && things.length === 0 && segments.length > 0 && (!nobodys || (theirs && words[0] === 'sites'))) reading.ownersOnly = NOT_WHOSE;
    }
  } else {
    if (Array.isArray(body)) refuse('The body must be one object, not a list.');
    if (provider === 'microsoft' && segments.slice(0, 2).some(({ text }) => /^(users|groups)\(/i.test(text))) {
      refuse('Address the group or user by /groups/{id} or /users/{id}, not by key in parentheses.');
    }
    if (!family) refuse(NOT_LISTED);
    if (family && provider === 'microsoft') {
      const beyond = graphWords(segments.slice(found!.restAt));
      if (beyond.some((word) => LEADS_TO_PEOPLE.has(word))) refuse(NOT_LISTED);
      // From one site to another, or to a drive of it.
      if (family.path === 'sites/{any}/**' && segments[2] && !/^drives$/i.test(segments[2].text) && beyond.some((word) => /^(sites|drives|getbypath)$/.test(word))) refuse(BY_ITS_ID);
      // Whatever comes after a drive, a site, a chat, a device or a plan is its holder's.
      for (const thing of whoseIn(segments, (end) => addressOf(sent.slice(0, end + 1)), null).things) {
        if (thing.id.includes(':') && !/^v1\.0\/chats\//.test(thing.path)) refuse(BY_ITS_ID);
        reading.things.push(thing);
      }
      const plan = WITH_BODY.has(method) && words[0] === 'planner' ? Object.entries(body ?? {}).find(([name]) => fieldName(name) === 'planid')?.[1] : undefined;
      if (typeof plan === 'string' && plan) reading.things.push({ path: `v1.0/planner/plans/${encodeURIComponent(plan)}`, id: plan, of: OF_A_PLAN });
      if (family.path === 'directoryObjects/{member}') reading.things.push({ path: `v1.0/directoryObjects/${encodeURIComponent(segments[1]!.text)}`, id: segments[1]!.text, of: OF_AN_OBJECT });
      const subscription = words[0] === 'subscriptions' ? keyOf(segments, 0) : null;
      if (subscription) reading.things.push({ path: `v1.0/subscriptions/${subscription.raw}`, id: subscription.key, of: OF_A_SUBSCRIPTION });
      const lists = WITH_BODY.has(method) && body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
      const list = lists.find((name) => PEOPLE_IN_BODY.has(baseName(name)) && !family.body?.some((b) => b.startsWith(`${fieldName(name)}[]`)));
      if (list) refuse(`${list} is not passed on. Create or change the group, then add each member with groups/{id}/members/$ref.`);
      if (family.path.endsWith('$ref') && query.some(([name]) => /^[$@]?(odata\.)?id$/i.test(name))) {
        refuse('Remove a member with groups/{id}/members/{memberId}/$ref.');
      }
    }
  }
  if (provider === 'google' && reading.acts && query.some(([name]) => NAMES_IN_QUERY.has(baseName(name)))) {
    refuse('Name the account in the path, not in the query.');
  }

  // Whom it names.
  if (family) {
    reading.about = ABOUT[provider][family.path] ?? null;
    if (words[1] !== undefined && words[2] === 'members' && family.path === 'groups/{group}/members|owners/$ref') reading.about = 'members';
    if (words[2] === 'members' && family.path === 'groups/{group}/members|owners/{member}/$ref') reading.about = 'member';
    const judged = reading.acts || family.reads === true;
    // Gmail, Calendar and licences name an account by its address only.
    const takesId = provider === 'microsoft' || family.path.startsWith('admin/directory/v1/');
    for (const { name, at } of found!.keys) {
      const { text } = segments[at]!;
      if (name === 'group') {
        reading.group = text;
        if (changes && !isAccountKey(provider, text)) refuse(PLAIN_PATH);
      }
      if (name === 'user') reading.user = text;
      if (name === 'member') reading.member = text;
      if (!judged) continue;
      if (name === 'entity') {
        // Google: an action follows the id, after a colon.
        const plain = (value: string) => (provider === 'google' ? value.replace(/:[a-zA-Z]+$/, '') : value);
        reading.things.push({ path: plain(addressOf(sent.slice(0, at + 1))), id: plain(text), of: family });
      }
      const kind = KIND_OF[name];
      if (!kind) continue;
      const self = provider === 'google' && (/^me$/i.test(text) || (kind === 'calendar' && /^primary$/i.test(text)));
      if (!self && kind === 'calendar' && !isCalendarKey(text)) { refuse(CALENDAR_ID); continue; }
      if (!self && kind !== 'calendar' && !isAccountKey(provider, text)) { refuse('Name the account by its id or its address.'); continue; }
      reading.accounts.push({ key: self ? null : text, kind, ...(takesId ? { segment: at + (versioned ? 1 : 0) - (otherKey ? 1 : 0) } : {}) });
    }
    if (family.asSubject && changes) {
      const destination = query.find(([name]) => /^destination$/i.test(name))?.[1];
      if (destination !== undefined) reading.accounts.push({ key: /^primary$/i.test(String(destination)) ? null : String(destination), kind: 'calendar' });
    }
    if (WITH_BODY.has(method) && !Array.isArray(body)) {
      try {
        const named: NamedAccount[] = [];
        for (const where of family.body ?? []) {
          for (const { value, holder, field } of valuesAt(body, where)) {
            const kind = family.path.includes('/members') || where.includes('@') || /principalid$|assignedto$/i.test(where) ? 'member' as const : 'user' as const;
            if (where.endsWith('@id') || where.endsWith('@bind')) {
              named.push({ key: referencedKey(value), kind, reference: { holder, field, from: value } });
            } else if (where === 'resource') {
              const about = watched(value);
              if (about.user) named.push({ key: about.user, kind: 'user' });
              reading.things.push(...about.things);
              if (about.unknown) reading.ownersOnly = NOT_WHOSE;
            } else if (where === 'items[].id') {
              if (/^primary$/i.test(value)) named.push({ key: null, kind: 'calendar' });
              else if (isCalendarKey(value)) named.push({ key: value, kind: 'calendar' });
              else throw new Refused(CALENDAR_ID);
            } else if (isAccountKey(provider, value)) {
              named.push({ key: plainKey(provider, value), kind });
            } else throw new Refused(`"${field}" must be the id or address of one account.`);
          }
        }
        if (family.required && valuesFound(family, body) === 0) throw new Refused(`Name the account in the body (${family.body!.join(' or ').replace(/@bind/g, '@odata.bind').replace('@id', '@odata.id')}).`);
        const asks = provider === 'microsoft' ? ASKED_ABOUT[words.at(-1) ?? ''] : undefined;
        if (asks) for (const { value } of valuesAt(body, asks)) named.push({ key: addressIn(value), kind: 'member', anyAddress: true });
        if (family.things) {
          const ids = valuesAt(body, family.things).map(({ value }) => value);
          if (ids.length === 0) throw new Refused(`Name the devices in the body (${family.things}).`);
          const beside = provider === 'microsoft' ? `v1.0/${HELD['manageddevices']!.root}` : reading.path.replace(/[:/]\w+\/?$/, '');
          for (const id of new Set(ids)) reading.things.push({ path: `${beside}/${encodeURIComponent(id)}`, id, of: family });
        }
        if (provider === 'microsoft') reading.things.push(...foldersIn(body, reading.path));
        if (Math.max(named.length, reading.things.length) > MOST_ACCOUNTS) throw new Refused(`One call names at most ${MOST_ACCOUNTS} accounts or devices. Send them in smaller groups.`);
        reading.accounts.push(...named);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        refuse(error.message);
      }
    }
    if (words[0] === 'search' && !/^(acronyms|bookmarks|qnas)$/.test(words[1] ?? '') && !(changes && onlyFor(body, SEARCHED_BY_ANYONE))) reading.ownersOnly = NOT_WHOSE;
    reading.removesAdmin = changes && family.path.startsWith('admin/directory/v1/users/{user}/') && segments[5]?.text === 'makeAdmin' && !turnsOn(body, 'status');
    if (changes && WITH_BODY.has(method)) reading.names = namesSet(family, body);
    reading.removesAccess = family.itself === true && changes && (method === 'DELETE' || (WITH_BODY.has(method) && turnsOff(provider, body)));
  }
  if (provider === 'microsoft' && !changes && words[1] === 'delta' && words.length === 2 && (words[0] === 'users' || words[0] === 'groups')) {
    reading.about = words[0];
  }
  return { ok: true, ...reading };
}

const valuesFound = (family: RelayFamily, body: unknown): number =>
  (family.body ?? []).reduce((n, where) => n + valuesAt(body, where).length, 0);

/** The call with `ids` in place of the names they were found for: only where the vendor takes an id. */
export function withIds(reading: RelayReading, body: unknown, ids: Map<NamedAccount, string>): { path: string; body: unknown } {
  const parts = reading.path.split('/');
  const references = new Map<string, string>();
  for (const [account, id] of ids) {
    if (account.key === null || account.key.toLowerCase() === id.toLowerCase()) continue;
    if (account.segment !== undefined) parts[account.segment] = encodeURIComponent(id);
    if (account.reference) references.set(account.reference.from, REFERENCES.replace('{id}', id));
  }
  if (references.size === 0) return { path: parts.join('/'), body };
  return { path: parts.join('/'), body: JSON.parse(JSON.stringify(body), (_name, value) => (typeof value === 'string' ? references.get(value) ?? value : value)) };
}

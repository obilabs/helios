/**
 * Stand-ins for Google Workspace and Microsoft 365 that answer as the vendors
 * do: Google finds an account by its id (digits), its primary address or any
 * alias; Microsoft by its object id (a GUID) or sign-in name; both answer
 * "not found" for anything else. A new address replaces the old one there:
 * Google keeps the old one as an alias, Microsoft usually does. Every call is
 * kept, in order.
 */
import { generateKeyPairSync } from 'node:crypto';

export interface GoogleUser {
  id: string;
  primaryEmail: string;
  aliases: string[];
  nonEditableAliases: string[];
  suspended?: boolean;
  name?: { fullName: string };
}
export interface MicrosoftUser {
  id: string;
  userPrincipalName: string;
  mail: string | null;
  displayName: string;
  proxyAddresses: string[];
  accountEnabled?: boolean;
  onPremisesSyncEnabled?: boolean;
  isGuest?: boolean;
}
export interface VendorCall { vendor: 'google' | 'proxy' | 'microsoft'; method: string; args: any; subject?: string }

const READS = new Set(['users.get', 'users.list', 'transfers.get', 'transfers.list', 'groups.list', 'licenseAssignments.listForProduct', 'domains.list', 'groups.get', 'getUser', 'readAccount', 'addressHolders', 'getVerifiedDomains', 'getUserLicenses', 'tokens.list',
  'users.settings.getAutoForwarding', 'users.settings.getVacation', 'users.settings.delegates.list', 'users.settings.sendAs.list']);
let made = 0;

export function vendorDirectory() {
  const calls: VendorCall[] = [];
  const google = new Map<string, GoogleUser>();
  const microsoft = new Map<string, MicrosoftUser>();
  /** Keys the vendor cannot answer for, and methods it refuses. */
  const unanswered = new Set<string>();
  const refused = new Set<string>();
  /** Google ids of accounts deleted there that can still be brought back. */
  const deleted = new Set<string>();
  const state = {
    microsoftConnected: true,
    /** Runs before Google answers a call: what happens elsewhere meanwhile. */
    onCall: null as ((method: string, args: any) => Promise<void>) | null,
    /** The same for a change at Microsoft. */
    onMicrosoftCall: null as ((method: string, args: any) => Promise<void>) | null,
    /** Domains each vendor has as verified. */
    googleDomains: [] as string[],
    microsoftDomains: [] as Array<{ name: string; isVerified: boolean; authenticationType: string }>,
    /** Whether Microsoft keeps an address it replaces, as an alias. */
    microsoftKeepsOld: true,
    /** How a change of address goes wrong there: refused with a status, or made without an answer. */
    addressChange: {} as Partial<Record<'google' | 'microsoft', { status: number; made?: boolean; message?: string } | 'no_answer' | 'made_no_answer'>>,
    /** The aliases Google gives the next account made through the proxy. */
    createdAliases: [] as string[],
    /** The id Google gives a data transfer, the applications asked for, and what it says of it (complete, when not set). */
    transferId: 'transfer-1' as string | null,
    transferred: [] as string[],
    transferStatus: null as (() => unknown) | null,
    /** What Google lists of an account's transfers. */
    otherTransfers: [] as unknown[],
  };
  /** Google's answer about a transfer of which every part is `status`. */
  const transferThrough = (status = 'completed') => ({
    overallTransferStatusCode: status,
    applicationDataTransfers: state.transferred.map((applicationId) => ({ applicationId, applicationTransferStatus: status })),
  });

  const findGoogle = (key: unknown): GoogleUser | undefined => {
    const k = String(key).toLowerCase();
    return [...google.values()].find((u) =>
      [u.id, u.primaryEmail, ...u.aliases, ...u.nonEditableAliases].some((v) => v.toLowerCase() === k));
  };
  const googleUser = (key: unknown): GoogleUser => {
    if (unanswered.has(String(key))) throw Object.assign(new Error('Backend Error'), { code: 503 });
    const user = findGoogle(key);
    if (!user) throw Object.assign(new Error('Resource Not Found: userKey'), { code: 404 });
    return user;
  };
  /** Gmail delegates, by the address of the mailbox. */
  const delegates = new Map<string, string[]>();
  /** Groups by address, each with its aliases. */
  const googleGroups = new Map<string, string[]>();
  const microsoftGroups = new Map<string, string[]>();
  /** Who a group lists, by the group's address. */
  const groupMembers = new Map<string, Array<{ id: string; email: string; role: string }>>();
  const lower = (value: unknown) => String(value ?? '').toLowerCase();

  /** Makes a change of address, or fails as `state.addressChange` says. */
  async function changing(vendor: 'google' | 'microsoft', make: () => void): Promise<void> {
    const how = state.addressChange[vendor];
    if (!how) { make(); return; }
    if (how === 'made_no_answer' || (typeof how === 'object' && how.made)) make();
    if (typeof how === 'string') await new Promise(() => undefined);
    else throw Object.assign(new Error(how.message ?? 'refused'), vendor === 'google' ? { code: how.status } : { statusCode: how.status });
  }
  function renameGoogle(user: GoogleUser, to: string): void {
    const holder = findGoogle(to);
    if ((holder && holder !== user) || [...googleGroups].some(([g, a]) => [g, ...a].some((v) => lower(v) === lower(to)))) {
      throw Object.assign(new Error('Entity already exists.'), { code: 409 });
    }
    user.aliases = [...user.aliases.filter((a) => lower(a) !== lower(to)), ...(lower(user.primaryEmail) === lower(to) ? [] : [user.primaryEmail])];
    user.primaryEmail = to;
  }
  function renameMicrosoft(user: MicrosoftUser, changes: { sign_in_name?: string; email?: string }): void {
    const before = [user.userPrincipalName, user.mail].filter((a): a is string => !!a);
    if (changes.sign_in_name) user.userPrincipalName = changes.sign_in_name;
    if (changes.email) user.mail = changes.email;
    const main = user.mail ?? user.userPrincipalName;
    const others = [...user.proxyAddresses.map((a) => a.replace(/^smtp:/i, '')), ...(state.microsoftKeepsOld ? before : [])];
    user.proxyAddresses = [`SMTP:${main}`, ...[...new Set(others)].filter((a) => a !== main).map((a) => `smtp:${a}`)];
  }

  const answers: Record<string, (args: any, subject?: string) => unknown> = {
    'users.settings.delegates.list': (_args, subject) => ({
      delegates: (delegates.get(subject ?? '') ?? []).map((delegateEmail) => ({ delegateEmail, verificationStatus: 'accepted' })),
    }),
    'users.get': ({ userKey }) => structuredClone(googleUser(userKey)),
    'users.update': async ({ userKey, requestBody }) => {
      const user = googleUser(userKey);
      if (requestBody?.primaryEmail) await changing('google', () => renameGoogle(user, requestBody.primaryEmail));
      return {};
    },
    'groups.get': ({ groupKey }) => {
      const found = [...googleGroups].find(([group, aliases]) => [group, ...aliases].some((a) => lower(a) === lower(groupKey)));
      if (!found) throw Object.assign(new Error('Resource Not Found: groupKey'), { code: 404 });
      return { id: `group-${found[0]}`, email: found[0], name: 'A group' };
    },
    'domains.list': () => ({ domains: state.googleDomains.map((domainName) => ({ domainName, verified: !domainName.startsWith('unverified'), isPrimary: false })) }),
    'users.delete': ({ userKey }) => { googleUser(userKey); return {}; },
    'users.insert': ({ requestBody }) => {
      const user = addGoogle(requestBody.primaryEmail);
      return { id: user.id, primaryEmail: user.primaryEmail };
    },
    'users.list': () => ({ users: [...google.values()].map((user) => structuredClone(user)) }),
    'users.undelete': ({ userKey }) => {
      if (!deleted.has(String(userKey))) throw Object.assign(new Error('No deleted user to undelete'), { code: 404 });
      return {};
    },
    'transfers.insert': ({ requestBody }) => {
      state.transferred = requestBody.applicationDataTransfers.map((a: any) => a.applicationId);
      return state.transferId ? { id: state.transferId } : {};
    },
    'transfers.get': () => (state.transferStatus ? state.transferStatus() : transferThrough()),
    'transfers.list': () => ({ dataTransfers: state.otherTransfers }),
    'groups.list': ({ userKey }) => { if (userKey === undefined) return { groups: [...groupMembers.keys()].map((email) => ({ id: `group-${email}`, email, name: 'A group' })) as unknown[] }; googleUser(userKey); return { groups: [{ id: 'group-1', email: 'team@workspace.example' }] }; },
    'members.list': ({ groupKey }) => ({ members: structuredClone(groupMembers.get(String(groupKey).replace(/^group-/, '')) ?? []) }),
    'licenseAssignments.listForProduct': ({ productId }) => ({
      items: productId === 'Google-Apps' ? [...google.values()].map((u) => ({ productId, skuId: '1010020027', userId: u.primaryEmail })) : [],
    }),
  };

  const recorder = (subject: string | undefined, path: string[] = []): any => new Proxy((): undefined => undefined, {
    get: (_t, key): any => (typeof key === 'symbol' || key === 'then' ? undefined : recorder(subject, [...path, key])),
    apply: async (_t, _self, args) => {
      const method = path.join('.');
      calls.push({ vendor: 'google', method, args: args[0], ...(subject ? { subject } : {}) });
      if (refused.has(method)) throw Object.assign(new Error('Not Authorized to access this resource/api'), { code: 403 });
      await state.onCall?.(method, args[0]);
      return { data: (await answers[method]?.(args[0], subject)) ?? {} };
    },
  });

  /** The two HTTP calls of the Google proxy: a token, then the call itself. */
  const proxied = async (config: any) => {
    const path = decodeURIComponent(new URL(config.url).pathname.replace(/^\//, ''));
    calls.push({ vendor: 'proxy', method: `${config.method} ${path}`, args: config.data });
    if (refused.has(`${config.method} ${path}`)) {
      throw Object.assign(new Error('refused'), { response: { status: 403, data: { error: { message: 'refused' } } } });
    }
    const named = path.match(/users\/([^/]+)/)?.[1];
    if (named && !findGoogle(named)) {
      throw Object.assign(new Error('not found'), { response: { status: 404, data: { error: { message: 'not found' } } } });
    }
    const itself = config.method === 'GET' && /^admin\/directory\/v1\/users\/[^/]+$/.test(path);
    const data = itself ? structuredClone(findGoogle(named)) : path.endsWith('/asps') ? { items: [{ codeId: 7 }] }
      : path.endsWith('/tokens') ? { items: [{ clientId: 'client-1' }] }
        : path.endsWith('/transfers') ? { id: 'transfer-1' }
          : path.endsWith('directory/v1/users') && config.method === 'POST'
            ? structuredClone(addGoogle(config.data.primaryEmail, { nonEditableAliases: state.createdAliases.splice(0) }))
          : path.endsWith('directory/v1/users') ? { users: [...google.values()].map((user) => structuredClone(user)) } : {};
    return { status: 200, data, headers: {} };
  };
  const googleHttp = Object.assign(proxied, { post: async () => ({ data: { access_token: 'stand-in', expires_in: 3600 } }) });

  function addGoogle(primaryEmail: string, more: Partial<GoogleUser> = {}): GoogleUser {
    const user: GoogleUser = {
      id: `1${String(Date.now()).slice(-9)}${String(++made).padStart(11, '0')}`,
      primaryEmail, aliases: [], nonEditableAliases: [], suspended: false, name: { fullName: 'Stand In' }, ...more,
    };
    google.set(user.id, user);
    return user;
  }
  function addMicrosoft(user: Omit<MicrosoftUser, 'proxyAddresses' | 'displayName' | 'mail'> & Partial<MicrosoftUser>): MicrosoftUser {
    const full: MicrosoftUser = { proxyAddresses: [], displayName: 'Stand In', mail: null, ...user };
    microsoft.set(full.id, full);
    return full;
  }

  const graph = (method: string, answer: (id: string, body?: any) => unknown = () => undefined) => async (id: string, body?: unknown) => {
    calls.push({ vendor: 'microsoft', method, args: { id, body } });
    await state.onMicrosoftCall?.(method, { id, body });
    if (unanswered.has(id)) throw Object.assign(new Error('Service unavailable'), { statusCode: 503 });
    return answer(id, body);
  };
  const findMicrosoft = (id: string) =>
    [...microsoft.values()].find((u) => [u.id, u.userPrincipalName].some((v) => v.toLowerCase() === String(id).toLowerCase())) ?? null;

  return {
    calls, google, microsoft, unanswered, refused, deleted, delegates, googleGroups, microsoftGroups, groupMembers, state, transferThrough, renameGoogle, renameMicrosoft, addGoogle, addMicrosoft,
    /** The calls that change something at a vendor. */
    changes: () => calls.filter((c) => !READS.has(c.method) && !c.method.startsWith('GET ')),
    clear: () => { calls.length = 0; unanswered.clear(); refused.clear(); state.microsoftConnected = true; state.onCall = null;
      state.onMicrosoftCall = null; state.addressChange = {}; state.microsoftKeepsOld = true;
      state.transferId = 'transfer-1'; state.transferStatus = null; state.otherTransfers = []; },
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    modules: {
      googleapis: () => ({ google: new Proxy({}, { get: () => (options: any) => recorder(options?.auth?.subject) }) }),
      googleAuth: () => ({
        JWT: class { subject?: string; constructor(o: any) { this.subject = o?.subject; } async authorize() { return {}; } },
      }),
      googleReplay: () => ({ googleHttp }),
      microsoftGraph: () => ({
        chooseUpnDomain: (domain: string) => ({ domain, reason: null as string | null }),
        microsoftGraphService: {
          initialize: async () => state.microsoftConnected,
          getUser: graph('getUser', findMicrosoft),
          readAccount: graph('readAccount', (id) => {
            const u = findMicrosoft(id);
            return u && { id: u.id, sign_in_name: u.userPrincipalName, email: u.mail, display_name: u.displayName,
              proxy_addresses: u.proxyAddresses.map((a) => a.replace(/^smtp:/i, '')), is_account_enabled: u.accountEnabled,
              is_guest_account: u.isGuest === true, is_directory_synced: u.onPremisesSyncEnabled === true };
          }),
          getVerifiedDomains: async () => { calls.push({ vendor: 'microsoft', method: 'getVerifiedDomains', args: {} }); return structuredClone(state.microsoftDomains); },
          addressHolders: graph('addressHolders', (address) => {
            const at = (names: Array<string | null>) => names.some((n) => lower(n).replace(/^smtp:/, '') === lower(address));
            return [
              ...[...microsoft.values()].filter((u) => at([u.userPrincipalName, u.mail, ...u.proxyAddresses])).map((u) => ({ kind: 'user', id: u.id, display_name: u.displayName })),
              ...[...microsoftGroups].filter(([group, aliases]) => at([group, ...aliases])).map(([group]) => ({ kind: 'group', id: group, display_name: 'A group' })),
            ];
          }),
          listUsers: async () => [...microsoft.values()].map((u) => ({
            id: u.id, userPrincipalName: u.userPrincipalName, displayName: u.displayName, mail: u.mail, proxyAddresses: [...u.proxyAddresses],
            accountEnabled: u.accountEnabled !== false, userType: u.isGuest ? 'Guest' : 'Member', givenName: 'Stand', surname: 'In', businessPhones: [] as string[], assignedLicenses: [] as unknown[],
          })),
          updateUser: graph('updateUser', async (id, body) => {
            const user = findMicrosoft(id);
            if (!user) throw Object.assign(new Error('Resource not found'), { statusCode: 404 });
            if (body?.sign_in_name || body?.email) await changing('microsoft', () => renameMicrosoft(user, body));
          }), disableUser: graph('disableUser'), enableUser: graph('enableUser'),
          getUserLicenses: graph('getUserLicenses', () => []), removeLicense: graph('removeLicense'), deleteUser: graph('deleteUser'),
          upsertUserOpenExtension: graph('upsertUserOpenExtension'), setUserManager: graph('setUserManager'), removeUserManager: graph('removeUserManager'),
        },
      }),
    },
  };
}

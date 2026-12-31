/**
 * Stand-ins for Google Workspace and Microsoft 365 that answer as the vendors
 * do: Google finds an account by its id (digits), its primary address or any
 * alias; Microsoft by its object id (a GUID) or sign-in name; both answer
 * "not found" for anything else. Every call is kept, in order.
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
}
export interface VendorCall { vendor: 'google' | 'proxy' | 'microsoft'; method: string; args: any; subject?: string }

const READS = new Set(['users.get', 'users.list', 'transfers.get', 'transfers.list', 'groups.list', 'licenseAssignments.listForProduct', 'domains.list', 'getUser', 'readAccount', 'tokens.list',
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
  const answers: Record<string, (args: any, subject?: string) => unknown> = {
    'users.settings.delegates.list': (_args, subject) => ({
      delegates: (delegates.get(subject ?? '') ?? []).map((delegateEmail) => ({ delegateEmail, verificationStatus: 'accepted' })),
    }),
    'users.get': ({ userKey }) => structuredClone(googleUser(userKey)),
    'users.update': ({ userKey }) => { googleUser(userKey); return {}; },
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
    'groups.list': ({ userKey }) => { googleUser(userKey); return { groups: [{ id: 'group-1', email: 'team@workspace.example' }] }; },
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
      return { data: answers[method]?.(args[0], subject) ?? {} };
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
    const data = path.endsWith('/asps') ? { items: [{ codeId: 7 }] }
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

  const graph = (method: string, answer: (id: string) => unknown = () => undefined) => async (id: string, body?: unknown) => {
    calls.push({ vendor: 'microsoft', method, args: { id, body } });
    if (unanswered.has(id)) throw Object.assign(new Error('Service unavailable'), { statusCode: 503 });
    return answer(id);
  };
  const findMicrosoft = (id: string) =>
    [...microsoft.values()].find((u) => [u.id, u.userPrincipalName].some((v) => v.toLowerCase() === String(id).toLowerCase())) ?? null;

  return {
    calls, google, microsoft, unanswered, refused, deleted, delegates, state, transferThrough, addGoogle, addMicrosoft,
    /** The calls that change something at a vendor. */
    changes: () => calls.filter((c) => !READS.has(c.method) && !c.method.startsWith('GET ')),
    clear: () => { calls.length = 0; unanswered.clear(); refused.clear(); state.microsoftConnected = true; state.onCall = null; state.transferId = 'transfer-1'; state.transferStatus = null; state.otherTransfers = []; },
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
              proxy_addresses: u.proxyAddresses.map((a) => a.replace(/^smtp:/i, '')), is_account_enabled: u.accountEnabled };
          }),
          updateUser: graph('updateUser'), disableUser: graph('disableUser'), enableUser: graph('enableUser'),
          upsertUserOpenExtension: graph('upsertUserOpenExtension'), setUserManager: graph('setUserManager'), removeUserManager: graph('removeUserManager'),
        },
      }),
    },
  };
}

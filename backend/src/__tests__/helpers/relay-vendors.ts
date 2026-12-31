/**
 * Google Workspace and Microsoft 365 as the relays reach them: over HTTP. The
 * request goes through axios, as in production, so what is kept in `sent` is
 * the address and body that would leave the machine. A Google account answers
 * to its id, its primary address and its aliases; a Microsoft account to its
 * object id and sign-in name. Every other address answers with a small body
 * that says what was asked.
 */
import axios from 'axios';
import { generateKeyPairSync } from 'node:crypto';
import { ByRealId } from './relay-ids.js';

export interface SentCall {
  method: string;
  /** The address as sent, with its query. */
  url: string;
  /** Google: who the token was made for, and its scopes without their prefix. */
  subject?: string;
  scopes?: string;
  /** The body as sent. */
  body?: unknown;
}
export interface RelayGoogleUser { id: string; primaryEmail: string; aliases: string[]; suspended: boolean; isAdmin: boolean }
export interface RelayMicrosoftUser { id: string; userPrincipalName: string; mail: string | null; displayName: string; proxyAddresses: string[]; accountEnabled: boolean }
export interface Answer { status: number; data: unknown; headers?: Record<string, string> }

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function relayVendors() {
  const sent: SentCall[] = [];
  const google: RelayGoogleUser[] = [];
  const microsoft: RelayMicrosoftUser[] = [];
  /** Accounts deleted at Microsoft that can be restored. */
  const deleted: RelayMicrosoftUser[] = [];
  /** Mobile devices at Google: the resource id, and the addresses of the people on it. */
  const mobile = new ByRealId<string[]>();
  /** Drives, sites, chats and devices, by their address (without Graph's version): what a read of one gives. */
  const files = new ByRealId<Record<string, unknown>>()
    .set('drives/sales-library', { id: 'sales-library', driveType: 'documentLibrary', owner: { group: { id: '11111111-0000-4000-8000-000000000001', displayName: 'Sales' } } })
    .set('sites/team-site', { id: 'team-site', webUrl: 'https://corp.sharepoint.example/sites/sales' });
  /** Answers given instead of the usual one: the first whose test matches `METHOD url`. */
  const instead: Array<{ when: RegExp; answer: Answer | 'no answer' | 'never' }> = [];
  /** How long a vendor takes to answer (ms), and the most calls it had at the same time. */
  const atOnce = { wait: 0, now: 0, most: 0 };
  const tokens = new Map<string, { subject: string; scopes: string }>();

  const googleUser = (key: string) => google.find((u) => [u.id, u.primaryEmail, ...u.aliases].some((v) => same(v, key)));
  const microsoftUser = (key: string) => microsoft.find((u) => [u.id, u.userPrincipalName].some((v) => same(v, key)));

  function answerGoogle(method: string, url: URL, body: any): Answer {
    const path = url.pathname.replace(/^\//, '');
    const user = path.match(/^admin\/directory\/v1\/users\/([^/]+)(\/.*)?$/);
    if (user && decodeURIComponent(user[1]!) !== 'watch') {
      const undelete = user[2] === '/undelete';
      const found = googleUser(decodeURIComponent(user[1]!));
      if (!found && !undelete) return { status: 404, data: { error: { code: 404, message: 'Resource Not Found: userKey', errors: [{ reason: 'notFound' }] } } };
      if (!user[2]) {
        if (method === 'DELETE') { google.splice(google.indexOf(found!), 1); return { status: 204, data: '' }; }
        if (method !== 'GET') Object.assign(found!, body);
        return { status: 200, data: { kind: 'admin#directory#user', ...found } };
      }
    }
    if (path === 'admin/directory/v1/users') {
      if (method === 'POST') {
        const made = { id: `9${String(google.length).padStart(20, '0')}`, aliases: [] as string[], suspended: false, isAdmin: false, ...body };
        delete made.password;
        google.push(made);
        return { status: 200, data: { kind: 'admin#directory#user', ...made } };
      }
      return { status: 200, data: { kind: 'admin#directory#users', users: google.map((u) => ({ ...u })) } };
    }
    const thing = files.get(decodeURIComponent(path));
    if (thing && method === 'GET') return { status: 200, data: thing };
    if (method === 'GET' && /^drive\/v3\/(files|drives)\/[^/]+$/.test(path)) return { status: 404, data: { error: { code: 404, message: 'File not found' } } };
    const device = path.match(/^admin\/directory\/v1\/customer\/[^/]+\/devices\/mobile\/([^/]+)$/);
    if (device && method === 'GET') {
      const people = mobile.get(decodeURIComponent(device[1]!));
      return people ? { status: 200, data: { resourceId: device[1], email: people } } : { status: 404, data: { error: { code: 404, message: 'Not found' } } };
    }
    return method === 'DELETE' ? { status: 204, data: '' } : { status: 200, data: { kind: 'stand-in', asked: `${method} ${path}` } };
  }

  /** Only the fields asked for ($select), as Graph does. */
  const selected = (url: URL, record: Record<string, unknown>) => {
    const asked = url.searchParams.get('$select');
    return asked ? Object.fromEntries(Object.entries(record).filter(([k]) => asked.split(',').some((f) => same(f, k)))) : record;
  };
  function answerGraph(method: string, url: URL, body: any): Answer {
    const path = url.pathname.replace(/^\/(v1\.0|beta)\//i, '');
    const gone = { status: 404, data: { error: { code: 'Request_ResourceNotFound', message: 'Resource does not exist' } } };
    if (/^me(\/|$)/i.test(path)) return { status: 400, data: { error: { code: 'BadRequest', message: '/me request is only valid with delegated authentication flow.' } } };
    if (/^users$/i.test(path)) {
      if (method === 'POST') {
        const made = { id: '99999999-0000-4000-8000-000000000001', proxyAddresses: [] as string[], mail: null as string | null, ...body };
        delete made.passwordProfile;
        microsoft.push(made);
        return { status: 201, data: made };
      }
      // Whoever has an address (graphAddressFilter), as Graph compares them.
      const filter = url.searchParams.get('$filter') ?? '';
      const asked = filter.includes('proxyAddresses/any') ? [...filter.matchAll(/eq '((?:[^']|'')*)'/g)].map(([, text]) => text!.replace(/''/g, "'")) : null;
      const has = (u: RelayMicrosoftUser) => asked === null || [u.userPrincipalName, u.mail ?? '', ...u.proxyAddresses].some((v) => v !== '' && asked.some((a) => same(a, v)));
      return { status: 200, data: { value: microsoft.filter(has).map((u) => selected(url, { ...u })) } };
    }
    const user = path.match(/^users\/([^/]+)(\/.*)?$/i);
    if (user && !/^delta$|^\$count$/i.test(user[1]!)) {
      const found = microsoftUser(decodeURIComponent(user[1]!));
      if (!found) return gone;
      if (!user[2]) {
        if (method === 'DELETE') { microsoft.splice(microsoft.indexOf(found), 1); return { status: 204, data: '' }; }
        if (method === 'PATCH') { Object.assign(found, body); return { status: 204, data: '' }; }
        return { status: 200, data: selected(url, { ...found }) };
      }
      if (/^\/(messages|memberOf)$/i.test(user[2]) && method === 'GET') return { status: 200, data: { value: [{ id: `one-of-${user[2].slice(1)}` }] } };
    }
    const item = path.match(/^directory\/deletedItems\/([0-9a-f-]{36})$/i);
    if (item && method === 'GET') {
      const found = deleted.find((u) => same(u.id, item[1]!));
      return found ? { status: 200, data: { '@odata.type': '#microsoft.graph.user', ...found } } : gone;
    }
    const object = path.match(/^directoryObjects\/([^/]+)$/i);
    const someone = object && microsoftUser(decodeURIComponent(object[1]!));
    if (someone && method === 'GET') return { status: 200, data: { '@odata.type': '#microsoft.graph.user', ...someone } };
    const whole = files.get(decodeURIComponent(path));
    if (whole && method === 'GET') return { status: 200, data: whole };
    if (method === 'GET' && /^(chats\/[^/]+\/members|devices.*\/registeredOwners|deviceManagement\/managedDevices\/[^/]+)$/.test(path)) return gone;
    const file = path.match(/^(?:(?:users|groups|sites)\/[^/]+\/)?((?:drives|sites)\/[^/]+)$/);
    if (method === 'GET' && file) {
      const thing = files.get(decodeURIComponent(file[1]!));
      return thing ? { status: 200, data: thing } : gone;
    }
    if (/^groups$/i.test(path) && method === 'POST') return { status: 201, data: { id: '99999999-0000-4000-8000-000000000002', ...body } };
    if (method === 'GET' || method === 'POST') return { status: 200, data: { asked: `${method} ${path}` } };
    return { status: 204, data: '' };
  }

  const http = axios.create({
    adapter: async (config) => {
      const url = new URL(axios.getUri(config));
      const method = String(config.method).toUpperCase();
      const reply = (a: Answer) => {
        const response = { status: a.status, data: a.data, statusText: '', headers: a.headers ?? {}, config };
        if (a.status >= 400) throw Object.assign(new Error(`Request failed with status code ${a.status}`), { response });
        return response as any;
      };
      const body = typeof config.data === 'string' && String(config.headers?.['Content-Type'] ?? '').includes('json') ? JSON.parse(config.data) : config.data;
      if (url.hostname === 'login.microsoftonline.com') return reply({ status: 200, data: { access_token: 'graph', expires_in: 3600 } });
      if (url.href === 'https://oauth2.googleapis.com/token') {
        const claims = JSON.parse(Buffer.from(String(body.assertion).split('.')[1]!, 'base64url').toString());
        const token = `google-${tokens.size}`;
        tokens.set(token, { subject: claims.sub, scopes: claims.scope.split('https://www.googleapis.com/auth/').join('') });
        return reply({ status: 200, data: { access_token: token, expires_in: 3600 } });
      }
      const as = tokens.get(String(config.headers?.['Authorization'] ?? '').replace('Bearer ', ''));
      sent.push({ method, url: url.href, ...(as ?? {}), ...(body === undefined ? {} : { body }) });
      if (atOnce.wait) {
        atOnce.most = Math.max(atOnce.most, ++atOnce.now);
        await new Promise((done) => { setTimeout(done, atOnce.wait); });
        atOnce.now -= 1;
      }
      const other = instead.find((i) => i.when.test(`${method} ${url.href}`));
      if (other?.answer === 'never') return new Promise<never>(() => undefined);
      if (other?.answer === 'no answer') throw new Error('socket hang up');
      if (other) return reply(other.answer as Answer);
      return reply(url.hostname === 'graph.microsoft.com' ? answerGraph(method, url, body) : answerGoogle(method, url, body));
    },
  });

  return {
    sent, google, microsoft, deleted, mobile, files, instead, atOnce, http,
    clear: () => { sent.length = 0; instead.length = 0; },
    privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  };
}

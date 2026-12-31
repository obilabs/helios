/**
 * The two relays on a real database, with an owner, an administrator, a
 * member and accounts only the vendors know, and Google and Microsoft stood
 * in for at the HTTP level (relay-vendors.ts). For db/relay-*.db.test.ts.
 */
import { jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import express, { Express } from 'express';
import request from 'supertest';
import { relayVendors } from './relay-vendors.js';
import { withRealIds } from './relay-ids.js';
import type { OrdinaryCall } from './relay-ordinary-calls.js';

/** The tests reach this machine only: a connection to anywhere else fails. */
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const [first] = Array.isArray(args[0]) ? args[0] : args;
  const host = typeof first === 'object' && first !== null ? first.host ?? 'localhost' : typeof args[1] === 'string' ? args[1] : 'localhost';
  if (!/^(127\.0\.0\.1|localhost|::1|)$/.test(host)) throw new Error(`A test tried to reach ${host}`);
  return (connect as any).apply(this, args);
} as typeof connect;

export interface RelayPerson { id: string; email: string; google: string; microsoft: string; upn: string }

export async function relayApp() {
  const org = randomUUID();
  const tag = org.slice(0, 8);
  const domain = `relay-${tag}.example`;
  const vendors = relayVendors();
  /** The workspace's domains; null when Google does not say. */
  const state = { domains: [domain] as string[] | null };

  jest.unstable_mockModule('../../testing/google-replay.js', () => ({ googleHttp: vendors.http, installGoogleSdkSeam: (): void => undefined }));
  jest.unstable_mockModule('../../testing/graph-replay.js', () => ({ graphHttp: vendors.http }));
  jest.unstable_mockModule('../../services/encryption.service.js', () => ({
    encryptionService: { encrypt: async (text: string) => text, decrypt: async (text: string) => text },
  }));
  jest.unstable_mockModule('../../services/google-workspace.service.js', () => ({
    googleWorkspaceService: {
      listGoogleWorkspaceDomains: async () => (state.domains
        ? { success: true, domains: state.domains.map((domainName) => ({ domainName, verified: true })) } : { success: false }),
    },
  }));
  jest.unstable_mockModule('../../lib/auth.js', () => ({
    reloadAuth: jest.fn(),
    auth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
          return id ? { user: { id, email: `${id}@${domain}`, organizationId: org }, session: { token: `t-${id}` } } : null;
        },
      },
    },
  }));

  const { db } = await import('../../database/connection.js');
  const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
  const { bootstrapOwner, createAccount } = await import('../../lib/accounts.js');
  let made = 0;

  /** An account at each vendor that Helios has not read. */
  function atVendors(name: string, address = `${name}@${domain}`): Omit<RelayPerson, 'id'> {
    const n = ++made;
    const google = `10000000000000${String(n).padStart(7, '0')}`;
    const microsoft = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    vendors.google.push({ id: google, primaryEmail: address, aliases: [], suspended: false, isAdmin: false });
    vendors.microsoft.push({ id: microsoft, userPrincipalName: address, mail: address, displayName: name, proxyAddresses: [`SMTP:${address}`], accountEnabled: true });
    return { email: address, google, microsoft, upn: address };
  }
  /** A person with an account in Helios and at both vendors. */
  async function person(name: string): Promise<RelayPerson> {
    const p = { id: randomUUID(), ...atVendors(name) };
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [p.id, org, name, p.email]);
    await createAccount({ personId: p.id, organizationId: org, email: p.email, status: 'active' });
    for (const [source, id] of [['google_workspace', p.google], ['microsoft_365', p.microsoft]] as const) {
      await db.query(`INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, $3, $4, $5)`,
        [org, p.id, source, id, p.email]);
    }
    await db.query(`INSERT INTO gw_synced_users (organization_id, google_id, email, raw_data) VALUES ($1, $2, $3, '{}')`, [org, p.google, p.email]);
    await db.query(`INSERT INTO ms_synced_users (organization_id, ms_id, upn, email, display_name, is_account_enabled, raw_data) VALUES ($1, $2, $3, $3, $4, true, '{}')`,
      [org, p.microsoft, p.upn, name]);
    return p;
  }

  await db.query(`INSERT INTO organizations (id, name, domain) VALUES ($1, 'Relay', $2)`, [org, domain]);
  await db.query('SELECT core_create_built_in_roles($1)', [org]);
  await syncBuiltInRoles(db, org);
  await db.query(`INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)`,
    [org, JSON.stringify({ client_email: `robot@${domain}`, private_key: vendors.privateKey }), `workspace-admin@${domain}`, domain]);
  await db.query(`INSERT INTO ms_credentials (organization_id, microsoft_tenant_id, client_id, client_secret_encrypted) VALUES ($1, $2, $3, 'stand-in')`,
    [org, randomUUID(), randomUUID()]);
  const owner = await person('owner');
  await bootstrapOwner(owner.id, org);
  const admin = await person('admin');
  await setBuiltInRole(admin.id, 'admin', owner.id);
  const member = await person('member');
  /** The account Helios connects to Google with; nobody in Helios. */
  const connected = atVendors('workspace-admin');

  const { transparentProxyRouter } = await import('../../middleware/transparent-proxy.js');
  const { microsoftTransparentProxyRouter } = await import('../../middleware/microsoft-transparent-proxy.js');
  const app: Express = express();
  app.use(express.json());
  app.use(transparentProxyRouter);
  app.use(microsoftTransparentProxyRouter);

  /** The audit rows written since the last call, without what differs from run to run. */
  let seen = 0;
  async function newAudit(): Promise<unknown[]> {
    const { rows } = await db.query(
      `SELECT chain_seq, action, target_id, target_name, outcome, changes_after, changes_after AS a FROM audit_logs
        WHERE organization_id = $1 AND action ~ '^(google_api|microsoft_graph)' AND chain_seq > $2 ORDER BY chain_seq`, [org, seen]);
    seen = Number(rows.at(-1)?.chain_seq ?? seen);
    return rows.map((r: any) => {
      const { duration_ms: _duration, _audit, ...after } = r.changes_after ?? {};
      return { action: r.action, target_id: r.target_id, target_name: r.target_name, outcome: r.outcome, ...after, ...(_audit?.error ? { error: _audit.error } : {}) };
    });
  }

  /** Sends one call, as `who`: what the caller got, what went to the vendor, and the audit rows. */
  async function send(who: { id: string }, call: OrdinaryCall & { headers?: Record<string, string> }) {
    vendors.sent.length = 0;
    const [method, ...rest] = call.call.split(' ');
    const path = withRealIds(rest.join(' '));
    let req = (request(app) as any)[method!.toLowerCase()](`/api/v1/${call.to}/${path}`).set('Cookie', `session=${who.id}`);
    if (call.as) req = req.set('X-Impersonate-User', call.as);
    for (const [name, value] of Object.entries(call.headers ?? {})) req = req.set(name, value);
    const res = await (call.body === undefined ? req : req.send(JSON.parse(withRealIds(JSON.stringify(call.body)))));
    return { status: res.status as number, body: res.body, ...(res.headers['retry-after'] ? { retryAfter: res.headers['retry-after'] as string } : {}), sent: structuredClone(vendors.sent), audit: await newAudit() };
  }

  const database = db as { query: (sql: string, params?: unknown[]) => Promise<any>; close: () => Promise<void> };
  return { org, tag, domain, db: database, app, vendors, state, owner, admin, member, connected, person, atVendors, send, setBuiltInRole };
}

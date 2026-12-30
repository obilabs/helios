/**
 * An organization with people, their Helios accounts and their linked outside
 * accounts in a real database, and the real routers over it, for the db suites
 * about linked accounts. The vendors are helpers/vendor-directory.ts.
 */
import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import type { Queryable } from '../../lib/person-store.js';
import type { GoogleUser, vendorDirectory } from './vendor-directory.js';

export interface TestPerson { id: string; email: string; googleId: string; microsoftId: string }

export const authModule = (org: string) => ({
  reloadAuth: (): void => undefined,
  auth: {
    api: {
      getSession: async ({ headers }: { headers: Headers }) => {
        const id = /session=([0-9a-f-]{36})/.exec(headers.get('cookie') ?? '')?.[1];
        if (!id) return null;
        return { user: { id, email: `${id}@session.example`, organizationId: org }, session: { token: `t-${id}` } };
      },
    },
  },
});

export async function linkedPeople(org: string, domain: string, vendors: ReturnType<typeof vendorDirectory>) {
  const { db } = await import('../../database/connection.js');
  const { syncBuiltInRoles, setBuiltInRole } = await import('../../lib/role-store.js');
  const { bootstrapOwner, createAccount } = await import('../../lib/accounts.js');
  const workspaceAdmin = `workspace-admin@${domain}`;
  let made = 0;

  await db.query('INSERT INTO organizations (id, name, domain) VALUES ($1, $2, $3)', [org, `Linked accounts ${domain}`, domain]);
  await db.query('SELECT core_create_built_in_roles($1)', [org]);
  await syncBuiltInRoles(db, org);
  await db.query(
    `INSERT INTO gw_credentials (organization_id, service_account_key, admin_email, domain) VALUES ($1, $2, $3, $4)`,
    [org, JSON.stringify({ client_email: `robot@${domain}`, private_key: vendors.privateKey }), workspaceAdmin, domain],
  );
  const connectedAdmin = vendors.addGoogle(workspaceAdmin, { aliases: [`it-desk@${domain}`] });

  /** Files an outside account as the person's. */
  const link = (p: TestPerson, source: 'google_workspace' | 'microsoft_365', externalId: string) => db.query(
    `INSERT INTO platform_accounts (organization_id, person_id, source, external_id, email) VALUES ($1, $2, $3, $4, $5)`,
    [org, p.id, source, externalId, p.email],
  );
  /** A person with a Helios account; with `google` or `microsoft`, an account there at their address, linked. */
  async function person(name: string, has: { google?: boolean; microsoft?: boolean; role?: 'owner' | 'admin' | 'technician' } = {}): Promise<TestPerson> {
    const p: TestPerson = { id: randomUUID(), email: `${name}-${++made}@${domain}`, googleId: '', microsoftId: '' };
    await db.query(
      `INSERT INTO people (id, organization_id, person_type, first_name, last_name, email) VALUES ($1, $2, 'staff', $3, 'Test', $4)`,
      [p.id, org, name, p.email],
    );
    await createAccount({ personId: p.id, organizationId: org, email: p.email, status: 'active' });
    if (has.google) {
      p.googleId = vendors.addGoogle(p.email).id;
      await link(p, 'google_workspace', p.googleId);
    }
    if (has.microsoft) {
      p.microsoftId = vendors.addMicrosoft({ id: randomUUID(), userPrincipalName: p.email, mail: p.email }).id;
      await link(p, 'microsoft_365', p.microsoftId);
    }
    if (has.role) await setBuiltInRole(p.id, has.role, owner.id);
    return p;
  }
  const owner = await person('owner', { google: true, microsoft: true });
  await bootstrapOwner(owner.id, org);
  const admin = await person('admin', { role: 'admin' });
  const technician = await person('technician', { role: 'technician' });

  /** The account the person will be linked to: at Google, at `address`, not linked to anyone. */
  const accountAt = (address: string, more: Partial<GoogleUser> = {}) => vendors.addGoogle(address, more);

  /** What Helios holds of the person's outside accounts. */
  const linksOf = async (id: string) => Object.fromEntries((await db.query(
    `SELECT source, external_id FROM platform_accounts WHERE person_id = $1 AND platform_state <> 'deleted'`, [id],
  )).rows.map((r: any) => [r.source, r.external_id])) as Record<string, string>;
  const statusOf = async (id: string) => (await db.query('SELECT status FROM accounts WHERE id = $1', [id])).rows[0]?.status;

  async function app(): Promise<Express> {
    const a = express();
    a.use(express.json());
    const { default: organization } = await import('../../routes/organization.routes.js');
    const { default: groups } = await import('../../routes/access-groups.routes.js');
    const { default: google } = await import('../../routes/google-workspace.routes.js');
    const { transparentProxyRouter } = await import('../../middleware/transparent-proxy.js');
    a.use('/api/v1/organization/groups', groups);
    a.use('/api/v1/organization', organization);
    a.use('/api/v1/google-workspace', google);
    a.use(transparentProxyRouter);
    return a;
  }

  return { db: db as Queryable & { close(): Promise<void> }, owner, admin, technician, person, link, accountAt, linksOf, statusOf, app, workspaceAdmin, connectedAdmin };
}

export const as = (who: TestPerson) => ({ Cookie: `session=${who.id}` });

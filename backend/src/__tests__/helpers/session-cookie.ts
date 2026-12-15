/**
 * Test stand-in for a better-auth session cookie.
 *
 * The cookie carries the session's person in the clear; `sessionFromHeaders`
 * is used as the mocked `auth.api.getSession`, so a test signs a person in by
 * setting one cookie, the way a browser does.
 */
export interface TestSessionUser {
  userId: string;
  email?: string;
  role: string;
  organizationId?: string;
  isExternalAdmin?: boolean;
  /**
   * The permissions the access lookup answers for this person. Default:
   * admin:full for role 'admin' / 'super_admin' / 'owner', otherwise a
   * member's (ai:write).
   */
  permissions?: string[];
  /** True when the person holds the owner role (default: role 'owner'). */
  isOwner?: boolean;
}

const COOKIE = 'helios.session_token';

/** The `Cookie` header value for a signed-in person. */
export function sessionCookie(user: TestSessionUser): string {
  remember(user);
  return `${COOKIE}=${Buffer.from(JSON.stringify(user)).toString('base64url')}`;
}

/** Mocked `auth.api.getSession`: the person named by the cookie, or null. */
export async function sessionFromHeaders({ headers }: { headers: Headers }): Promise<any> {
  const match = new RegExp(`${COOKIE.replace('.', '\\.')}=([A-Za-z0-9_-]+)`).exec(headers.get('cookie') ?? '');
  if (!match) return null;
  const user = JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) as TestSessionUser;
  return {
    session: { id: `s-${user.userId}`, token: `t-${user.userId}` },
    user: {
      id: user.userId,
      email: user.email ?? `${user.userId}@example.com`,
      role: user.role,
      organizationId: user.organizationId ?? 'org-1',
      isExternalAdmin: user.isExternalAdmin ?? false,
    },
  };
}

const signedIn = new Map<string, TestSessionUser>();

/** Remember who a cookie names, so the access lookup can answer for them. */
function remember(user: TestSessionUser): void {
  signedIn.set(user.userId, user);
}

/**
 * The row the per-request access lookup (lib/session-gate.ts) reads for an
 * account: active, person not deleted, with the cookie person's permissions
 * (admin:full for role 'admin', 'super_admin' or 'owner'; a member's
 * otherwise), a contact when isExternalAdmin.
 * `overrides` replaces any column (for example account_status: 'suspended').
 */
export function gateRowFor(accountId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const user = signedIn.get(accountId);
  return {
    account_status: 'active',
    person_deleted_at: null,
    must_change_password: false,
    permissions: permissionsOf(user),
    is_owner: user?.isOwner ?? user?.role === 'owner',
    is_contact: user?.isExternalAdmin === true,
    ...overrides,
  };
}

/** True for the access lookup's SQL (accounts joined to people, by account id). */
export function isGateQuery(sql: unknown): boolean {
  return typeof sql === 'string' && /FROM accounts a JOIN people p ON p\.id = a\.person_id/.test(sql);
}

/** The permissions a test person holds (see TestSessionUser.permissions). */
export function permissionsOf(user: TestSessionUser | undefined): string[] {
  if (!user) return ['ai:write'];
  if (user.permissions) return user.permissions;
  return ['admin', 'super_admin', 'owner'].includes(user.role) ? ['admin:full'] : ['ai:write'];
}

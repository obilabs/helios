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
}

const COOKIE = 'helios.session_token';

/** The `Cookie` header value for a signed-in person. */
export function sessionCookie(user: TestSessionUser): string {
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

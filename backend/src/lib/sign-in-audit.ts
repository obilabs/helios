/**
 * Audit rows for sign-in through the session endpoints (/api/auth/sign-in/email).
 *
 * Those endpoints are served by the sign-in library, not by an Express route,
 * so neither the request audit middleware nor the route-level audit calls see
 * them. This records the outcome from the library's after-hook instead.
 *
 * Best-effort like every routine audit write: a failure here never changes the
 * answer the person signing in receives. It is logged and counted by
 * securityAudit.log().
 */
import { db } from '../database/connection.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';

export interface SignInAttempt {
  /** The address typed into the form. */
  email?: string;
  /** True when the library refused the sign-in. */
  failed: boolean;
  /** The library's error code, e.g. INVALID_EMAIL_OR_PASSWORD. */
  errorCode?: string;
  ip?: string;
  userAgent?: string;
  /** How the person signed in; 'google' for Sign in with Google (D-084). */
  method?: 'password' | 'google';
  /**
   * The password was right and the account has two-factor on, so a code was
   * asked for. Not a completed sign-in: that is the auth.two_factor.verify success
   * written when the code is accepted (lib/account-security-audit.ts).
   */
  codeRequested?: boolean;
}

/**
 * Whether an accepted password still needs a second factor before the person
 * is signed in.
 *
 * Our after-hook runs before the two-factor plugin's, so the response does not
 * yet carry `twoFactorRedirect` and the session the plugin is about to drop is
 * still in `newSession`. The plugin's own check is asked when it offers one
 * (it shares its cached answer with the plugin's hook); otherwise a code is
 * needed unless the request carried a signed trusted-device cookie.
 */
export async function codeStillNeeded(ctx: any): Promise<boolean> {
  if (ctx?.context?.returned?.twoFactorRedirect === true) return true;
  const user = ctx?.context?.newSession?.user;
  if (user?.twoFactorEnabled !== true) return false;
  const plugin = ctx.context.getPlugin?.('two-factor');
  if (typeof plugin?.shouldRequireTwoFactor === 'function') {
    try {
      return (await plugin.shouldRequireTwoFactor(ctx)) === true;
    } catch { /* fall through to the cookie check */ }
  }
  try {
    const cookie = ctx.context.createAuthCookie('trust_device');
    return !(await ctx.getSignedCookie(cookie.name, ctx.context.secret));
  } catch {
    return true;
  }
}

const MAX_EMAIL_LENGTH = 254;

export async function recordSignInAttempt(attempt: SignInAttempt): Promise<void> {
  const email = typeof attempt.email === 'string' ? attempt.email.trim().toLowerCase().slice(0, MAX_EMAIL_LENGTH) : '';

  // Who it was, when the address belongs to an account. An unknown address is
  // still recorded: repeated attempts against addresses that do not exist are
  // exactly what an admin needs to be able to see.
  let userId: string | undefined;
  let organizationId: string | null = null;
  if (email) {
    const found = await db.query(
      "SELECT id, organization_id FROM accounts WHERE lower(email) = $1 AND status <> 'deleted' LIMIT 1",
      [email]
    );
    userId = found.rows[0]?.id;
    organizationId = found.rows[0]?.organization_id ?? null;
  }
  if (!organizationId) {
    const org = await db.query('SELECT id FROM organizations ORDER BY created_at NULLS LAST, id LIMIT 1');
    organizationId = org.rows[0]?.id ?? null;
  }

  if (attempt.codeRequested && !attempt.failed) {
    await securityAudit.logAuth({
      action: AuditActions.AUTH_TWO_FACTOR_CHALLENGE,
      outcome: 'success',
      userId,
      email: email || undefined,
      organizationId: organizationId as unknown as string,
      ip: attempt.ip,
      userAgent: attempt.userAgent,
      errorMessage: 'Password accepted; two-factor code requested',
    });
    return;
  }

  await securityAudit.logAuth({
    action: attempt.failed ? AuditActions.AUTH_SIGN_IN_FAILURE : AuditActions.AUTH_SIGN_IN_SUCCESS,
    outcome: attempt.failed ? 'failure' : 'success',
    userId,
    email: email || undefined,
    // organization_id is nullable (migration 068); before first-run setup there is none.
    organizationId: organizationId as unknown as string,
    ip: attempt.ip,
    userAgent: attempt.userAgent,
    errorMessage: attempt.failed
      ? `${attempt.method === 'google' ? 'Google sign-in: ' : ''}${attempt.errorCode || 'sign-in refused'}`
      : attempt.method === 'google' ? 'Signed in with Google' : undefined,
  });
}

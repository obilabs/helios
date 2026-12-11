/**
 * Audit rows for two-factor and passkey changes and checks made through the
 * session endpoints (/api/auth/two-factor/*, /api/auth/passkey/*).
 *
 * Like the email sign-in (lib/sign-in-audit.ts), these endpoints are served by
 * the sign-in library before the request audit middleware is mounted, so the
 * outcome is recorded from the library's after-hook in lib/auth.ts.
 *
 * Only who, what and the outcome are stored: never a code, a backup code, a
 * secret, a TOTP address or a passkey's public key.
 *
 * Best-effort like every routine audit write: a failure here never changes the
 * answer the person receives.
 */
import { getSessionFromCtx, isAPIError } from 'better-auth/api';
import { db } from '../database/connection.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import { accountSecurityEvent } from './account-security-events.js';

export interface AccountSecurityAttempt {
  path: string;
  /** The account, when the hook could tell whose it was. */
  userId?: string;
  /**
   * For a passkey sign-in that was refused before a session existed: the
   * credential id the browser presented, used only to find the account.
   */
  credentialId?: string;
  failed: boolean;
  /** The library's error code, e.g. INVALID_CODE. */
  errorCode?: string;
  ip?: string;
  userAgent?: string;
}

const MAX_ERROR_CODE_LENGTH = 100;
const MAX_CREDENTIAL_ID_LENGTH = 1024;

export async function recordAccountSecurityEvent(attempt: AccountSecurityAttempt): Promise<void> {
  const event = accountSecurityEvent(attempt.path);
  if (!event) return;

  let userId = typeof attempt.userId === 'string' && attempt.userId ? attempt.userId : undefined;
  if (!userId && typeof attempt.credentialId === 'string' && attempt.credentialId
      && attempt.credentialId.length <= MAX_CREDENTIAL_ID_LENGTH) {
    const found = await db.query('SELECT user_id FROM passkeys WHERE credential_id = $1 LIMIT 1', [attempt.credentialId]);
    userId = found.rows[0]?.user_id ?? undefined;
  }

  let email: string | undefined;
  let organizationId: string | null = null;
  if (userId) {
    const found = await db.query('SELECT email, organization_id FROM organization_users WHERE id = $1 LIMIT 1', [userId]);
    email = found.rows[0]?.email ?? undefined;
    organizationId = found.rows[0]?.organization_id ?? null;
  }
  if (!organizationId) {
    const org = await db.query('SELECT id FROM organizations ORDER BY created_at NULLS LAST, id LIMIT 1');
    organizationId = org.rows[0]?.id ?? null;
  }

  const errorCode = typeof attempt.errorCode === 'string'
    ? attempt.errorCode.replace(/[^A-Z0-9_]/gi, '').slice(0, MAX_ERROR_CODE_LENGTH)
    : '';

  await securityAudit.logAuth({
    action: AuditActions[event.action],
    outcome: attempt.failed ? 'failure' : 'success',
    userId,
    email,
    // organization_id is nullable (migration 068).
    organizationId: organizationId as unknown as string,
    ip: attempt.ip,
    userAgent: attempt.userAgent,
    errorMessage: attempt.failed ? `${event.label}: ${errorCode || 'refused'}` : event.label,
  });
}

/**
 * Whose account a two-factor or passkey request was about, for the audit row.
 * In order: the session the request created (a completed code step or passkey
 * sign-in), the signed-in session it came with (settings changes), or the
 * pending two-factor step of a sign-in (a refused code). Never throws.
 */
export async function accountFor(ctx: any): Promise<string | undefined> {
  const created = ctx.context?.newSession?.user?.id;
  if (created) return created;
  const current = ctx.context?.session?.user?.id;
  if (current) return current;
  try {
    const found = await getSessionFromCtx(ctx);
    if (found?.user?.id) return found.user.id;
  } catch { /* not signed in */ }
  try {
    const cookie = ctx.context.createAuthCookie('two_factor');
    const pending = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
    if (pending) {
      const step = await ctx.context.internalAdapter.findVerificationValue(pending);
      if (typeof step?.value === 'string' && step.value) return step.value;
    }
  } catch { /* no pending two-factor step */ }
  return undefined;
}

/**
 * The after-hook's part (lib/auth.ts): read the outcome and the account from
 * the library's request context and write the row. Takes nothing from the
 * request body except a passkey's credential id.
 */
export async function recordAccountSecurityRequest(ctx: any): Promise<void> {
  if (!accountSecurityEvent(ctx?.path)) return;
  const returned = ctx.context?.returned;
  const failed = isAPIError(returned);
  const headers = ctx.request?.headers ?? ctx.headers;
  const response = (ctx.body as { response?: { id?: unknown } } | undefined)?.response;
  await recordAccountSecurityEvent({
    path: ctx.path,
    userId: await accountFor(ctx),
    credentialId: typeof response?.id === 'string' ? response.id : undefined,
    failed,
    errorCode: failed ? (returned as any)?.body?.code : undefined,
    ip: headers?.get?.('x-forwarded-for')?.split(',')[0]?.trim() || undefined,
    userAgent: headers?.get?.('user-agent') || undefined,
  });
}

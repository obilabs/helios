/**
 * Better Auth Configuration - ACTIVE
 *
 * This file configures better-auth for the Helios platform.
 * Provides session-based authentication with httpOnly cookies.
 *
 * Features:
 * - Email/password authentication via credential provider
 * - Session management with httpOnly cookies (XSS resistant)
 * - Role-based access control
 * - Future: SSO/OIDC support
 *
 * Tables: the @obilabs/core sign-in tables. Better Auth's user is core's
 * `accounts` row (an account's id is its person's id, lib/accounts.ts), its
 * links are `auth_accounts` (a password is the 'credential' link), and a
 * session is a device in `auth_sessions` (product, client kind, sign-in
 * method). Better Auth never makes an account: Helios does (lib/accounts.ts,
 * lib/google-first-sign-in.ts).
 */

import { betterAuth } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';
import { accountSecurityEvent } from './account-security-events.js';
import { twoFactor, customSession } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';
import { APIError } from 'better-auth/api';
import { randomUUID } from 'node:crypto';
import {
  PRODUCT,
  SIGN_IN_REFUSED,
  deviceLabel,
  idTokenClaims,
  roughLocation,
  signInMethodFor,
  signInRefusal,
} from './sign-in.js';
import { getAuthSecret } from '../config/secrets.js';
import { googleSignInConfig, type GoogleSignInConfig } from '../config/google-sign-in.js';

// The Google sign-in client in use (D-084): the environment's at start-up, then
// the one saved in Settings once the database is ready (reloadAuth).
let currentGoogleSignIn: GoogleSignInConfig | null = googleSignInConfig();
import {
  publicAddress,
  appUrl,
  useSecureCookies,
  passkeyRpId,
  passkeyOrigin,
  CLIENT_IP_HEADER,
} from '../config/public-address.js';

// Create PostgreSQL connection pool
const pool = new Pool({
  host: process.env['DB_HOST'] || 'localhost',
  port: parseInt(process.env['DB_PORT'] || '5432'),
  database: process.env['DB_NAME'] || 'helios',
  user: process.env['DB_USER'] || 'postgres',
  password: process.env['DB_PASSWORD'] || 'postgres',
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

/**
 * Whether a password sign-in still needs the second factor: the account has
 * two-factor on. Its first session is then pending (core counts it as
 * nothing) until the code is given.
 */
async function awaitsSecondFactor(_ctx: unknown, accountId: string): Promise<boolean> {
  const r = await pool.query('SELECT two_factor_enabled FROM accounts WHERE id = $1', [accountId]);
  return r.rows[0]?.two_factor_enabled === true;
}

/** The second factor that completed a session (core SECOND_FACTOR_METHODS), if any. */
function secondFactorFor(path: string | null): string | null {
  if (path === '/two-factor/verify-totp') return 'totp';
  if (path === '/two-factor/verify-backup-code') return 'backup_code';
  return null;
}

/** The refusal Better Auth answers with when a session is not allowed. */
export function signInRefused(): APIError {
  return new APIError('FORBIDDEN', { message: SIGN_IN_REFUSED });
}

function createAuth(googleSignIn: GoogleSignInConfig | null) {
  return betterAuth({
  // Database configuration
  database: pool,

  // Secret for signing tokens and cookies. Loaded (and validated) by
  // config/secrets.ts — throws rather than falling back to a literal.
  secret: getAuthSecret(),

  // Base URL for callbacks (backend URL)
  baseURL: appUrl() || 'http://localhost:3001',

  // Email + Password authentication with custom bcrypt hashing
  emailAndPassword: {
    enabled: true,
    // SECURITY (principle: "Admin is bootstrapped once, then only granted — never self-served"):
    // Public self-signup is OFF. Accounts are created only by the one-time
    // bootstrap (POST /organization/setup), by an admin (POST /organization/users),
    // or by provider sync — never by an anonymous POST /auth/sign-up/email.
    // Do not re-enable without an explicit, gated decision.
    disableSignUp: true,
    // Use bcrypt instead of scrypt (our existing passwords are bcrypt)
    password: {
      hash: async (password: string) => {
        return bcrypt.hash(password, 12);
      },
      verify: async (data: { password: string; hash: string }) => {
        return bcrypt.compare(data.password, data.hash);
      },
    },
  },

  // Record every email and Google sign-in attempt, and every two-factor and
  // passkey change or check, in the security audit log. These endpoints are
  // served by the library before the request audit middleware is mounted, so
  // no Express route or middleware sees them. Best-effort: a failure to record
  // never changes the answer.
  hooks: {
    // Core ends every live session of an account whose password changes, so
    // a password change always asks Better Auth for a new session for the
    // person making it (revokeOtherSessions); otherwise they would be signed
    // out by their own change.
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path !== "/change-password") return;
      const body = (ctx.body ?? {}) as Record<string, unknown>;
      return { context: { ...ctx, body: { ...body, revokeOtherSessions: true } } };
    }),
    after: createAuthMiddleware(async (ctx) => {
      if (accountSecurityEvent(ctx.path)) {
        try {
          const { recordAccountSecurityRequest } = await import('./account-security-audit.js');
          await recordAccountSecurityRequest(ctx);
        } catch (error: any) {
          console.error('[auth] could not record the account change:', error?.message);
        }
        return;
      }

      // Google sign-in ends at the OAuth callback (D-084).
      const isGoogle = ctx.path === '/callback/:id';
      if (ctx.path !== '/sign-in/email' && !isGoogle) return;
      const returned = (ctx.context as { returned?: unknown }).returned as any;
      // The callback redirects on success and on refusal alike; a new session
      // is the only sign that the Google sign-in completed.
      const newSession = (ctx.context as any)?.newSession;
      const failed = isGoogle ? !newSession : isAPIError(returned);
      try {
        const { recordSignInAttempt, codeStillNeeded } = await import('./sign-in-audit.js');
        const headers = ctx.request?.headers ?? ctx.headers;
        // A right password on an account with two-factor on is not a completed
        // sign-in: it is recorded as "code requested". The code step is
        // recorded above, as auth.two_factor.verify with its outcome.
        const codeRequested = !failed && !isGoogle && (await codeStillNeeded(ctx));
        await recordSignInAttempt({
          codeRequested,
          email: isGoogle ? newSession?.user?.email : (ctx.body as { email?: string } | undefined)?.email,
          method: isGoogle ? 'google' : 'password',
          failed,
          errorCode: failed ? returned?.body?.code : undefined,
          ip: headers?.get('x-forwarded-for')?.split(',')[0]?.trim() || undefined,
          userAgent: headers?.get('user-agent') || undefined,
        });
      } catch (error: any) {
        console.error('[auth] could not record the sign-in attempt:', error?.message);
      }
    }),
  },

  // Stamp accounts.last_sign_in_at whenever a sign-in completes. Every
  // completed sign-in through these endpoints (password, two-factor, passkey)
  // creates one session, so this is the single point they all pass through.
  databaseHooks: {
    session: {
      create: {
        // D-084: one gate for every sign-in method. A deactivated, suspended or
        // deleted person gets no session, however they signed in.
        // A session is a device (core): it names the product, the client
        // kind and the sign-in method, which core checks against the
        // account's pinned method. The first session of an account with
        // two-factor on is pending until the code is given.
        before: async (session, ctx) => {
          const { sessionAllowed } = await import('./session-gate.js');
          const path = ctx?.path ?? null;
          const method = signInMethodFor(path, ctx?.params as { id?: string } | undefined);
          if (!method) return false;
          if (!(await sessionAllowed(session.userId))) return false;
          if (await signInRefusal(session.userId, method)) return false;
          const pending = path === '/sign-in/email' && ctx ? await awaitsSecondFactor(ctx, session.userId) : false;
          const headers = ctx?.request?.headers ?? ctx?.headers ?? null;
          return {
            data: {
              ...session,
              product: PRODUCT,
              clientKind: 'web',
              signInMethod: method,
              pendingSecondFactor: pending,
              secondFactor: pending ? null : secondFactorFor(path),
              deviceLabel: deviceLabel(session.userAgent),
              location: roughLocation(headers as Headers | null),
            },
          };
        },
        after: async (session) => {
          if ((session as { pendingSecondFactor?: boolean }).pendingSecondFactor) return;
          const { recordLastLoginForSession } = await import('./last-login.js');
          await recordLastLoginForSession(session);
        },
      },
      // Sign-out (core ends the session instead of deleting it): open
      // sockets that rode this session are checked again and closed.
      delete: {
        after: async (session) => {
          const { sessionRemoved } = await import('./session-gate.js');
          sessionRemoved(session.userId);
        },
      },
    },
    // Better Auth never makes an account: every Helios account is made by
    // Helios (setup, an administrator, or a first Google sign-in), so its id
    // is its person's id. Refused here whatever the path.
    user: {
      create: {
        before: async () => false,
      },
    },
  },

  // Session configuration
  session: {
    // 8 hours session expiry
    expiresIn: 60 * 60 * 8,
    // Update session activity every 15 minutes
    updateAge: 60 * 15,
    // Model name for sessions table
    modelName: 'auth_sessions',
    fields: {
      userId: 'account_id',
      token: 'token',
      expiresAt: 'expires_at',
      ipAddress: 'ip_address',
      userAgent: 'user_agent',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    // No cookie cache: every request reads the session row, so a session that
    // was signed out or ended stops working at once, not when a cached copy
    // in the cookie runs out.
    cookieCache: {
      enabled: false,
    },
    // The device columns core added to auth_sessions; set only by
    // databaseHooks.session.create.before, never from a request.
    additionalFields: {
      product: { type: 'string', fieldName: 'product', required: false, input: false },
      clientKind: { type: 'string', fieldName: 'client_kind', required: false, input: false },
      signInMethod: { type: 'string', fieldName: 'sign_in_method', required: false, input: false },
      pendingSecondFactor: {
        type: 'boolean', fieldName: 'pending_second_factor', required: false, input: false, defaultValue: false,
      },
      secondFactor: { type: 'string', fieldName: 'second_factor', required: false, input: false },
      deviceLabel: { type: 'string', fieldName: 'device_label', required: false, input: false },
      location: { type: 'string', fieldName: 'location', required: false, input: false },
    },
  },

  // Better Auth's user is core's account. Nothing about it is ever taken
  // from a request (input: false): the role is core's account_roles, read
  // on every request (lib/session-gate.ts), never carried by the session.
  user: {
    modelName: 'accounts',
    fields: {
      emailVerified: 'email_verified',
      image: 'photo_url',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    additionalFields: {
      organizationId: { type: 'string', fieldName: 'organization_id', required: false, input: false },
      personId: { type: 'string', fieldName: 'person_id', required: false, input: false },
      status: { type: 'string', fieldName: 'status', required: false, input: false },
      // Pinned by core when Helios makes the account (lib/accounts.ts).
      signInProviderId: { type: 'string', fieldName: 'sign_in_provider_id', required: false, input: false },
    },
  },

  // Sign in with Google (D-084), only when the install has a client for it.
  // The ID token is read here, before anyone is signed in: the Google user
  // id must be a person's active Google Workspace account in Helios's
  // directory (lib/google-first-sign-in.ts). Better Auth never makes an
  // account (disableSignUp) or links one by email (disableImplicitLinking).
  ...(googleSignIn
    ? {
        socialProviders: {
          google: {
            clientId: googleSignIn.clientId,
            clientSecret: googleSignIn.clientSecret,
            disableSignUp: true,
            disableImplicitSignUp: true,
            disableIdTokenSignIn: true,
            hd: '*',
            prompt: 'select_account' as const,
            scope: ['openid', 'email', 'profile'],
            getUserInfo: async (token: { idToken?: string }) => {
              if (!token.idToken) return null;
              const claims = idTokenClaims(token.idToken);
              const org = await pool.query('SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1');
              if (!org.rows[0]) return null;
              const { accountForGoogleSignIn } = await import('./google-first-sign-in.js');
              const result = await accountForGoogleSignIn(org.rows[0].id, claims);
              if (!('account' in result)) return null;
              return {
                user: {
                  id: String(claims.sub),
                  name: result.account.name,
                  email: result.account.email,
                  image: typeof claims.picture === 'string' ? claims.picture : undefined,
                  emailVerified: true,
                },
                data: claims,
              } as any;
            },
          },
        },
      }
    : {}),

  // Account table configuration (for credential and SSO providers)
  account: {
    // Links are made by Helios (lib/accounts.ts, lib/google-first-sign-in.ts),
    // never by matching an email.
    accountLinking: { enabled: true, disableImplicitLinking: true },
    modelName: 'auth_accounts',
    fields: {
      // Map snake_case columns to camelCase expected by better-auth
      userId: 'account_id',
      accountId: 'provider_account_id',
      providerId: 'provider_id',
      accessToken: 'access_token',
      refreshToken: 'refresh_token',
      accessTokenExpiresAt: 'access_token_expires_at',
      refreshTokenExpiresAt: 'refresh_token_expires_at',
      idToken: 'id_token',
      password: 'password', // Added for credential auth
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
  },

  // Verification table (email verification, password reset)
  verification: {
    modelName: 'auth_verifications',
    fields: {
      expiresAt: 'expires_at',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
  },

  // Advanced options
  advanced: {
    // Secure cookies in production, unless the install is deliberately
    // served over plain http from another machine (config/public-address.ts).
    useSecureCookies: useSecureCookies(),
    // Per-visitor sign-in limits: the address comes from the header index.ts
    // sets from Express (see CLIENT_IP_HEADER), not from a client header.
    ipAddress: {
      ipAddressHeaders: [CLIENT_IP_HEADER],
    },
    // Cookie prefix
    cookiePrefix: 'helios',
    // Core's ids are uuids.
    database: { generateId: () => randomUUID() },
    // Allow cross-origin requests with credentials
    crossSubDomainCookies: {
      enabled: false,
    },
  },

  // Plugins
  plugins: [
    // What the web app shows about the signed-in person (name, role, default
    // view, permissions), read from the directory on every session lookup. The
    // role and permissions are core's; they only shape the screens:
    // every request is authorised by the server (middleware/auth.ts).
    customSession(async ({ user, session }) => {
      const r = await pool.query(
        `SELECT first_name, last_name, role, is_external_admin, default_view, is_active, department,
                role_names, helios_account_permissions(id) AS permissions
           FROM person_directory WHERE id = $1`,
        [user.id],
      );
      const p = r.rows[0] ?? {};
      return {
        session,
        user: {
          ...user,
          firstName: p.first_name ?? null,
          lastName: p.last_name ?? null,
          role: p.role ?? 'user',
          isExternalAdmin: p.is_external_admin === true,
          defaultView: p.default_view ?? null,
          isActive: p.is_active !== false,
          department: p.department ?? null,
          // What the screens may offer: the account's role permissions.
          // Every request is still checked by the server.
          permissions: Array.isArray(p.permissions) ? p.permissions : [],
          roleNames: Array.isArray(p.role_names) ? p.role_names : [],
        },
      };
    }),
    twoFactor({
      issuer: 'Helios',
      // The plugin's names on core's tables.
      schema: {
        user: { fields: { twoFactorEnabled: 'two_factor_enabled' } },
        twoFactor: {
          modelName: 'two_factor',
          fields: {
            backupCodes: 'backup_codes',
            userId: 'account_id',
            failedVerificationCount: 'failed_verification_count',
            lockedUntil: 'locked_until',
          },
        },
      },
      totpOptions: {
        period: 30,
        digits: 6,
      },
    }),
    passkey({
      rpName: 'Helios',
      schema: {
        passkey: {
          modelName: 'passkeys',
          fields: {
            publicKey: 'public_key',
            userId: 'account_id',
            credentialID: 'credential_id',
            deviceType: 'device_type',
            backedUp: 'backed_up',
            createdAt: 'created_at',
          },
        },
      },
      rpID: passkeyRpId(),
      origin: passkeyOrigin(),
    }),
  ],

  // Trusted origins for CORS
  // Build trusted origins list from environment and defaults
  trustedOrigins: (() => {
    const origins = new Set<string>([
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost',
      'http://localhost:80',
    ]);

    // Add FRONTEND_URL if set
    const frontendUrl = process.env['FRONTEND_URL'];
    if (frontendUrl) {
      origins.add(frontendUrl);
      // Also add without explicit port 80
      if (frontendUrl.endsWith(':80')) {
        origins.add(frontendUrl.replace(':80', ''));
      }
    }

    // PUBLIC_URL is the address people type; it is always trusted.
    const publicUrl = publicAddress();
    if (publicUrl) origins.add(publicUrl);

    // Add APP_URL if set (backend URL)
    const appUrl = process.env['APP_URL'];
    if (appUrl) {
      origins.add(appUrl);
    }

    // Add additional trusted origins from TRUSTED_ORIGINS env var (comma-separated)
    const additionalOrigins = process.env['TRUSTED_ORIGINS'];
    if (additionalOrigins) {
      additionalOrigins.split(',').forEach(origin => {
        const trimmed = origin.trim();
        if (trimmed) origins.add(trimmed);
      });
    }

    // In development, dynamically allow local network IPs
    // This is safe because it's only for non-production environments
    if (process.env['NODE_ENV'] !== 'production') {
      // Get the host IP from common env vars or use a broad pattern
      const hostIp = process.env['HOST_IP'] || process.env['SERVER_IP'];
      if (hostIp) {
        origins.add(`http://${hostIp}`);
        origins.add(`http://${hostIp}:80`);
      }
    }

    // Loopback aliases. `localhost`, `127.0.0.1` and `[::1]` are the same
    // machine; trusting one and refusing the others protects nothing and costs
    // an afternoon. Whenever any loopback form is configured, accept all three.
    //
    // Ported from the same fix applied to aegis and the control plane on
    // 2026-08-18. Helios was not covered then, and a UI survey on 2026-08-21
    // found sign-in at http://localhost:8083 returning 403 INVALID_ORIGIN.
    const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
    for (const origin of Array.from(origins)) {
      try {
        const u = new URL(origin);
        if (!LOOPBACK.includes(u.hostname) && u.hostname !== '::1') continue;
        for (const host of LOOPBACK) {
          origins.add(`${u.protocol}//${host}${u.port ? `:${u.port}` : ''}`);
        }
      } catch {
        // Not a parseable URL — leave it exactly as configured.
      }
    }

    const list = Array.from(origins);

    // Say WHICH origins are trusted, at boot.
    //
    // Better Auth rejects an unlisted Origin with a bare 403
    // {"code":"INVALID_ORIGIN"}; the UI renders "Invalid origin" and nothing
    // else. In a test environment that is a nuisance. In production, if the
    // deployed hostname is not on this list then NOBODY can sign in — including
    // the person who would fix it — and there is no recovery path through the
    // UI. This line is the only warning an operator gets.
    //
    // It also exposes the failure that caused the survey finding: FRONTEND_URL
    // is commonly the INTERNAL url (http://localhost:80) while users reach the
    // app on the published port (http://localhost:8083). The internal value is
    // trusted; the browser's actual Origin is not.
    // eslint-disable-next-line no-console
    console.info(`[auth] helios trusted origins: ${list.join(', ')}`);
    // eslint-disable-next-line no-console
    console.info(
      '[auth] Sign-in from any other origin returns 403 "Invalid origin". ' +
        'Add more with TRUSTED_ORIGINS (comma-separated) and restart.'
    );

    return list;
  })(),

});
}

/**
 * The sign-in library. Replaced (not mutated) when the Google sign-in client
 * changes in Settings, so a new client works without restarting Helios. ESM
 * live bindings mean importers always see the current one.
 */
export let auth = createAuth(currentGoogleSignIn);

export function googleSignInActive(): boolean {
  return currentGoogleSignIn !== null;
}

/** Rebuild the library with the Google sign-in client now in effect. */
export async function reloadAuth(): Promise<void> {
  const { effectiveGoogleSignIn } = await import('../services/google-sign-in-settings.service.js');
  const { config } = await effectiveGoogleSignIn();
  currentGoogleSignIn = config;
  auth = createAuth(config);
  // Google as the organization's sign-in provider, with a rule for the
  // organization's domain, whenever Sign in with Google is on: at start-up and when the
  // client is saved in Settings (not only at first-run setup). Idempotent.
  if (config) {
    try {
      const { ensureGoogleProvider } = await import('./sign-in.js');
      const { db } = await import('../database/connection.js');
      const orgs = await db.query('SELECT id FROM organizations ORDER BY created_at');
      for (const row of orgs.rows) await ensureGoogleProvider(row.id);
    } catch (error: any) {
      // eslint-disable-next-line no-console
      console.error('[auth] Sign in with Google is on but its provider could not be prepared:', error?.message);
    }
  }
}

// Export auth type for use in other files
export type Auth = ReturnType<typeof createAuth>;

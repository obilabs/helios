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
 * Password Migration (2025-12-26):
 * Passwords were migrated from organization_users.password_hash to
 * auth_accounts.password with provider_id = 'credential'.
 * See: database/migrations/062_add_password_to_auth_accounts.sql
 */

import { betterAuth } from 'better-auth';
import { createAuthMiddleware, isAPIError } from 'better-auth/api';
import { accountSecurityEvent } from './account-security-events.js';
import { twoFactor } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { Pool } from 'pg';
import bcrypt from 'bcryptjs';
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

  // Stamp organization_users.last_login whenever a sign-in completes. Every
  // completed sign-in through these endpoints (password, two-factor, passkey)
  // creates one session, so this is the single point they all pass through.
  databaseHooks: {
    session: {
      create: {
        // D-084: one gate for every sign-in method. A deactivated, suspended or
        // deleted person gets no session, however they signed in.
        before: async (session) => {
          const { sessionAllowed } = await import('./session-gate.js');
          if (!(await sessionAllowed(session.userId))) return false;
        },
        after: async (session) => {
          const { recordLastLoginForSession } = await import('./last-login.js');
          await recordLastLoginForSession(session);
        },
      },
      // Sign-out (and any other removal by the library): open sockets that
      // rode this session are checked again and closed.
      delete: {
        after: async (session) => {
          const { sessionRemoved } = await import('./session-gate.js');
          sessionRemoved(session.userId);
        },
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
      userId: 'user_id',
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
  },

  // Map to existing user table
  user: {
    modelName: 'organization_users',
    fields: {
      // Map snake_case columns to camelCase expected by better-auth
      email: 'email',
      name: 'first_name', // better-auth uses 'name', we use first_name
      // The profile picture column is avatar_url; photo_url never existed.
      image: 'avatar_url',
      emailVerified: 'email_verified',
      createdAt: 'created_at',
      updatedAt: 'updated_at',
    },
    // Additional fields we need in user sessions.
    // SECURITY: `input: false` on role / organizationId / isExternalAdmin /
    // isActive means better-auth will NEVER accept these from client request
    // bodies (e.g. a crafted sign-up payload). They are read from the DB only.
    // Privilege is granted server-side (admin elevation route), never self-served.
    additionalFields: {
      firstName: {
        type: 'string',
        fieldName: 'first_name',
      },
      lastName: {
        type: 'string',
        fieldName: 'last_name',
      },
      role: {
        type: 'string',
        fieldName: 'role',
        input: false,
      },
      organizationId: {
        type: 'string',
        fieldName: 'organization_id',
        input: false,
      },
      isExternalAdmin: {
        type: 'boolean',
        fieldName: 'is_external_admin',
        input: false,
      },
      defaultView: {
        type: 'string',
        fieldName: 'default_view',
      },
      isActive: {
        type: 'boolean',
        fieldName: 'is_active',
        input: false,
      },
      department: {
        type: 'string',
        fieldName: 'department',
      },
    },
  },

  // Sign in with Google (D-084), only when the install has a client for it.
  // Never creates an account (disableSignUp) and never links one by email
  // (disableImplicitLinking): a Google sign-in reaches only the account that
  // migration 118 linked to that exact Google user id. hd '*' refuses personal
  // Google accounts outright.
  ...(googleSignIn
    ? {
        socialProviders: {
          google: {
            clientId: googleSignIn.clientId,
            clientSecret: googleSignIn.clientSecret,
            disableSignUp: true,
            disableImplicitSignUp: true,
            hd: '*',
            prompt: 'select_account' as const,
          },
        },
      }
    : {}),

  // Account table configuration (for credential and SSO providers)
  account: {
    // Links are made by Helios (migration 118), never by matching an email.
    accountLinking: { enabled: true, disableImplicitLinking: true },
    modelName: 'auth_accounts',
    fields: {
      // Map snake_case columns to camelCase expected by better-auth
      userId: 'user_id',
      accountId: 'account_id',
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
    // Allow cross-origin requests with credentials
    crossSubDomainCookies: {
      enabled: false,
    },
  },

  // Plugins
  plugins: [
    twoFactor({
      issuer: 'Helios',
      // Map the plugin's names onto the snake_case tables (migrations 067, 103).
      schema: {
        user: { fields: { twoFactorEnabled: 'two_factor_enabled' } },
        twoFactor: {
          modelName: 'two_factor',
          fields: {
            backupCodes: 'backup_codes',
            userId: 'user_id',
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
            userId: 'user_id',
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
}

// Export auth type for use in other files
export type Auth = ReturnType<typeof createAuth>;

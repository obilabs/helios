/**
 * Limits on refused sign-in attempts, on every way in: email and password,
 * Sign in with Google, two-factor codes, passkeys, and the set-password and
 * reset links.
 *
 * Two counts, each SIGN_IN_ATTEMPTS refused attempts per 15 minutes:
 * - per visitor address, across all of those paths (many accounts tried from
 *   one place);
 * - per account (one account tried from many places), where the request names
 *   the account: the email, the pending two-factor sign-in, the passkey, or the
 *   link's token.
 *
 * Only refused attempts count, so people who sign in correctly are never slowed.
 * Reaching a limit means waiting for the window to pass (429 with Retry-After):
 * the account itself is never disabled, so nobody can lock another person out
 * for longer than the wait.
 *
 * On in every environment, independent of RATE_LIMIT_ENABLED (which the
 * development compose file turns off). SIGN_IN_LIMIT_ENABLED=false turns it off,
 * for automated tests only.
 *
 * Counts are kept in memory, per backend process (one backend container).
 */
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { errorResponse } from '../utils/response.js';
import { ErrorCode } from '../types/error-codes.js';

/** Refused attempts allowed per window, per address and per account. */
export const SIGN_IN_ATTEMPTS = 10;
export const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;

const MESSAGE = 'Too many sign-in attempts. Wait 15 minutes and try again.';

export type SignInKind = 'password' | 'google' | 'two-factor' | 'passkey' | 'reset';

/**
 * Which sign-in path a request is on, from its path below /api/auth or
 * /api/v1/auth; null for everything else (session reads, sign-out, settings).
 * Express routes without regard to case, so this does too.
 */
export function signInKind(path: string): SignInKind | null {
  const p = path.toLowerCase().replace(/\/+$/, '');
  if (p === '/sign-in/email') return 'password';
  if (p === '/sign-in/social' || p.startsWith('/callback/') || p.startsWith('/oauth2/callback')) return 'google';
  if (p.startsWith('/two-factor/verify') || p === '/two-factor/send-otp') return 'two-factor';
  if (p === '/sign-in/passkey' || p.startsWith('/passkey/verify-authentication') || p.startsWith('/passkey/generate-authenticate-options')) return 'passkey';
  if (p === '/request-password-reset' || p === '/forget-password' || p.startsWith('/reset-password') ||
      p === '/setup-password' || p === '/verify-setup-token') return 'reset';
  // Any other sign-in route the library adds later is still limited.
  if (p.startsWith('/sign-in/')) return 'password';
  return null;
}

/** The visitor address; IPv6 counted per /64, as one host usually holds the whole /64. */
export function addressKey(ip: string | undefined): string {
  const raw = (ip ?? '').trim().toLowerCase();
  const mapped = raw.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!raw.includes(':')) return raw;
  const [head, tail = ''] = raw.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = raw.includes('::')
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right]
    : left;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().slice(0, 512) : '';
}

/** The account a sign-in request names, or '' when it names none before the provider answers. */
export function accountKey(req: Request, kind: SignInKind): string {
  const body = (req.body ?? {}) as Record<string, any>;
  switch (kind) {
    case 'password':
      return text(body.email) ? `email:${text(body.email)}` : '';
    case 'reset': {
      if (text(body.email)) return `email:${text(body.email)}`;
      const token = text(body.token) || text(req.query?.['token']);
      return token ? `token:${token}` : '';
    }
    case 'two-factor': {
      // The pending sign-in is named by the library's two-factor cookie.
      const cookies = (req as Request & { cookies?: Record<string, string> }).cookies ?? {};
      const name = Object.keys(cookies).find((n) => n.includes('two_factor'));
      return name ? `two-factor:${cookies[name]}` : '';
    }
    case 'passkey': {
      const id = text(body.response?.id) || text(body.id);
      return id ? `passkey:${id}` : '';
    }
    case 'google':
      // Google checks the password; nothing names a Helios account before it answers.
      return '';
  }
}

/** A refused attempt: an error answer, or a redirect that carries an error. */
function refused(_req: Request, res: Response): boolean {
  if (res.statusCode >= 400) return true;
  if (res.statusCode >= 300) {
    const location = String(res.getHeader('location') ?? '');
    return /[?&]error=/.test(location);
  }
  return false;
}

function limiter(key: (req: Request) => string): RequestHandler {
  return rateLimit({
    windowMs: SIGN_IN_WINDOW_MS,
    max: SIGN_IN_ATTEMPTS,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (req, res) => !refused(req, res),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: key,
    // The keys are built here (address normalised above), not from req.ip as given.
    validate: false,
    handler: (_req, res, _next, options) => {
      res.setHeader('Retry-After', String(Math.ceil(options.windowMs / 1000)));
      errorResponse(res, ErrorCode.RATE_LIMIT_EXCEEDED, MESSAGE);
    },
  });
}

export function signInLimitEnabled(): boolean {
  return process.env['SIGN_IN_LIMIT_ENABLED'] !== 'false';
}

/**
 * Mount on /api/auth and /api/v1/auth, before the sign-in library and Helios's
 * own auth routes. Each call keeps its own counts.
 */
export function signInLimits(): RequestHandler {
  if (!signInLimitEnabled()) return (_req, _res, next) => next();

  const byAddress = limiter((req) => `address:${addressKey(req.ip)}`);
  const byAccount = limiter((req) => `account:${accountKey(req, signInKind(req.path)!)}`);

  return (req: Request, res: Response, next: NextFunction) => {
    const kind = signInKind(req.path);
    if (!kind) return next();
    byAddress(req, res, (err?: unknown) => {
      if (err) return next(err);
      if (!accountKey(req, kind)) return next();
      byAccount(req, res, next);
    });
  };
}

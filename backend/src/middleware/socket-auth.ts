import jwt from 'jsonwebtoken';
import { getJwtSecret } from '../config/secrets.js';
import type { IncomingHttpHeaders } from 'http';
import { db } from '../database/connection.js';
import { userFromSessionHeaders } from './auth.js';
import { CSRF_COOKIE, verifyCsrfToken } from './csrf.js';
import { mayHaveSession, requestAccess, roleForRequest } from '../lib/session-gate.js';

export interface SocketUser {
  id: string;
  email: string;
  organizationId: string;
  role: string;
}

export async function authenticateSocketToken(token: string): Promise<SocketUser | null> {
  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, getJwtSecret()) as any;

    // The same gate as every sign-in and every request: the person still
    // exists and is not deactivated, suspended or deleted.
    const query = `
      SELECT id, email, organization_id, role, is_active, status, deleted_at
      FROM organization_users
      WHERE id = $1
    `;

    const result = await db.query(query, [decoded.userId]);
    const user = result.rows[0];

    if (!mayHaveSession(user)) {
      return null;
    }

    return {
      id: user.id,
      email: user.email,
      organizationId: user.organization_id,
      role: user.role,
    };
  } catch (error) {
    return null;
  }
}

/** What the gateway needs from a Socket.IO handshake to decide who is connecting. */
export interface SocketHandshake {
  auth?: Record<string, unknown>;
  headers: IncomingHttpHeaders;
}

/** One cookie's value from a `Cookie` request header, or null. */
function cookieFromHeader(header: string | undefined, name: string): string | null {
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Who is opening this socket? The same two ways the HTTP API accepts
 * (middleware/auth.ts), in the same order:
 *
 *   1. an access token in `auth.token` (setup auto-login, scripts);
 *   2. the browser's session cookie, which is how a signed-in admin arrives.
 *
 * The session cookie is accepted only with the CSRF token echoed in
 * `auth.csrfToken` (middleware/csrf.ts). A WebSocket handshake is not subject
 * to CORS, so without the echo any page the admin has open could ride the
 * cookie; only the app's own pages can read the token to send it.
 *
 * A person the API would refuse (no longer allowed a session, or still to
 * choose their own password) gets no socket either.
 */
export async function authenticateSocketHandshake(handshake: SocketHandshake): Promise<SocketUser | null> {
  const token = handshake.auth?.token;
  const fromToken = typeof token === 'string' ? await authenticateSocketToken(token) : null;
  if (fromToken) return fromToken;

  const csrfCookie = cookieFromHeader(handshake.headers.cookie, CSRF_COOKIE);
  if (!verifyCsrfToken(csrfCookie, handshake.auth?.csrfToken)) return null;

  const session = await userFromSessionHeaders(handshake.headers);
  if (!session || !session.organizationId) return null;
  // The same per-request gate as the API: a person who may no longer have a
  // session (suspended, blocked, deleted, deactivated) or who must still
  // choose their own password gets no socket. A failed lookup refuses.
  let role = session.role;
  try {
    const access = await requestAccess(session.userId);
    if (!access.allowed || access.mustChangePassword) return null;
    // A person who is no longer an administrator does not connect as one.
    role = roleForRequest(session.role, access);
  } catch {
    return null;
  }

  return {
    id: session.userId,
    email: session.email,
    organizationId: session.organizationId,
    role,
  };
}

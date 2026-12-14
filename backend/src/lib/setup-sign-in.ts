/**
 * First-run setup ends signed in: the new administrator gets the same session
 * cookie the sign-in page would give them, through the same endpoint
 * (better-auth's email sign-in), so the same session gate, last-login stamp
 * and sign-in audit row apply. There is no other sign-in path.
 */
import type { Request, Response } from 'express';

/** Sign the person in and put the session cookie(s) on the response. True when a session was started. */
export async function startSessionAfterSetup(
  req: Pick<Request, 'headers' | 'ip'>,
  res: Pick<Response, 'append'>,
  email: string,
  password: string,
): Promise<boolean> {
  const { auth } = await import('./auth.js');
  const { CLIENT_IP_HEADER } = await import('../config/public-address.js');

  const headers = new Headers();
  const userAgent = req.headers['user-agent'];
  if (typeof userAgent === 'string') headers.set('user-agent', userAgent);
  // The address better-auth records on the session, worked out by Express.
  headers.set(CLIENT_IP_HEADER, req.ip ?? '');

  const result = await auth.api.signInEmail({
    body: { email, password },
    headers,
    returnHeaders: true,
  });
  const cookies = result.headers.getSetCookie();
  for (const cookie of cookies) res.append('Set-Cookie', cookie);
  return cookies.length > 0;
}

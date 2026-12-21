/**
 * The MTP surface (/api/v1/mtp/*), whose wire contract is frozen: its
 * refusal bodies keep their older shape while every other route answers
 * core's. The one definition; no imports, so any middleware can use it.
 */

/**
 * Whether a path is on the MTP surface. Takes the path as a middleware sees
 * it: below /api/v1 (`/mtp/poll`), below /api (`/v1/mtp/poll`) or in full
 * (`/api/v1/mtp/poll`); a query string is ignored. Case-insensitive, as
 * Express routing is: /api/v1/MTP/poll reaches the MTP router.
 */
export function onMtpPath(path: string | undefined): boolean {
  let p = (path ?? '').split('?')[0].toLowerCase();
  if (p.startsWith('/api/v1/')) p = p.slice(7);
  else if (p.startsWith('/v1/')) p = p.slice(3);
  return p === '/mtp' || p.startsWith('/mtp/');
}

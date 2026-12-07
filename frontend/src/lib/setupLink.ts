/**
 * Where the password setup page finds its token.
 *
 * A setup link carries the token in the fragment (`/setup-password#token=...`).
 * A browser never sends the fragment to a server, so the token is not written
 * to a web server or proxy log and is not passed on in a Referer header. The
 * page reads it here and sends it in the body of its requests.
 *
 * Links sent by earlier builds carry it in the query (`?token=...`); those
 * still work. The fragment wins when an address has both.
 */
export interface AddressParts {
  /** window.location.hash, with or without the leading '#'. */
  hash: string;
  /** window.location.search, with or without the leading '?'. */
  search: string;
}

export interface SetupTokenInAddress {
  token: string;
  /** True for an older link, which carries the token in the query. */
  fromQuery: boolean;
}

function tokenParam(text: string, lead: string): string | null {
  const body = text.startsWith(lead) ? text.slice(1) : text;
  const value = new URLSearchParams(body).get('token');
  return value && value.trim() ? value.trim() : null;
}

export function setupTokenFromAddress(address: AddressParts): SetupTokenInAddress | null {
  const fromFragment = tokenParam(address.hash || '', '#');
  if (fromFragment) return { token: fromFragment, fromQuery: false };
  const fromQuery = tokenParam(address.search || '', '?');
  if (fromQuery) return { token: fromQuery, fromQuery: true };
  return null;
}

/**
 * The address to show once the token has been read from an older link: the
 * same page with the token moved to the fragment, so a reload still works and
 * the token is no longer in a part of the address that gets sent anywhere.
 */
export function setupAddressWithFragment(pathname: string, token: string): string {
  return `${pathname}#token=${encodeURIComponent(token)}`;
}

/**
 * Reading Google Directory API paths for the proxy's follow-up bookkeeping.
 *
 * After a call to Google succeeds, the proxy updates Helios's own copy (a user
 * was deleted, a group was removed). To do that it has to know which resource
 * the call was about, and it must only act when the call addressed that
 * resource ITSELF:
 *
 *   DELETE users/ana@example.com                  -> the user ana@example.com
 *   DELETE users/ana@example.com/aliases/a@x.com  -> an alias, NOT the user
 *   DELETE groups/team@example.com/members/ana    -> a membership, NOT the group
 *
 * The key also arrives URL-encoded (ana%40example.com). Compared as written it
 * matches no row, and the bookkeeping silently does nothing.
 */

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * The key of the resource a path addresses directly, decoded, or null when the
 * path is a collection (`users`) or something beneath a resource
 * (`users/{key}/aliases/...`).
 */
export function directResourceKey(path: string, collection: 'users' | 'groups'): string | null {
  const clean = path.split('?')[0].replace(/\/+$/, '');
  const match = clean.match(new RegExp(`(?:^|/)${collection}/([^/]+)$`));
  if (!match) return null;
  const key = decode(match[1]).trim();
  return key || null;
}

/** True for an entry in a user listing that Google reports as deleted. */
export function isDeletedListing(user: { deletionTime?: unknown } | null | undefined): boolean {
  return !!user && user.deletionTime !== undefined && user.deletionTime !== null && user.deletionTime !== '';
}

/**
 * The person a proxied call acts on, read from its path, or null. The target
 * rule (lib/account-guard.ts) is asked of it as of the X-Impersonate-User
 * header.
 *
 *   Google:    a change under admin/directory/v1/users/{key}  (password,
 *              suspension, aliases, admin status, deletion), and anything
 *              under gmail/v1/users/{key} other than "me".
 *   Microsoft: a change under {v1.0|beta}/users/{key}.
 *
 * Reads of the directory are not an action on the person.
 */
export function proxyPathTarget(provider: 'google' | 'microsoft', method: string, path: string): string | null {
  const clean = path.split('?')[0].replace(/^\/+/, '');
  const changes = !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
  const key = (m: RegExpMatchArray | null): string | null => {
    const k = m ? decode(m[1]).trim() : '';
    return k && k.toLowerCase() !== 'me' ? k : null;
  };
  if (provider === 'google') {
    if (changes) {
      const k = key(clean.match(/^admin\/directory\/v1\/users\/([^/]+)/));
      if (k) return k;
    }
    return key(clean.match(/^gmail\/v1\/users\/([^/]+)/));
  }
  return changes ? key(clean.match(/^(?:v1\.0|beta)\/users\/([^/]+)/)) : null;
}

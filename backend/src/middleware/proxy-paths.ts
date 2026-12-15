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
 *              suspension, aliases, admin status, deletion), anything
 *              under gmail/v1/users/{key} other than "me", and a change to a
 *              group member: admin/directory/v1/groups/{group}/members/{key},
 *              or the member a POST to .../members names in its body.
 *   Microsoft: a change under {v1.0|beta}/users/{key}, and a change to a
 *              group member: groups/{group}/members/{key}/$ref, or the
 *              directory object a POST to groups/{group}/members/$ref names.
 *
 * Reads of the directory are not an action on the person.
 */
export function proxyPathTarget(
  provider: 'google' | 'microsoft', method: string, path: string, body?: unknown,
): string | null {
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
      const member = key(clean.match(/^admin\/directory\/v1\/groups\/[^/]+\/members\/([^/]+)/));
      if (member) return member;
      if (/^admin\/directory\/v1\/groups\/[^/]+\/members\/?$/.test(clean)) {
        const named = (body as { email?: unknown; id?: unknown } | null | undefined);
        const k2 = typeof named?.email === 'string' ? named.email : typeof named?.id === 'string' ? named.id : '';
        return k2.trim() || null;
      }
    }
    return key(clean.match(/^gmail\/v1\/users\/([^/]+)/));
  }
  if (!changes) return null;
  const user = key(clean.match(/^(?:v1\.0|beta)\/users\/([^/]+)/));
  if (user) return user;
  const member = key(clean.match(/^(?:v1\.0|beta)\/groups\/[^/]+\/(?:members|owners)\/([^/$][^/]*)/));
  if (member) return member;
  if (/^(?:v1\.0|beta)\/groups\/[^/]+\/(?:members|owners)\/\$ref\/?$/.test(clean)) {
    const ref = (body as Record<string, unknown> | null | undefined)?.['@odata.id'];
    const m = typeof ref === 'string' ? ref.match(/\/(?:users|directoryObjects)\/([^/?]+)\/?$/) : null;
    return key(m);
  }
  return null;
}

/**
 * Proxied calls Helios does not pass on, with the reason, or null. These are
 * call shapes whose member or person changes Helios cannot read from the
 * path, so it could neither hold them to the target rule nor follow them in
 * its own group copy; use the plain per-member calls instead.
 *
 *   Both:      a path with an empty, "." or ".." segment, or an encoded "/"
 *              or "\" in a segment.
 *   Microsoft: $batch; a group create or change whose body sets
 *              members@odata.bind or owners@odata.bind; a change addressed
 *              by key in parentheses (groups('id'), users('id')); and a
 *              member removal by query ($ref?$id=...).
 */
export function proxyRefusedShape(
  provider: 'google' | 'microsoft', method: string, path: string, body?: unknown,
): string | null {
  const [rawPath, query = ''] = path.split('?');
  const segments = rawPath.replace(/^\/+/, '').split('/');
  if (segments.slice(0, -1).some((s) => s === '') || segments.some((s) => {
    const d = decode(s);
    return d === '.' || d === '..' || /%2f|%5c/i.test(s);
  })) {
    return 'This path shape is not passed on. Use a plain path.';
  }
  if (provider !== 'microsoft') return null;
  const clean = rawPath.replace(/^\/+/, '');
  const m = method.toUpperCase();
  const changes = !['GET', 'HEAD', 'OPTIONS'].includes(m);
  if (segments.some((s) => s.toLowerCase() === '$batch')) {
    return 'Microsoft Graph $batch is not passed on. Send each call on its own.';
  }
  if (!changes) return null;
  if (/^(?:v1\.0|beta)\/(?:groups|users)\(/i.test(clean)) {
    return 'Address the group or user by /groups/{id} or /users/{id}, not by key in parentheses.';
  }
  if (/^(?:v1\.0|beta)\/groups(?:\/[^/]+)?\/?$/i.test(clean) && body && typeof body === 'object') {
    const bound = Object.keys(body as Record<string, unknown>)
      .find((k) => /^(?:members|owners)@odata\.bind$/i.test(k));
    if (bound) {
      return `${bound} is not passed on. Create or change the group, then add each member with groups/{id}/members/$ref.`;
    }
  }
  if (m === 'DELETE' && /^(?:v1\.0|beta)\/groups\/[^/]+\/(?:members|owners)\/\$ref\/?$/i.test(clean)
      && /(?:^|&)(?:%24|\$)id=/i.test(query)) {
    return 'Remove a member with groups/{id}/members/{memberId}/$ref.';
  }
  return null;
}

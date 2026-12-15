/**
 * Who may use the API proxies (`/api/v1/google/*`, `/api/v1/microsoft/graph/*`).
 *
 * The proxies act with the organization's delegated authority over its whole
 * workspace, so they are an administrator's tool. This is the one statement of
 * that rule; the route gate (middleware/proxy-admin-gate.ts) and the relay seam
 * (services/relay/enforce.ts) both apply it.
 *
 * Dependency-free apart from the role policy, so services and middleware can
 * both import it.
 */
import { isAdminRole } from './roles.js';

/** Machine-readable reason recorded when a caller is refused by this rule. */
export const PROXY_ADMIN_REQUIRED = 'admin-required';

export interface ProxyCaller {
  /**
   * The caller's role. For a signed-in person, their Helios role. For an API
   * key, `admin` only when the key was issued with the `admin` permission
   * (the proxies derive it that way; a key never carries more than it was
   * issued with).
   */
  role: string | null | undefined;
  /** True when the request was authenticated by an API key, not a session. */
  viaApiKey: boolean;
}

/**
 * May this caller use a proxy at all?
 *
 * - An administrator (utils/roles.ts, the same definition `requireAdmin` uses):
 *   yes. With relay enforcement on, the relay rules still decide each request.
 * - An API key without the `admin` permission: only where relay rules are
 *   being enforced, because then its issued permissions are the ceiling and
 *   the rules decide. With enforcement off there is nothing to narrow it, so
 *   it is refused.
 * - Any other signed-in person (manager, user): never. Relay rules narrow an
 *   administrator's or a key's authority; they do not give a non-administrator
 *   session a way in.
 *
 * `relayEnforcing` must be false for a proxy that relay rules do not cover.
 */
export function proxyCallerAllowed(caller: ProxyCaller, relayEnforcing: boolean): boolean {
  if (isAdminRole(caller.role)) return true;
  return caller.viaApiKey && relayEnforcing;
}

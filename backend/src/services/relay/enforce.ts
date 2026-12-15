/**
 * API Relay Authorization — enforcement orchestration for the transparent proxy.
 *
 * This is the seam between the live proxy (middleware/transparent-proxy.ts) and
 * the pure policy engine (policy.ts / batch.ts). One entry point:
 *
 *   enforceRelayAuthorization(input) =>
 *     { mode: 'passthrough' }               feature flag OFF and the caller is
 *                                           an administrator — forwarded as before
 *     { mode: 'deny', reason, audit }       flag ON and the engine denied —
 *                                           the proxy MUST NOT forward
 *     { mode: 'forward', scopes, audit }    flag ON and allowed — forward with
 *                                           ONLY these OAuth scopes minted
 *
 * Fail-closed properties:
 *   - Flag OFF and a non-administrator    => deny (admin-required). Without
 *     enforcement there are no rules to narrow a caller, so only an
 *     administrator passes (utils/proxy-access.ts).
 *   - Unknown/missing org under the flag  => deny (default-deny).
 *   - Unparseable batch                   => deny (never passed through).
 *   - Resource with no scope mapping      => deny (never mint broad scopes).
 *   - A DB error while loading rules propagates; the proxy's error handler
 *     returns 500 WITHOUT forwarding.
 */
import { featureFlagsService } from '../feature-flags.service.js';
import {
  callerCeiling,
  descriptorFromPath,
  evaluate,
  type Decision,
  type RelayConfig,
} from './policy.js';
import { authorizeGoogleBatch, parseGoogleBatch, type BatchDecision } from './batch.js';
import { selectScopesForRequest, selectScopesForBatch } from './scopes.js';
import { loadRelayAuthorization } from './store.js';
import { PROXY_ADMIN_REQUIRED } from '../../utils/proxy-access.js';

/** The feature flag gating the WHOLE enforcement path. OFF by default. */
export const RELAY_FEATURE_FLAG = 'api_relay';

/** Are relay rules being enforced (the global switch)? */
export function isRelayEnforcing(): Promise<boolean> {
  return featureFlagsService.isEnabled(RELAY_FEATURE_FLAG);
}

/**
 * What the proxy does with a request right now, in one word. The two switches
 * (the global flag and the organization's relay toggle) give three states, not
 * two:
 *
 *   off        the flag is off: no rules apply and requests pass through, for
 *              administrators only;
 *   refusing   the flag is on and the relay is off: every request is refused
 *              (`relay-disabled`), whatever the rules say;
 *   enforcing  both are on: only requests that match an allow rule pass.
 *
 * This is the one place the state is worked out for display. The admin surface
 * (routes/relay.routes.ts) reports it and the Settings card shows it; neither
 * combines the switches itself. relay-enforcement.test.ts checks that each
 * state names what enforceRelayAuthorization() actually does in it.
 */
export type RelayState = 'off' | 'refusing' | 'enforcing';

export function relayState(flagOn: boolean, config: Pick<RelayConfig, 'relayEnabled'>): RelayState {
  if (!flagOn) return 'off';
  return config.relayEnabled ? 'enforcing' : 'refusing';
}

export interface RelayCallerInput {
  /** Derived from the API key's actual permissions / the user's role — never
   *  hardcoded. Admin => full ceiling; otherwise `patterns` is the ceiling. */
  isAdmin: boolean;
  /** Relay match patterns representing a non-admin caller's maximum authority
   *  (e.g. an API key's issued permissions). Empty => the caller can reach
   *  nothing through the relay (narrow-never-widen). */
  patterns: string[];
}

/** What gets recorded to the audit trail for every relay decision. */
export interface RelayAuditRecord {
  /** False only for the refusal made while enforcement is off. */
  enforced: boolean;
  allowed: boolean;
  reason: string;
  matchedRuleId?: string;
  resource?: string;
  method?: string;
  batch?: {
    subCount: number;
    deniedIndex?: number;
    subReasons?: string[];
  };
}

export type RelayVerdict =
  | { mode: 'passthrough' }
  | { mode: 'deny'; reason: string; audit: RelayAuditRecord }
  | { mode: 'forward'; scopes: string[]; audit: RelayAuditRecord };

export interface RelayEnforcementInput {
  organizationId: string | undefined;
  /** Google API path with the /api/v1/google/ prefix already stripped,
   *  e.g. 'admin/directory/v1/users/x@e.com'. */
  path: string;
  method: string;
  contentType?: string;
  /** The request body as express delivered it. Batch bodies must be a raw
   *  string (or Buffer) to be parseable; anything else is deny-on-unparseable. */
  body?: unknown;
  caller: RelayCallerInput;
  now?: number;
}

/** A request is a batch if Google's batch path or a multipart/mixed body. */
export function isBatchRequest(path: string, contentType?: string): boolean {
  const firstSegment = path.split('?')[0].split('/').filter(Boolean)[0];
  if (firstSegment && firstSegment.toLowerCase() === 'batch') return true;
  return typeof contentType === 'string' && contentType.toLowerCase().startsWith('multipart/mixed');
}

function extractBoundary(contentType?: string): string {
  if (!contentType) return '';
  const m = contentType.match(/boundary="?([^";]+)"?/i);
  return m ? m[1] : '';
}

function bodyAsString(body: unknown): string {
  if (typeof body === 'string') return body;
  if (Buffer.isBuffer(body)) return body.toString('utf8');
  return '';
}

function denyVerdict(
  reason: string,
  extra: Partial<RelayAuditRecord> = {},
): RelayVerdict {
  return {
    mode: 'deny',
    reason,
    audit: { enforced: true, allowed: false, reason, ...extra },
  };
}

/**
 * Authorize one proxy request. See the module docblock for the contract.
 */
export async function enforceRelayAuthorization(
  input: RelayEnforcementInput,
): Promise<RelayVerdict> {
  // With the flag OFF no rules apply, so the request is forwarded as before,
  // for an administrator only. The proxy route's gate has already refused
  // everyone else; holding the same rule here means a request can never pass
  // through on the strength of the flag alone (for example if enforcement is
  // switched off between the gate and this point).
  const flagOn = await isRelayEnforcing();
  if (!flagOn) {
    if (input.caller.isAdmin !== true) {
      return denyVerdict(PROXY_ADMIN_REQUIRED, { enforced: false });
    }
    return { mode: 'passthrough' };
  }

  // From here on, deny-by-default applies.
  if (!input.organizationId) {
    return denyVerdict('default-deny');
  }

  const { config, ruleSet } = await loadRelayAuthorization(input.organizationId);
  const caller = callerCeiling(input.caller.isAdmin === true, input.caller.patterns);
  const now = input.now ?? Date.now();

  if (isBatchRequest(input.path, input.contentType)) {
    const boundary = extractBoundary(input.contentType);
    const body = bodyAsString(input.body);
    const batchDecision: BatchDecision = authorizeGoogleBatch(
      body,
      boundary,
      'google',
      ruleSet,
      config,
      now,
      caller,
    );
    const batchAudit = {
      subCount: batchDecision.subDecisions?.length ?? 0,
      deniedIndex: batchDecision.deniedIndex,
      subReasons: batchDecision.subDecisions?.map((s) => s.decision.reason),
    };
    if (!batchDecision.allow) {
      return denyVerdict(batchDecision.reason, { batch: batchAudit });
    }
    // Minimal scopes = union across sub-requests; any unmapped sub denies all.
    const subs = parseGoogleBatch(body, boundary).map((s) => ({
      resource: descriptorFromPath('google', s.path, s.method).resource,
      method: s.method,
    }));
    const scopes = selectScopesForBatch(subs);
    if (scopes === null) {
      return denyVerdict('no-scope-mapping', { batch: batchAudit });
    }
    return {
      mode: 'forward',
      scopes,
      audit: { enforced: true, allowed: true, reason: 'allow', batch: batchAudit },
    };
  }

  // Single request.
  const descriptor = descriptorFromPath('google', '/' + input.path, input.method);
  const decision: Decision = evaluate(descriptor, ruleSet, config, now, caller);
  const base = {
    resource: descriptor.resource,
    method: input.method.toUpperCase(),
    matchedRuleId: decision.matchedRuleId,
  };
  if (!decision.allow) {
    return denyVerdict(decision.reason, base);
  }
  const scopes = selectScopesForRequest(descriptor.resource, input.method);
  if (scopes.length === 0) {
    // Allowed by rules but we cannot mint a MINIMAL token for it — refuse
    // rather than fall back to broad scopes.
    return denyVerdict('no-scope-mapping', base);
  }
  return {
    mode: 'forward',
    scopes,
    audit: { enforced: true, allowed: true, reason: 'allow', ...base },
  };
}

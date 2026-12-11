/**
 * Alive ping: the rules, with no database or network attached (so they can be
 * unit-tested). The runner is alive-ping.service.ts.
 *
 * Once a day a free (unlicensed) Helios tells Web it is still running, so Web
 * can count installs. It is the same signal Aegis and MTP send, with the same
 * switch, so a self-hoster learns one rule for every ObiLabs product:
 *
 *   - ON by default. Sends ONLY the install id (`helios_<random>`, made on first
 *     boot) and the Helios version. No users, domains, modules or counts.
 *   - TELEMETRY_ENABLED=false turns it off, along with every other report.
 *     HELIOS_TELEMETRY_ENABLED=false (the older setting) turns it off too.
 *   - Skipped when a licence key is set: the licence check already counts the
 *     install.
 *   - Skipped when the opt-in usage report (HELIOS_TELEMETRY_ENABLED=true) is on:
 *     that report already carries the install id, so a second ping adds nothing.
 */

export type Env = Record<string, string | undefined>;

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FLOOR_INTERVAL_MS = 60 * 60 * 1000;
export const PUBLIC_HEARTBEAT_URL = 'https://api.obilabs.dev/api/instances/heartbeat';

/**
 * The one off switch shared by every ObiLabs product. An explicit
 * HELIOS_TELEMETRY_ENABLED=false is honoured as off too: older releases
 * documented that line as "telemetry disabled", and an install that kept it
 * must not start sending after an upgrade.
 */
export function telemetryAllowed(env: Env = process.env): boolean {
  return env.TELEMETRY_ENABLED !== 'false' && env.HELIOS_TELEMETRY_ENABLED !== 'false';
}

export function heartbeatUrl(env: Env = process.env): string {
  return env.TELEMETRY_URL || env.HELIOS_TELEMETRY_URL || PUBLIC_HEARTBEAT_URL;
}

export function intervalMs(env: Env = process.env): number {
  const raw = Number(env.ALIVE_PING_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
  return Math.max(raw, FLOOR_INTERVAL_MS);
}

/** Why the ping will not run, or null when it will. */
export function skipReason(env: Env = process.env): 'off' | 'licensed' | 'usage-report-on' | null {
  if (!telemetryAllowed(env)) return 'off';
  if (env.HELIOS_LICENSE_KEY) return 'licensed';
  if (env.HELIOS_TELEMETRY_ENABLED === 'true') return 'usage-report-on';
  return null;
}

/** Everything the ping sends. Kept to two fields on purpose. */
export function buildAlivePing(instanceId: string, version: string): { instance_id: string; version: string } {
  return { instance_id: instanceId, version };
}

export type PingOutcome = 'sent' | 'off' | 'licensed' | 'usage-report-on' | 'refused' | 'failed';

/** One ping. Never throws. */
export async function sendAlivePing(
  deps: { getInstanceId: () => Promise<string>; version: string; fetch: typeof fetch },
  env: Env = process.env,
): Promise<PingOutcome> {
  const skip = skipReason(env);
  if (skip) return skip;
  try {
    const res = await deps.fetch(heartbeatUrl(env), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': `helios/${deps.version}` },
      body: JSON.stringify(buildAlivePing(await deps.getInstanceId(), deps.version)),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok ? 'sent' : 'refused';
  } catch {
    return 'failed';
  }
}

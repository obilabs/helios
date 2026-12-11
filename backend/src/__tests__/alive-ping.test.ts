import {
  buildAlivePing,
  heartbeatUrl,
  intervalMs,
  PUBLIC_HEARTBEAT_URL,
  sendAlivePing,
  skipReason,
} from '../services/alive-ping-config.js';

const ok = (async () => ({ ok: true })) as unknown as typeof fetch;

describe('alive ping', () => {
  it('is on by default for a free install', () => {
    expect(skipReason({})).toBeNull();
  });

  it('TELEMETRY_ENABLED=false turns it off', () => {
    expect(skipReason({ TELEMETRY_ENABLED: 'false' })).toBe('off');
  });

  it('an explicit HELIOS_TELEMETRY_ENABLED=false (the older setting) also turns it off', () => {
    expect(skipReason({ HELIOS_TELEMETRY_ENABLED: 'false' })).toBe('off');
    expect(skipReason({ HELIOS_TELEMETRY_ENABLED: '' })).toBeNull();
  });

  it('is skipped when licensed or when the usage report is on', () => {
    expect(skipReason({ HELIOS_LICENSE_KEY: 'k' })).toBe('licensed');
    expect(skipReason({ HELIOS_TELEMETRY_ENABLED: 'true' })).toBe('usage-report-on');
  });

  it('sends exactly two fields', () => {
    expect(Object.keys(buildAlivePing('helios_abc', '1.2.3')).sort()).toEqual(['instance_id', 'version']);
  });

  it('target: TELEMETRY_URL, then HELIOS_TELEMETRY_URL, then the public API', () => {
    expect(heartbeatUrl({ TELEMETRY_URL: 'a', HELIOS_TELEMETRY_URL: 'b' })).toBe('a');
    expect(heartbeatUrl({ HELIOS_TELEMETRY_URL: 'b' })).toBe('b');
    expect(heartbeatUrl({})).toBe(PUBLIC_HEARTBEAT_URL);
  });

  it('defaults to daily and never runs more than hourly', () => {
    expect(intervalMs({})).toBe(24 * 3_600_000);
    expect(intervalMs({ ALIVE_PING_INTERVAL_MS: '1000' })).toBe(3_600_000);
  });

  it('posts the two fields and reports the outcome', async () => {
    let body = '';
    const f = (async (_u: string, init: RequestInit) => {
      body = String(init.body);
      return { ok: true };
    }) as unknown as typeof fetch;
    const out = await sendAlivePing({ getInstanceId: async () => 'helios_abc', version: '1.2.3', fetch: f }, {});
    expect(out).toBe('sent');
    expect(JSON.parse(body)).toEqual({ instance_id: 'helios_abc', version: '1.2.3' });
  });

  it('never throws: refused and network failures are outcomes', async () => {
    const no = (async () => ({ ok: false })) as unknown as typeof fetch;
    const boom = (async () => { throw new Error('down'); }) as unknown as typeof fetch;
    const deps = { getInstanceId: async () => 'helios_abc', version: '1' };
    expect(await sendAlivePing({ ...deps, fetch: no }, {})).toBe('refused');
    expect(await sendAlivePing({ ...deps, fetch: boom }, {})).toBe('failed');
    expect(await sendAlivePing({ ...deps, fetch: ok }, { TELEMETRY_ENABLED: 'false' })).toBe('off');
  });
});

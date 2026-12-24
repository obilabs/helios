import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCoreReply, type CoreEndpoint } from '@obilabs/core';
import { listNames, loadCostCenters, loadDepartments, loadJobTitles, loadLocations } from './directoryLists';
import { fetchFeatureFlags, flagsFromFeatures } from '../contexts/FeatureFlagsContext';
import { emailView, fetchEmailView } from '../components/settings/EmailSettings';
import { auditLogsService } from '../services/audit-logs.service';

/**
 * The screens that read the directory lists, feature flags, email settings and
 * the audit log, against replies in @obilabs/core's shapes. Every list and item
 * reply below is first checked with core's parseCoreReply, so the fixtures are
 * the shapes the backend serves (backend core-shapes-directory.test.ts).
 */

type Reply = { status?: number; body?: unknown };
type Route = { endpoint?: CoreEndpoint; reply: Reply };

/** Stubs fetch by path (query ignored unless the key has one); records the URLs asked for. */
function stubRoutes(routes: Record<string, Route | Route[]>) {
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    urls.push(url);
    const exact = routes[url];
    const byPath = routes[url.split('?')[0]];
    const entry = exact ?? byPath;
    const route = Array.isArray(entry) ? entry.shift() : entry;
    if (!route) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 });
    if (route.endpoint) parseCoreReply(route.endpoint, route.reply.body);
    return new Response(route.reply.body === undefined ? null : JSON.stringify(route.reply.body), { status: route.reply.status ?? 200 });
  }));
  return urls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const T = '2026-12-01T10:00:00.000Z';
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BASE = '/api/v1/organization';

const department = (n: number, parent: number | null) => ({
  id: ID(n), parent_id: parent === null ? null : ID(parent), name: `Dept ${n}`, code: null, description: null,
  head_id: null, head_name: null, cost_center_id: null, cost_center_name: null, is_active: true, created_at: T, updated_at: T,
});

describe('directory lists', () => {
  it('reads every page of departments and joins Helios figures by id', async () => {
    const urls = stubRoutes({
      [`${BASE}/departments?limit=500`]: { endpoint: 'departments.list', reply: { body: { data: [department(1, null)], next_cursor: 'o:1' } } },
      [`${BASE}/departments?limit=500&cursor=o%3A1`]: { endpoint: 'departments.list', reply: { body: { data: [department(2, 1)], next_cursor: null } } },
      [`${BASE}/departments/details`]: { reply: { body: { data: [
        { id: ID(2), org_unit_id: 'ou1', org_unit_path: '/Sales', auto_sync_to_ou: true, person_count: 4 },
      ] } } },
    });
    const rows = await loadDepartments();
    expect(urls).toContain(`${BASE}/departments?limit=500&cursor=o%3A1`);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: ID(1), parentId: null, userCount: 0, orgUnitPath: null, autoSyncToOu: false });
    expect(rows[1]).toMatchObject({
      id: ID(2), name: 'Dept 2', parentId: ID(1), parentName: 'Dept 1',
      orgUnitPath: '/Sales', autoSyncToOu: true, userCount: 4, isActive: true,
    });
  });

  it('keeps the Helios location kind and address from /details', async () => {
    stubRoutes({
      [`${BASE}/locations`]: { endpoint: 'locations.list', reply: { body: { data: [{
        id: ID(5), parent_id: null, parent_name: null, name: 'HQ', type: 'site', code: 'HQ', address_line1: '1 Main St',
        address_line2: null, postal_code: 'K1A', timezone: 'America/Toronto', is_active: true, created_at: T, updated_at: T,
      }], next_cursor: null } } },
      [`${BASE}/locations/details`]: { reply: { body: { data: [{
        id: ID(5), kind: 'headquarters', description: 'Main office', city: 'Ottawa', state_province: 'ON', country: 'CA',
        latitude: null, longitude: null, person_count: 7,
      }] } } },
    });
    const [hq] = await loadLocations();
    expect(hq).toMatchObject({ type: 'headquarters', code: 'HQ', addressLine1: '1 Main St', city: 'Ottawa', stateProvince: 'ON', postalCode: 'K1A', userCount: 7 });
  });

  it('reads cost centers and job titles with their people counts', async () => {
    stubRoutes({
      [`${BASE}/cost-centers`]: { endpoint: 'cost_centers.list', reply: { body: { data: [
        { id: ID(7), code: 'CC-1', name: 'Ops', description: null, is_active: false, created_at: T, updated_at: T },
      ], next_cursor: null } } },
      [`${BASE}/cost-centers/details`]: { reply: { body: { data: [{ id: ID(7), person_count: 2 }] } } },
      [`${BASE}/job-titles`]: { endpoint: 'job_titles.list', reply: { body: { data: [
        { id: ID(8), name: 'Engineer', description: null, is_active: true, created_at: T, updated_at: T },
      ], next_cursor: null } } },
      [`${BASE}/job-titles/details`]: { reply: { body: { data: [{ id: ID(8), person_count: 3 }] } } },
    });
    expect(await loadCostCenters()).toEqual([{ id: ID(7), code: 'CC-1', name: 'Ops', description: null, isActive: false, userCount: 2, createdAt: T }]);
    expect(await loadJobTitles()).toEqual([{ id: ID(8), name: 'Engineer', description: null, isActive: true, userCount: 3 }]);
  });

  it('gives id and name for a picker', async () => {
    stubRoutes({
      [`${BASE}/departments`]: { endpoint: 'departments.list', reply: { body: { data: [department(1, null)], next_cursor: null } } },
    });
    expect(await listNames('departments')).toEqual([{ id: ID(1), name: 'Dept 1' }]);
  });

  it('surfaces an error reply as an error, not an empty list', async () => {
    stubRoutes({
      [`${BASE}/job-titles`]: { reply: { status: 403, body: { error: { code: 'forbidden', message: 'Not allowed.' } } } },
      [`${BASE}/job-titles/details`]: { reply: { body: { data: [] } } },
    });
    await expect(loadJobTitles()).rejects.toMatchObject({ status: 403, message: 'Not allowed.' });
  });
});

const feature = (key: string, on: boolean) => ({ feature_key: key, name: key, description: null, maturity: 'stable', is_enabled: on });

describe('feature flags', () => {
  it('builds the map from core feature items across pages', async () => {
    stubRoutes({
      [`${BASE}/feature-flags?limit=500`]: { endpoint: 'features.list', reply: { body: { data: [feature('a.one', true)], next_cursor: 'o:1' } } },
      [`${BASE}/feature-flags?limit=500&cursor=o%3A1`]: { endpoint: 'features.list', reply: { body: { data: [feature('a.two', false)], next_cursor: null } } },
    });
    await expect(fetchFeatureFlags()).resolves.toEqual({ 'a.one': true, 'a.two': false });
  });

  it('gives no flags when signed out', async () => {
    stubRoutes({ [`${BASE}/feature-flags`]: { reply: { status: 401, body: { error: { code: 'unauthorized', message: 'Sign in.' } } } } });
    await expect(fetchFeatureFlags()).resolves.toEqual({});
  });

  it('treats only true as on', () => {
    expect(flagsFromFeatures([feature('x', true), feature('y', false)])).toEqual({ x: true, y: false });
  });
});

const emailSettings = {
  provider: 'smtp', has_config: true, from_address: 'it@example.com', from_name: 'IT', reply_to: null,
  last_test_at: T, last_test_outcome: 'failure', last_test_error: 'Refused', last_send_at: null, last_send_outcome: null,
  last_send_error: null, queue_paused_at: null, queue_paused_by: null, queue_rate_per_minute: 30, updated_at: T, updated_by: null,
};
const emailForm = { provider: 'smtp', configured: true, config_unreadable: false, config: { host: 'smtp.example.com' }, secret_fields: { password: 'set' } };

describe('email settings', () => {
  it('joins core settings with the form fields', async () => {
    stubRoutes({
      '/api/v1/settings/email': { endpoint: 'settings.email.get', reply: { body: { data: emailSettings } } },
      '/api/v1/settings/email/config': { reply: { body: { data: emailForm } } },
    });
    await expect(fetchEmailView()).resolves.toMatchObject({
      provider: 'smtp', configured: true, fromAddress: 'it@example.com', fromName: 'IT',
      config: { host: 'smtp.example.com' }, secretFields: { password: 'set' },
      lastTestStatus: 'failed', lastTestErrorMessage: 'Refused', lastSendStatus: null,
    });
  });

  it('shows an empty form before the first save (404)', async () => {
    stubRoutes({
      '/api/v1/settings/email': { reply: { status: 404, body: { error: { code: 'not_found', message: 'Email is not set up.' } } } },
      '/api/v1/settings/email/config': { reply: { body: { data: { ...emailForm, provider: 'gmail-relay', configured: false, config: {}, secret_fields: {} } } } },
    });
    await expect(fetchEmailView()).resolves.toMatchObject({ provider: 'gmail-relay', configured: false, fromAddress: '', lastTestStatus: null });
  });

  it('maps success to success', () => {
    expect(emailView({ ...emailSettings, last_send_outcome: 'success' } as never, emailForm as never).lastSendStatus).toBe('success');
  });
});

describe('audit log paging', () => {
  it('asks for limit and cursor, and returns next_cursor', async () => {
    const urls = stubRoutes({
      [`${BASE}/audit-logs`]: { reply: { body: { data: [], next_cursor: 'o:50' } } },
    });
    await expect(auditLogsService.getAuditLogs({ limit: 50, cursor: 'o:50', action: 'login', actor_id: 'a1' })).resolves.toEqual({ data: [], next_cursor: 'o:50' });
    expect(urls[0]).toContain('limit=50');
    expect(urls[0]).toContain('cursor=o%3A50');
    expect(urls[0]).toContain('actor_id=a1');
    expect(urls[0]).not.toContain('offset');
  });

  it('marks a review with a 204 reply', async () => {
    stubRoutes({ [`${BASE}/audit-logs/a1/review`]: { reply: { status: 204 } } });
    await expect(auditLogsService.review('a1', { reviewed: true } as never)).resolves.toBeUndefined();
  });
});

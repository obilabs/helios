import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, apiAll, apiPage, ApiError, errorMessage, messageOf } from './api';

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

/** Stub fetch with the given replies, in order; returns the recorded calls. */
function stubFetch(...replies: Reply[]) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const queue = [...replies];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = queue.shift() ?? { status: 500, body: null };
    const status = r.status ?? 200;
    return new Response(r.body === undefined ? null : typeof r.body === 'string' ? r.body : JSON.stringify(r.body), {
      status,
      headers: r.headers,
    });
  }));
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api()', () => {
  it('returns data of a { data } reply and sends the session cookie', async () => {
    const calls = stubFetch({ body: { data: { id: 'p1' } } });
    await expect(api('/api/v1/organization/current')).resolves.toEqual({ id: 'p1' });
    expect(calls[0].url).toBe('/api/v1/organization/current');
    expect(calls[0].init.credentials).toBe('include');
  });

  it('returns a list reply\'s data', async () => {
    stubFetch({ body: { data: [1, 2], next_cursor: null } });
    await expect(api('/api/v1/organization/departments')).resolves.toEqual([1, 2]);
  });

  it('sends json as a JSON body', async () => {
    const calls = stubFetch({ status: 201, body: { data: { id: 'd1' } } });
    await api('/api/v1/organization/departments', { method: 'POST', json: { name: 'Ops' } });
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.body).toBe('{"name":"Ops"}');
    expect(new Headers(calls[0].init.headers).get('Content-Type')).toBe('application/json');
  });

  it('gives undefined for 204', async () => {
    stubFetch({ status: 204 });
    await expect(api('/api/v1/organization/departments/d1', { method: 'DELETE' })).resolves.toBeUndefined();
  });

  it('throws ApiError with the core error code, message and details', async () => {
    stubFetch({ status: 409, body: { error: { code: 'conflict', message: 'Name taken.', details: { field: 'name' } } } });
    const err = await api('/api/v1/organization/departments').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, code: 'conflict', message: 'Name taken.', details: { field: 'name' } });
  });

  it('throws on a refusal whose error is a plain string, with its message', async () => {
    stubFetch({ status: 403, body: { success: false, error: 'Admin access required' } });
    await expect(api('/api/v1/organization/settings')).rejects.toMatchObject({
      status: 403, code: 'http_403', message: 'Admin access required',
    });
  });

  it('never reads an older { success: false } body sent with 200 as a success', async () => {
    stubFetch({ status: 200, body: { success: false, error: 'Not configured' } });
    await expect(api('/api/v1/modules')).rejects.toMatchObject({ code: 'bad_reply' });
  });

  it('throws bad_reply on a success with no data', async () => {
    stubFetch({ body: { success: true, message: 'Done' } });
    await expect(api('/api/v1/modules')).rejects.toMatchObject({ code: 'bad_reply' });
  });

  it('throws on a reply that is not JSON', async () => {
    stubFetch({ status: 502, body: '<html>Bad gateway</html>' });
    await expect(api('/api/v1/modules')).rejects.toMatchObject({ status: 502, code: 'http_502' });
  });

  it('refuses a path outside /api/v1 without sending it', async () => {
    const calls = stubFetch({ body: { data: 1 } });
    const unversioned = ['', 'api', 'organization', 'current'].join('/');
    await expect(api(unversioned)).rejects.toThrow(/under \/api\/v1/);
    await expect(api('/api/auth/get-session')).rejects.toThrow(/under \/api\/v1/);
    expect(calls).toHaveLength(0);
  });

  it('asks the app to open Change Password when the API requires it', async () => {
    const seen: string[] = [];
    vi.stubGlobal('window', { dispatchEvent: (e: Event) => { seen.push(e.type); return true; } });
    stubFetch({ status: 403, body: { error: { code: 'forbidden', message: 'Change your password.' } }, headers: { 'X-Helios-Password-Change-Required': '1' } });
    await expect(api('/api/v1/organization/current')).rejects.toBeInstanceOf(ApiError);
    expect(seen).toEqual(['helios:password-change-required']);
  });
});

describe('apiPage() and apiAll()', () => {
  it('apiPage returns data and next_cursor', async () => {
    stubFetch({ body: { data: ['a'], next_cursor: 'c2' } });
    await expect(apiPage('/api/v1/audit-logs')).resolves.toEqual({ data: ['a'], next_cursor: 'c2' });
  });

  it('apiPage treats a missing next_cursor as the last page', async () => {
    stubFetch({ body: { data: ['a'] } });
    await expect(apiPage('/api/v1/organization/departments')).resolves.toEqual({ data: ['a'], next_cursor: null });
  });

  it('apiPage refuses a reply whose data is not a list', async () => {
    stubFetch({ body: { data: { id: 1 } } });
    await expect(apiPage('/api/v1/organization/current')).rejects.toMatchObject({ code: 'bad_reply' });
  });

  it('apiAll follows next_cursor to the end, keeping the query', async () => {
    const calls = stubFetch(
      { body: { data: [1, 2], next_cursor: 'b2' } },
      { body: { data: [3], next_cursor: 'c3' } },
      { body: { data: [4], next_cursor: null } },
    );
    await expect(apiAll('/api/v1/audit-logs?limit=2')).resolves.toEqual([1, 2, 3, 4]);
    expect(calls.map((c) => c.url)).toEqual([
      '/api/v1/audit-logs?limit=2',
      '/api/v1/audit-logs?limit=2&cursor=b2',
      '/api/v1/audit-logs?limit=2&cursor=c3',
    ]);
  });

  it('apiAll stops a list that never ends', async () => {
    stubFetch(...Array.from({ length: 3 }, () => ({ body: { data: [1], next_cursor: 'again' } })));
    await expect(apiAll('/api/v1/audit-logs', undefined, 3)).rejects.toMatchObject({ code: 'too_many_pages' });
  });

  it('apiAll stops at the first failed page', async () => {
    stubFetch({ body: { data: [1], next_cursor: 'b' } }, { status: 500, body: { error: { code: 'internal_error', message: 'Something went wrong.' } } });
    await expect(apiAll('/api/v1/audit-logs')).rejects.toMatchObject({ status: 500, code: 'internal_error' });
  });
});

describe('errorMessage() and messageOf()', () => {
  it('reads every error shape', () => {
    expect(errorMessage({ error: { code: 'x', message: 'Core.' } }, 'f')).toBe('Core.');
    expect(errorMessage({ success: false, error: 'Legacy.' }, 'f')).toBe('Legacy.');
    expect(errorMessage({ success: false, message: 'Top.' }, 'f')).toBe('Top.');
    expect(errorMessage(null, 'f')).toBe('f');
  });

  it('messageOf falls back for a non-error', () => {
    expect(messageOf(new ApiError(400, 'invalid_request', 'Bad.'))).toBe('Bad.');
    expect(messageOf('nope', 'Fallback.')).toBe('Fallback.');
  });
});

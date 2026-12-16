import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../config/api';
import {
  approveRequest,
  cancelRequest,
  createRequest,
  deleteTemplate,
  getTemplate,
  listAllRequests,
  listRequests,
  listTemplates,
  rejectRequest,
  requestCounts,
  saveTemplate,
} from './lifecycleApi';

/**
 * Lifecycle templates and requests against replies in core's shapes, as the
 * backend serves them (backend lifecycle-templates-requests-on-core.test.ts).
 */

type Reply = { status?: number; body?: unknown };

function stub(routes: Record<string, Reply | Reply[]>) {
  const calls: Array<{ call: string; body: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ call: `${method} ${url}`, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const entry = routes[`${method} ${url}`];
    const reply = Array.isArray(entry) ? entry.shift() : entry;
    if (!reply) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 });
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

const T = '/api/v1/lifecycle/onboarding-templates';
const R = '/api/v1/lifecycle/requests';

describe('lifecycle templates', () => {
  it('lists every template, following the cursor', async () => {
    const calls = stub({
      [`GET ${T}?limit=500&isActive=true`]: { body: { data: [{ id: 't1' }], next_cursor: 'c2' } },
      [`GET ${T}?limit=500&isActive=true&cursor=c2`]: { body: { data: [{ id: 't2' }], next_cursor: null } },
    });
    expect(await listTemplates('onboarding', { isActive: true })).toEqual([{ id: 't1' }, { id: 't2' }]);
    expect(calls).toHaveLength(2);
  });

  it('reads, creates, changes and deletes one', async () => {
    const calls = stub({
      [`GET ${T}/t1`]: { body: { data: { id: 't1', name: 'A' } } },
      [`POST /api/v1/lifecycle/offboarding-templates`]: { status: 201, body: { data: { id: 't9' } } },
      [`PUT ${T}/t1`]: { body: { data: { id: 't1', isActive: false } } },
      [`DELETE ${T}/t1`]: { status: 204 },
    });
    expect(await getTemplate('onboarding', 't1')).toEqual({ id: 't1', name: 'A' });
    expect(await saveTemplate('offboarding', { name: 'B' })).toEqual({ id: 't9' });
    expect(await saveTemplate('onboarding', { isActive: false }, 't1')).toEqual({ id: 't1', isActive: false });
    await expect(deleteTemplate('onboarding', 't1')).resolves.toBeUndefined();
    expect(calls.map((c) => c.call)).toEqual([
      `GET ${T}/t1`, 'POST /api/v1/lifecycle/offboarding-templates', `PUT ${T}/t1`, `DELETE ${T}/t1`,
    ]);
  });

  it('a bad timeline throws its code and message', async () => {
    stub({ [`PUT ${T}/t1`]: { status: 400, body: { error: { code: 'invalid_timeline', message: 'Timeline entry 1 is not a trigger point.' } } } });
    const err = await saveTemplate('onboarding', {}, 't1').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect([err.status, err.code, err.message]).toEqual([400, 'invalid_timeline', 'Timeline entry 1 is not a trigger point.']);
  });
});

describe('lifecycle requests', () => {
  it('reads one page with its cursor, and every page', async () => {
    stub({
      [`GET ${R}?status=pending&limit=10`]: { body: { data: [{ id: 'r1' }], next_cursor: 'n' } },
      [`GET ${R}?limit=500&status=approved%2Cin_progress`]: { body: { data: [{ id: 'r2' }], next_cursor: 'p2' } },
      [`GET ${R}?limit=500&status=approved%2Cin_progress&cursor=p2`]: { body: { data: [{ id: 'r3' }], next_cursor: null } },
    });
    expect(await listRequests({ status: 'pending', limit: 10 })).toEqual({ data: [{ id: 'r1' }], next_cursor: 'n' });
    expect(await listAllRequests({ status: 'approved,in_progress', search: '' })).toEqual([{ id: 'r2' }, { id: 'r3' }]);
  });

  it('counts, creates, approves, rejects and cancels', async () => {
    const calls = stub({
      [`GET ${R}/counts`]: { body: { data: { pending: 2 } } },
      [`POST ${R}`]: { status: 201, body: { data: { id: 'r1' } } },
      [`POST ${R}/r1/approve`]: { body: { data: { id: 'r1', status: 'approved' } } },
      [`POST ${R}/r2/reject`]: { body: { data: { id: 'r2', status: 'rejected' } } },
      [`DELETE ${R}/r3`]: { body: { data: { id: 'r3', status: 'cancelled' } } },
    });
    expect(await requestCounts()).toEqual({ pending: 2 });
    expect(await createRequest({ email: 'a@b.c' })).toEqual({ id: 'r1' });
    expect(await approveRequest('r1')).toEqual({ id: 'r1', status: 'approved' });
    expect(await rejectRequest('r2', 'No')).toEqual({ id: 'r2', status: 'rejected' });
    expect(await cancelRequest('r3')).toEqual({ id: 'r3', status: 'cancelled' });
    expect(calls.find((c) => c.call === `POST ${R}/r2/reject`)?.body).toEqual({ reason: 'No' });
  });

  it('a request in the wrong state throws, so the screen shows why (it was silent)', async () => {
    stub({ [`POST ${R}/r1/approve`]: { status: 400, body: { error: { code: 'invalid_state', message: 'Cannot approve request with status: approved', details: { status: 'approved' } } } } });
    const err = await approveRequest('r1').catch((e) => e);
    expect([err.code, err.message, err.details]).toEqual(['invalid_state', 'Cannot approve request with status: approved', { status: 'approved' }]);
  });
});

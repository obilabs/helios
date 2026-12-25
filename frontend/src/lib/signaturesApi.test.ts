import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../config/api';
import {
  campaignActionMessage,
  campaignGeoDistribution,
  campaignOpensByDay,
  deleteSignatureTemplate,
  deployPendingSignatures,
  effectiveSignature,
  listAssignmentTargets,
  listCampaigns,
  listMergeFields,
  listSignatureTemplates,
  listTemplateAssignments,
  personSignature,
  previewAssignment,
  resyncPersonSignature,
  retryFailedSignatures,
  runCampaignAction,
  saveCampaign,
  saveSignatureTemplate,
} from './signaturesApi';

/**
 * The signature services against replies in core's shapes, as the backend
 * serves them (backend signatures-on-core.test.ts).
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

const S = '/api/v1/signatures';
const A = `${S}/v2/assignments`;
const C = `${S}/campaigns`;

describe('templates', () => {
  it('reads every page of templates, 500 at a time', async () => {
    const calls = stub({
      [`GET ${S}/templates?limit=500`]: { body: { data: [{ id: 't1' }], next_cursor: 'next' } },
      [`GET ${S}/templates?limit=500&cursor=next`]: { body: { data: [{ id: 't2' }], next_cursor: null } },
    });
    await expect(listSignatureTemplates()).resolves.toEqual([{ id: 't1' }, { id: 't2' }]);
    expect(calls).toHaveLength(2);
  });

  it('asks for active templates only when told', async () => {
    const calls = stub({ [`GET ${S}/templates?limit=500&status=active`]: { body: { data: [], next_cursor: null } } });
    await listSignatureTemplates({ status: 'active' });
    expect(calls[0].call).toBe(`GET ${S}/templates?limit=500&status=active`);
  });

  it('creates without an id and updates with one', async () => {
    const calls = stub({
      [`POST ${S}/templates`]: { status: 201, body: { data: { id: 't1', name: 'New' } } },
      [`PUT ${S}/templates/t1`]: { body: { data: { id: 't1', is_default: true } } },
    });
    await expect(saveSignatureTemplate({ name: 'New' })).resolves.toEqual({ id: 't1', name: 'New' });
    await expect(saveSignatureTemplate({ is_default: true }, 't1')).resolves.toEqual({ id: 't1', is_default: true });
    expect(calls.map((c) => c.body)).toEqual([{ name: 'New' }, { is_default: true }]);
  });

  it('a template in use is refused with its reason and count', async () => {
    stub({ [`DELETE ${S}/templates/t1`]: { status: 400, body: { error: { code: 'template_in_use', message: 'This template is the signature of 2 people right now.', details: { usage_count: 2 } } } } });
    const err = await deleteSignatureTemplate('t1').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect([err.code, err.message, err.details]).toEqual(['template_in_use', 'This template is the signature of 2 people right now.', { usage_count: 2 }]);
  });

  it('reads every merge field', async () => {
    stub({ [`GET ${S}/merge-fields/list?limit=500`]: { body: { data: [{ key: 'first_name' }], next_cursor: null } } });
    await expect(listMergeFields()).resolves.toEqual([{ key: 'first_name' }]);
  });

  it("a person's deployed signature: a 404 is a refusal the screen can tell apart", async () => {
    stub({ [`GET ${S}/users/p1`]: { status: 404, body: { error: { code: 'not_found', message: 'User signature not found' } } } });
    const err = await personSignature('p1').catch((e) => e);
    expect([err instanceof ApiError, err.status]).toEqual([true, 404]);
  });
});

describe('assignments', () => {
  it("reads every assignment of a template and every target of a kind", async () => {
    stub({
      [`GET ${A}?limit=500&template_id=t1&include_details=true`]: { body: { data: [{ id: 'a1' }], next_cursor: null } },
      [`GET ${A}/targets/group?limit=500`]: { body: { data: [{ id: 'g1', name: 'Team' }], next_cursor: 'n' } },
      [`GET ${A}/targets/group?limit=500&cursor=n`]: { body: { data: [{ id: 'g2', name: 'Other' }], next_cursor: null } },
    });
    await expect(listTemplateAssignments('t1')).resolves.toEqual([{ id: 'a1' }]);
    await expect(listAssignmentTargets('group')).resolves.toEqual([{ id: 'g1', name: 'Team' }, { id: 'g2', name: 'Other' }]);
  });

  it('the preview is one object; no effective signature is null', async () => {
    stub({
      [`POST ${A}/preview`]: { body: { data: { people: [{ person_id: 'p1' }], count: 1 } } },
      [`GET ${A}/user/p1/effective`]: { body: { data: null } },
    });
    await expect(previewAssignment({ assignment_type: 'user', target_id: 'p1' })).resolves.toEqual({ people: [{ person_id: 'p1' }], count: 1 });
    await expect(effectiveSignature('p1')).resolves.toBeNull();
  });
});

describe('deployment', () => {
  it('answers the counts', async () => {
    stub({
      [`POST ${S}/sync/deploy`]: { body: { data: { person_count: 3, success_count: 2, failure_count: 1, skipped_count: 0 } } },
      [`POST ${S}/sync/retry`]: { body: { data: { retried: 0, success_count: 0, failure_count: 0 } } },
    });
    await expect(deployPendingSignatures()).resolves.toEqual({ person_count: 3, success_count: 2, failure_count: 1, skipped_count: 0 });
    await expect(retryFailedSignatures()).resolves.toEqual({ retried: 0, success_count: 0, failure_count: 0 });
  });

  it("one person's failed sync throws the reason", async () => {
    stub({ [`POST ${S}/sync/users/p1`]: { status: 400, body: { error: { code: 'sync_failed', message: 'Mail is off for this person', details: { person_id: 'p1' } } } } });
    const err = await resyncPersonSignature('p1').catch((e) => e);
    expect([err.code, err.message]).toEqual(['sync_failed', 'Mail is off for this person']);
  });
});

describe('campaigns', () => {
  it('reads every campaign with details, and the chart series to the end', async () => {
    stub({
      [`GET ${C}?limit=500&include_details=true`]: { body: { data: [{ id: 'c1' }], next_cursor: null } },
      [`GET ${C}/c1/opens-by-day?limit=500&start_date=2026-12-01&end_date=2026-12-31`]: { body: { data: [{ day: '2026-12-02' }], next_cursor: null } },
      [`GET ${C}/c1/geo-distribution?limit=500`]: { body: { data: [{ country_code: 'CA' }], next_cursor: null } },
    });
    await expect(listCampaigns()).resolves.toEqual([{ id: 'c1' }]);
    await expect(campaignOpensByDay('c1', { start_date: '2026-12-01', end_date: '2026-12-31' })).resolves.toEqual([{ day: '2026-12-02' }]);
    await expect(campaignGeoDistribution('c1')).resolves.toEqual([{ country_code: 'CA' }]);
  });

  it('saving answers the campaign, whose id the assignments are added to', async () => {
    stub({ [`POST ${C}`]: { status: 201, body: { data: { id: 'c9', name: 'Launch' } } } });
    await expect(saveCampaign({ name: 'Launch' })).resolves.toEqual({ id: 'c9', name: 'Launch' });
  });

  it('launch reads the campaign and the people queued; the message follows the status', async () => {
    stub({
      [`POST ${C}/c1/launch`]: [
        { body: { data: { campaign: { id: 'c1', status: 'active' }, queued_person_count: 3 } } },
        { body: { data: { campaign: { id: 'c1', status: 'scheduled' }, queued_person_count: 0 } } },
      ],
      [`POST ${C}/c1/pause`]: { body: { data: { id: 'c1', status: 'paused' } } },
    });
    const live = await runCampaignAction('c1', 'launch');
    expect(live).toEqual({ status: 'active', queuedUsers: 3 });
    expect(campaignActionMessage('launch', live)).toBe('Campaign launched. 3 user signature(s) queued for the next sync.');
    const later = await runCampaignAction('c1', 'launch');
    expect(campaignActionMessage('launch', later)).toBe('Campaign scheduled. It starts on its start date.');
    const paused = await runCampaignAction('c1', 'pause');
    expect(campaignActionMessage('pause', paused)).toBe('Campaign paused successfully');
  });

  it('a refused action throws the fixed text the server sends', async () => {
    stub({ [`POST ${C}/c1/resume`]: { status: 500, body: { error: { code: 'internal_error', message: 'The campaign was not resumed. Only a paused campaign that has not ended can be resumed.' } } } });
    await expect(runCampaignAction('c1', 'resume')).rejects.toThrow('Only a paused campaign that has not ended can be resumed.');
  });
});

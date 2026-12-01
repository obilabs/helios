/**
 * Template timelines are saved and read back (onboarding and offboarding).
 *
 * Until 2026-12-01 neither template service touched the `timeline` column: the
 * editor's Timeline Actions were dropped on save, so approving a request made
 * no tasks. Found on a real tenant.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(sql: string, params?: unknown[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));

const { timelineForStorage, timelineFromRow, TemplateTimelineError } = await import('../lib/template-timeline.js');
const { userOnboardingService } = await import('../services/user-onboarding.service.js');
const { userOffboardingService } = await import('../services/user-offboarding.service.js');

const TIMELINE = [
  { trigger: 'on_approval', actions: [{ type: 'task', title: 'Order and set up laptop', assignee: 'it' }] },
  { trigger: 'days_after_start', offset: 1, actions: [{ type: 'task', title: 'First-day check-in', assignee: 'hr' }] },
];

describe('timelineForStorage', () => {
  it('stores a valid timeline as JSON', () => {
    expect(JSON.parse(timelineForStorage(TIMELINE))).toEqual(TIMELINE);
    expect(timelineForStorage([])).toBe('[]');
  });

  it.each([
    ['not a list', { trigger: 'on_approval' }, /must be a list/],
    ['unknown trigger', [{ trigger: 'whenever', actions: [] }], /entry 1 has an unknown trigger "whenever"/],
    ['no actions', [{ trigger: 'on_approval' }], /entry 1 has no list of actions/],
    ['not an object', ['x'], /entry 1 is not a trigger point/],
  ])('refuses %s, in words', (_name, value, message) => {
    expect(() => timelineForStorage(value)).toThrow(TemplateTimelineError);
    expect(() => timelineForStorage(value)).toThrow(message);
  });

  it('reads anything that is not a list as an empty timeline', () => {
    expect(timelineFromRow(null)).toEqual([]);
    expect(timelineFromRow(TIMELINE)).toEqual(TIMELINE);
  });
});

const SERVICES: Array<[string, unknown, string]> = [
  ['onboarding', userOnboardingService, 'onboarding_templates'],
  ['offboarding', userOffboardingService, 'offboarding_templates'],
];

describe.each(SERVICES)('%s templates', (_kind, service, table) => {
  const row = { id: 't1', organization_id: 'org-1', name: 'Staff', timeline: TIMELINE };

  beforeEach(() => {
    query.mockReset().mockImplementation(async (sql: string) => {
      if (/^\s*SELECT/i.test(sql)) return { rows: [{ ...row, timeline: [] }] };
      return { rows: [row], rowCount: 1 };
    });
  });

  it('update writes the timeline column', async () => {
    const saved = await (service as any).updateTemplate('t1', { timeline: TIMELINE });
    const update = query.mock.calls.find(([sql]) => new RegExp(`UPDATE ${table}`).test(String(sql)))!;
    expect(String(update[0])).toMatch(/timeline = \$1/);
    expect(JSON.parse(String((update[1] as unknown[])[0]))).toEqual(TIMELINE);
    expect(saved.timeline).toEqual(TIMELINE);
  });

  it('update refuses a bad timeline before writing', async () => {
    await expect((service as any).updateTemplate('t1', { timeline: [{ trigger: 'whenever', actions: [] }] })).rejects.toThrow(TemplateTimelineError);
    expect(query.mock.calls.some(([sql]) => new RegExp(`UPDATE ${table}`).test(String(sql)))).toBe(false);
  });

  it('create writes the timeline too', async () => {
    const saved = await (service as any).createTemplate('org-1', { name: 'Staff', timeline: TIMELINE }, 'u1');
    const write = query.mock.calls.find(([sql]) => new RegExp(`UPDATE ${table} SET timeline`).test(String(sql)))!;
    expect(JSON.parse(String((write[1] as unknown[])[0]))).toEqual(TIMELINE);
    expect(saved.timeline).toEqual(TIMELINE);
  });
});

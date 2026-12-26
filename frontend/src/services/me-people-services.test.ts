import { afterEach, describe, expect, it, vi } from 'vitest';
import { peopleService } from './people.service';
import { profileService } from './profile.service';

/**
 * The People directory and My Profile services read core's replies
 * (`{ data }`, `{ data, next_cursor }`, `{ error: { code, message } }`) and
 * keep their old contract for the pages: null, false or empty on a refusal.
 */

const calls: string[] = [];

function stub(routes: Record<string, { status?: number; body: unknown } | Array<{ status?: number; body: unknown }>>) {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    calls.push(key);
    const entry = routes[key];
    const reply = Array.isArray(entry) ? entry.shift() : entry;
    if (!reply) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'No route.' } }), { status: 404 });
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }));
}

afterEach(() => vi.unstubAllGlobals());

const CARD = { id: 'p1', email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', full_name: 'Pat Lee' };
const REFUSED = { status: 500, body: { error: { code: 'internal_error', message: 'The directory could not be read.' } } };

describe('peopleService', () => {
  it('lists a page with its cursor and asks for the next one by cursor', async () => {
    stub({
      'GET /api/v1/people?limit=20&sort_by=name': { body: { data: [CARD], next_cursor: 'abc' } },
      'GET /api/v1/people?limit=20&cursor=abc&sort_by=name': { body: { data: [], next_cursor: null } },
    });
    expect(await peopleService.listPeople({ limit: 20, sort_by: 'name' })).toEqual({ people: [CARD], nextCursor: 'abc' });
    expect(await peopleService.listPeople({ limit: 20, cursor: 'abc', sort_by: 'name' })).toEqual({ people: [], nextCursor: null });
  });

  it('asks for a sort and each filter by its API name', async () => {
    const path = 'GET /api/v1/people?sort_by=start_date&sort_order=desc&new_joiners_only=true&has_media=true';
    stub({ [path]: { body: { data: [], next_cursor: null } } });
    expect(await peopleService.listPeople({ sort_by: 'start_date', sort_order: 'desc', new_joiners_only: true, has_media: true })).toEqual({ people: [], nextCursor: null });
  });

  it('a refusal is null or empty, never a list', async () => {
    stub({
      'GET /api/v1/people?': REFUSED,
      'GET /api/v1/people/search?q=pa&limit=5': REFUSED,
      'GET /api/v1/people/new?limit=6': REFUSED,
      'GET /api/v1/people/filters': REFUSED,
      'GET /api/v1/people/p1': { status: 404, body: { error: { code: 'not_found', message: 'Person not found' } } },
    });
    expect(await peopleService.listPeople()).toBeNull();
    expect(await peopleService.searchPeople('pa', { limit: 5 })).toEqual([]);
    expect(await peopleService.getNewJoiners(6)).toEqual([]);
    expect(await peopleService.getFilterOptions()).toBeNull();
    expect(await peopleService.getPersonProfile('p1')).toBeNull();
  });

  it('reads search, new joiners, filters, a profile and media from `data`', async () => {
    stub({
      'GET /api/v1/people/search?q=pa&limit=5': { body: { data: [CARD], next_cursor: null } },
      'GET /api/v1/people/new?limit=6': { body: { data: [CARD], next_cursor: null } },
      'GET /api/v1/people/by-skill/sql%20server?limit=10': { body: { data: [CARD], next_cursor: null } },
      'GET /api/v1/people/filters': { body: { data: { departments: ['Eng'], locations: [] } } },
      'GET /api/v1/people/p1': { body: { data: CARD } },
      'GET /api/v1/people/p1/media/voice_intro': { body: { data: { presigned_url: 'https://files.example.com/v' } } },
    });
    expect(await peopleService.searchPeople('pa', { limit: 5 })).toEqual([CARD]);
    expect(await peopleService.getNewJoiners(6)).toEqual([CARD]);
    expect(await peopleService.findByExpertise('sql server')).toEqual([CARD]);
    expect(await peopleService.getFilterOptions()).toEqual({ departments: ['Eng'], locations: [] });
    expect(await peopleService.getPersonProfile('p1')).toEqual(CARD);
    expect(await peopleService.getPersonMedia('p1', 'voice_intro')).toEqual({ presigned_url: 'https://files.example.com/v' });
  });
});

describe('profileService', () => {
  it('reads the profile and writes from `{ data }`', async () => {
    stub({
      'GET /api/v1/me/profile': { body: { data: { profile: { id: 'u1' }, fun_facts: [] } } },
      'PUT /api/v1/me/profile': { body: { data: { updated: true } } },
      'POST /api/v1/me/fun-facts': { status: 201, body: { data: { id: 'f1', emoji: null, content: 'Bees', display_order: 0 } } },
      'DELETE /api/v1/me/interests/i1': { body: { data: { deleted: true, id: 'i1' } } },
      'GET /api/v1/me/team': { body: { data: { manager: null, peers: [], direct_reports: [] } } },
    });
    expect(await profileService.getProfile()).toEqual({ profile: { id: 'u1' }, fun_facts: [] });
    expect(await profileService.updateProfile({ first_name: 'U' })).toBe(true);
    expect(await profileService.addFunFact(null, 'Bees')).toEqual({ id: 'f1', emoji: null, content: 'Bees', display_order: 0 });
    expect(await profileService.deleteInterest('i1')).toBe(true);
    expect(await profileService.getTeam()).toEqual({ manager: null, peers: [], direct_reports: [] });
  });

  it('a refusal is false or null, not success', async () => {
    const refused = { status: 400, body: { error: { code: 'no_fields', message: 'No fields to update' } } };
    stub({
      'PUT /api/v1/me/profile': refused,
      'POST /api/v1/me/interests': { status: 409, body: { error: { code: 'already_exists', message: 'Interest already exists' } } },
      'DELETE /api/v1/me/media/voice_intro': { status: 500, body: { error: { code: 'internal_error', message: 'Failed to delete media' } } },
      'GET /api/v1/me/profile': { status: 404, body: { error: { code: 'not_found', message: 'User not found' } } },
    });
    expect(await profileService.updateProfile({})).toBe(false);
    expect(await profileService.addInterest('cycling')).toBeNull();
    expect(await profileService.deleteMedia('voice_intro')).toBe(false);
    expect(await profileService.getProfile()).toBeNull();
  });

  it('reads every page of my groups', async () => {
    stub({
      'GET /api/v1/me/groups': { body: { data: [{ id: 'g1' }], next_cursor: 'n1' } },
      'GET /api/v1/me/groups?cursor=n1': { body: { data: [{ id: 'g2' }], next_cursor: null } },
    });
    expect((await profileService.getMyGroups()).map((g) => g.id)).toEqual(['g1', 'g2']);
    expect(calls).toEqual(['GET /api/v1/me/groups', 'GET /api/v1/me/groups?cursor=n1']);
  });
});

/**
 * One of each reply of the people and my-account routes, written as the
 * services' own types: the type check (it covers `.test.tsx` files) holds the
 * field names, and each is passed on to the screens as it came.
 */
import { expect, it } from 'vitest';
import { fakeApi, ok, page } from '../test/renderPage';
import { peopleService, type PersonCard, type PersonProfile } from './people.service';
import { profileService, type MediaConstraints, type ProfileData, type UserGroup } from './profile.service';

const CARD = { id: 'p1', email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', full_name: 'Pat Lee' };
const card: PersonCard = {
  ...CARD, has_media: true, has_voice_intro: true, has_video_intro: false, interest_count: 1, expertise_count: 2, is_new_joiner: true,
};
const person: PersonProfile = { ...CARD, organizational_unit: '/Research', profile_completeness: 71 };
const at = '2026-12-01T00:00:00Z';
const profile: ProfileData = {
  profile: {
    id: 'p1', email: 'pat@example.com', first_name: 'Pat', last_name: 'Lee', job_title_name: null, department: null, bio: null, pronouns: null, professional_designation: null,
    current_status: null, photo_url: null, mobile_phone: null, work_phone: null, timezone: null, preferred_language: null, location: null, organizational_unit: '/Research',
    employment_type_name: null, start_date: at, profile_completeness: 71, profile_updated_at: at, created_at: at,
  },
  fun_facts: [{ id: 'f1', emoji: null, content: 'Bees', display_order: 0 }],
  interests: [],
  expertise_topics: [{ id: 'e1', topic: 'sql', skill_level: 'expert' }],
  media: { voice_intro: { id: 'm1', media_type: 'voice_intro', file_name: 'v.webm', duration_seconds: 9, transcription: null, presigned_url: 'https://files.example.com/v', created_at: at } },
  visibility: {},
};
const group: UserGroup = {
  id: 'g1', name: 'All', description: null, email: null, source: 'helios', group_type: 'manual', external_id: null, external_url: null, created_at: at, role: 'member',
  membership_source: 'assigned', joined_at: at, member_count: 2,
};
const limits: MediaConstraints = { voice_intro: { max_duration_seconds: 60, max_size_bytes: 1024, allowed_mime_types: ['audio/webm'] } };

it('replies are passed on as they came', async () => {
  fakeApi({
    'GET /api/v1/people/new': page([card]),
    'GET /api/v1/people/p1': ok(person),
    'GET /api/v1/me/profile': ok(profile),
    'GET /api/v1/me/groups': page([group]),
    'GET /api/v1/me/media/constraints': ok(limits),
  });
  expect(await peopleService.getNewJoiners(6)).toEqual([card]);
  expect(await peopleService.getPersonProfile('p1')).toEqual(person);
  expect(await profileService.getProfile()).toEqual(profile);
  expect(await profileService.getMyGroups()).toEqual([group]);
  expect(await profileService.getMediaConstraints()).toEqual(limits);
});

it('a level goes with a topic as `skill_level`', async () => {
  const calls = fakeApi({ 'POST /api/v1/me/expertise': ok(profile.expertise_topics[0], 201) }).calls;
  expect(await profileService.addExpertise('sql', 'expert')).toEqual(profile.expertise_topics[0]);
  expect(calls[0].body).toEqual({ topic: 'sql', skill_level: 'expert' });
});

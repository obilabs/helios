// People Directory API service

import { api, apiPage } from '../config/api';

/** The /people routes answer core's `{ data }` and `{ data, next_cursor }` (config/api.ts). */
const PEOPLE = '/api/v1/people';

// Types for People Directory
export interface PersonCard {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  fullName: string;
  job_title_name?: string;
  department?: string;
  location?: string;
  photo_url?: string;
  hasMedia: boolean;
  hasVoiceIntro: boolean;
  hasVideoIntro: boolean;
  interestCount: number;
  expertiseCount: number;
  isNewJoiner: boolean;
}

export interface PersonProfile {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  fullName: string;
  job_title_name?: string;
  department?: string;
  location?: string;
  photo_url?: string;
  pronouns?: string;
  bio?: string;
  currentStatus?: string;
  startDate?: string;
  mobile_phone?: string;
  work_phone?: string;
  timezone?: string;
  organizationalUnit?: string;
  employment_type_name?: string;
  reports_to_id?: string;
  manager?: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
    job_title_name?: string;
  };
  funFacts?: Array<{
    id: string;
    emoji?: string;
    content: string;
  }>;
  interests?: Array<{
    id: string;
    interest: string;
    category?: string;
  }>;
  expertiseTopics?: Array<{
    id: string;
    topic: string;
    skillLevel?: string;
  }>;
  media?: {
    hasVoiceIntro: boolean;
    hasVideoIntro: boolean;
    hasNamePronunciation: boolean;
  };
  profileCompleteness?: number;
  isNewJoiner?: boolean;
}

export interface FilterOptions {
  departments: string[];
  locations: string[];
}

export interface ListPeopleParams {
  search?: string;
  department?: string;
  location?: string;
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
  sortBy?: 'name' | 'department' | 'startDate';
  sortOrder?: 'asc' | 'desc';
  newJoinersOnly?: boolean;
  hasMedia?: boolean;
}

/** The first page of a list path, or [] when the request fails. */
async function firstPage(path: string, what: string): Promise<PersonCard[]> {
  try {
    return (await apiPage<PersonCard>(path)).data;
  } catch (error) {
    console.error(`Failed to ${what}:`, error);
    return [];
  }
}

class PeopleService {
  /**
   * One page of the directory; `nextCursor` is null on the last page.
   */
  async listPeople(params: ListPeopleParams = {}): Promise<{
    people: PersonCard[];
    nextCursor: string | null;
  } | null> {
    try {
      const queryParams = new URLSearchParams();
      if (params.search) queryParams.set('search', params.search);
      if (params.department) queryParams.set('department', params.department);
      if (params.location) queryParams.set('location', params.location);
      if (params.limit) queryParams.set('limit', params.limit.toString());
      if (params.cursor) queryParams.set('cursor', params.cursor);
      if (params.sortBy) queryParams.set('sortBy', params.sortBy);
      if (params.sortOrder) queryParams.set('sortOrder', params.sortOrder);
      if (params.newJoinersOnly) queryParams.set('newJoinersOnly', 'true');
      if (params.hasMedia) queryParams.set('hasMedia', 'true');

      const page = await apiPage<PersonCard>(`${PEOPLE}?${queryParams}`);
      return { people: page.data, nextCursor: page.next_cursor };
    } catch (error) {
      console.error('Error listing people:', error);
      return null;
    }
  }

  /**
   * Search people by name, skills, or interests
   */
  async searchPeople(
    query: string,
    options: { limit?: number; fields?: string[] } = {}
  ): Promise<PersonCard[]> {
    const queryParams = new URLSearchParams();
    queryParams.set('q', query);
    if (options.limit) queryParams.set('limit', options.limit.toString());
    if (options.fields) queryParams.set('fields', options.fields.join(','));
    return firstPage(`${PEOPLE}/search?${queryParams}`, 'search people');
  }

  /**
   * Get new joiners (recently started)
   */
  async getNewJoiners(limit = 10): Promise<PersonCard[]> {
    return firstPage(`${PEOPLE}/new?limit=${limit}`, 'get new joiners');
  }

  /**
   * Get filter options (departments, locations)
   */
  async getFilterOptions(): Promise<FilterOptions | null> {
    try {
      return await api<FilterOptions>(`${PEOPLE}/filters`);
    } catch (error) {
      console.error('Error getting filter options:', error);
      return null;
    }
  }

  /**
   * Get a single person's profile
   */
  async getPersonProfile(personId: string): Promise<PersonProfile | null> {
    try {
      return await api<PersonProfile>(`${PEOPLE}/${encodeURIComponent(personId)}`);
    } catch (error) {
      console.error('Error getting person profile:', error);
      return null;
    }
  }

  /**
   * Find people by expertise topic
   */
  async findByExpertise(topic: string, limit = 10): Promise<PersonCard[]> {
    return firstPage(`${PEOPLE}/by-skill/${encodeURIComponent(topic)}?limit=${limit}`, 'find by expertise');
  }

  /**
   * Get person's media URL
   */
  async getPersonMedia(
    personId: string,
    mediaType: 'voice_intro' | 'video_intro' | 'name_pronunciation'
  ): Promise<{ presignedUrl: string } | null> {
    try {
      return await api<{ presignedUrl: string }>(`${PEOPLE}/${encodeURIComponent(personId)}/media/${mediaType}`);
    } catch (error) {
      console.error('Error getting person media:', error);
      return null;
    }
  }
}

export const peopleService = new PeopleService();

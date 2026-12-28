// Profile API service for My Profile page

import { api, apiAll } from '../config/api';

/** The /me routes answer core's `{ data }`; a refusal throws (config/api.ts). */
const ME = '/api/v1/me';

// Profile types
export interface Profile {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  job_title_name: string | null;
  department: string | null;
  bio: string | null;
  pronouns: string | null;
  professional_designation: string | null;
  current_status: string | null;
  photo_url: string | null;
  mobile_phone: string | null;
  work_phone: string | null;
  timezone: string | null;
  preferred_language: string | null;
  location: string | null;
  organizational_unit: string | null;
  employment_type_name: string | null;
  start_date: string | null;
  profile_completeness: number;
  profile_updated_at: string | null;
  created_at: string;
}

export interface FunFact {
  id: string;
  emoji: string | null;
  content: string;
  display_order: number;
}

export interface Interest {
  id: string;
  interest: string;
  category: string | null;
}

export interface ExpertiseTopic {
  id: string;
  topic: string;
  skill_level: string | null;
}

export interface MediaInfo {
  id: string;
  media_type: string;
  file_name: string;
  duration_seconds: number | null;
  transcription: string | null;
  presigned_url: string;
  created_at: string;
}

export interface ProfileData {
  profile: Profile;
  fun_facts: FunFact[];
  interests: Interest[];
  expertise_topics: ExpertiseTopic[];
  media: Record<string, MediaInfo | null>;
  visibility: Record<string, string>;
}

export interface MediaConstraints {
  [key: string]: {
    max_duration_seconds: number;
    max_size_bytes: number;
    allowed_mime_types: string[];
  };
}

export interface TeamData {
  manager: Profile | null;
  peers: Profile[];
  direct_reports: Profile[];
}

export interface UserGroup {
  id: string;
  name: string;
  description: string | null;
  email: string | null;
  /** Where the group lives: 'helios', 'google_workspace' or 'microsoft_365'. */
  source: string;
  group_type: string;
  external_id: string | null;
  external_url: string | null;
  created_at: string;
  /** The person's role in a Google group: 'owner', 'manager' or 'member'. */
  role: string;
  /** How they are a member: 'assigned', 'dynamic' or 'synced'. */
  membership_source: string;
  joined_at: string;
  member_count: number;
}

// Profile API functions. Each keeps its old contract for the pages: null,
// false or an empty value when the request fails, never a thrown error.
export const profileService = {
  // Get current user's profile
  async getProfile(): Promise<ProfileData | null> {
    try {
      return await api<ProfileData>(`${ME}/profile`);
    } catch (error) {
      console.error('Failed to fetch profile:', error);
      return null;
    }
  },

  // Update profile
  async updateProfile(updates: Partial<Profile>): Promise<boolean> {
    try {
      await api(`${ME}/profile`, { method: 'PUT', json: updates });
      return true;
    } catch (error) {
      console.error('Failed to update profile:', error);
      return false;
    }
  },

  // Fun Facts
  async addFunFact(emoji: string | null, content: string): Promise<FunFact | null> {
    try {
      return await api<FunFact>(`${ME}/fun-facts`, { method: 'POST', json: { emoji, content } });
    } catch (error) {
      console.error('Failed to add fun fact:', error);
      return null;
    }
  },

  async updateFunFact(id: string, emoji: string | null, content: string): Promise<boolean> {
    try {
      await api(`${ME}/fun-facts/${encodeURIComponent(id)}`, { method: 'PUT', json: { emoji, content } });
      return true;
    } catch (error) {
      console.error('Failed to update fun fact:', error);
      return false;
    }
  },

  async deleteFunFact(id: string): Promise<boolean> {
    try {
      await api(`${ME}/fun-facts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return true;
    } catch (error) {
      console.error('Failed to delete fun fact:', error);
      return false;
    }
  },

  // Interests
  async addInterest(interest: string, category?: string): Promise<Interest | null> {
    try {
      return await api<Interest>(`${ME}/interests`, { method: 'POST', json: { interest, category } });
    } catch (error) {
      console.error('Failed to add interest:', error);
      return null;
    }
  },

  async deleteInterest(id: string): Promise<boolean> {
    try {
      await api(`${ME}/interests/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return true;
    } catch (error) {
      console.error('Failed to delete interest:', error);
      return false;
    }
  },

  // Expertise Topics
  async addExpertise(topic: string, skillLevel?: string): Promise<ExpertiseTopic | null> {
    try {
      return await api<ExpertiseTopic>(`${ME}/expertise`, { method: 'POST', json: { topic, skill_level: skillLevel } });
    } catch (error) {
      console.error('Failed to add expertise:', error);
      return null;
    }
  },

  async deleteExpertise(id: string): Promise<boolean> {
    try {
      await api(`${ME}/expertise/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return true;
    } catch (error) {
      console.error('Failed to delete expertise:', error);
      return false;
    }
  },

  // Privacy Settings
  async getPrivacySettings(): Promise<Record<string, string>> {
    try {
      return (await api<Record<string, string>>(`${ME}/privacy`)) ?? {};
    } catch (error) {
      console.error('Failed to fetch privacy settings:', error);
      return {};
    }
  },

  async updatePrivacySettings(settings: Record<string, string>): Promise<boolean> {
    try {
      await api(`${ME}/privacy`, { method: 'PUT', json: { settings } });
      return true;
    } catch (error) {
      console.error('Failed to update privacy settings:', error);
      return false;
    }
  },

  // Media
  async getMediaConstraints(): Promise<MediaConstraints | null> {
    try {
      return await api<MediaConstraints>(`${ME}/media/constraints`);
    } catch (error) {
      console.error('Failed to fetch media constraints:', error);
      return null;
    }
  },

  async uploadMedia(
    mediaType: 'voice_intro' | 'video_intro' | 'name_pronunciation',
    file: Blob,
    duration?: number
  ): Promise<{ media_id: string; presigned_url: string } | null> {
    try {
      const formData = new FormData();
      formData.append('file', file, `${mediaType}.webm`);
      if (duration !== undefined) {
        formData.append('duration', duration.toString());
      }

      // Note: Don't set Content-Type for FormData - browser sets it with boundary
      return await api<{ media_id: string; presigned_url: string }>(`${ME}/media/${mediaType}`, {
        method: 'POST',
        body: formData,
      });
    } catch (error) {
      console.error('Failed to upload media:', error);
      return null;
    }
  },

  async deleteMedia(mediaType: 'voice_intro' | 'video_intro' | 'name_pronunciation'): Promise<boolean> {
    try {
      await api(`${ME}/media/${mediaType}`, { method: 'DELETE' });
      return true;
    } catch (error) {
      console.error('Failed to delete media:', error);
      return false;
    }
  },

  // Team
  async getTeam(): Promise<TeamData | null> {
    try {
      return await api<TeamData>(`${ME}/team`);
    } catch (error) {
      console.error('Failed to fetch team:', error);
      return null;
    }
  },

  // Groups: every page of the person's groups.
  async getMyGroups(): Promise<UserGroup[]> {
    try {
      return await apiAll<UserGroup>(`${ME}/groups`);
    } catch (error) {
      console.error('Failed to fetch groups:', error);
      return [];
    }
  },
};

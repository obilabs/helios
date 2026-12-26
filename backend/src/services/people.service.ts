import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';

export interface PersonListOptions {
  organizationId: string;
  search?: string;
  department?: string;
  location?: string;
  limit?: number;
  offset?: number;
  sortBy?: 'name' | 'department' | 'start_date';
  sortOrder?: 'asc' | 'desc';
  newJoinersOnly?: boolean;
  hasMedia?: boolean;
}

export interface PersonProfile {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  job_title_name?: string;
  department?: string;
  location?: string;
  photo_url?: string;
  pronouns?: string;
  bio?: string;
  current_status?: string;
  start_date?: string;
  mobile_phone?: string;
  work_phone?: string;
  timezone?: string;
  organizational_unit?: string;
  employment_type_name?: string;
  /** The person this person reports to. */
  reports_to_id?: string;
  manager?: {
    id: string;
    first_name: string;
    last_name: string;
    email: string;
    job_title_name?: string;
  };
  fun_facts?: Array<{
    id: string;
    emoji?: string;
    content: string;
  }>;
  interests?: Array<{
    id: string;
    interest: string;
    category?: string;
  }>;
  expertise_topics?: Array<{
    id: string;
    topic: string;
    skill_level?: string;
  }>;
  media?: {
    has_voice_intro: boolean;
    has_video_intro: boolean;
    has_name_pronunciation: boolean;
  };
  profile_completeness?: number;
  is_new_joiner?: boolean;
}

export interface PersonCard {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  job_title_name?: string;
  department?: string;
  location?: string;
  photo_url?: string;
  has_media: boolean;
  has_voice_intro: boolean;
  has_video_intro: boolean;
  interest_count: number;
  expertise_count: number;
  is_new_joiner: boolean;
}

class PeopleService {
  /**
   * One page of the directory. The route asks for one row more than it shows
   * (LIMIT n+1) to know whether there is another page; `ou.id` breaks ties so
   * pages never repeat or skip a person.
   */
  async listPeople(options: PersonListOptions): Promise<{ people: PersonCard[] }> {
    const {
      organizationId,
      search,
      department,
      location,
      limit = 20,
      offset = 0,
      sortBy = 'name',
      sortOrder = 'asc',
      newJoinersOnly = false,
      hasMedia = false,
    } = options;

    try {
      // Build WHERE conditions
      // The People directory is the internal colleague finder: staff only
      // (person_type). Contacts, guests among them, have their own admin Users
      // tabs and must not clutter the colleague directory.
      const conditions: string[] = ['ou.organization_id = $1', 'ou.is_active = true', "ou.person_type = 'staff'"];
      const params: any[] = [organizationId];
      let paramIndex = 2;

      // Search by name or email
      if (search) {
        conditions.push(`(
          LOWER(ou.first_name || ' ' || ou.last_name) LIKE LOWER($${paramIndex}) OR
          LOWER(ou.email) LIKE LOWER($${paramIndex}) OR
          LOWER(ou.job_title_name) LIKE LOWER($${paramIndex})
        )`);
        params.push(`%${search}%`);
        paramIndex++;
      }

      // Filter by department
      if (department) {
        conditions.push(`ou.department = $${paramIndex}`);
        params.push(department);
        paramIndex++;
      }

      // Filter by location
      if (location) {
        conditions.push(`ou.location = $${paramIndex}`);
        params.push(location);
        paramIndex++;
      }

      // Filter for new joiners (last 30 days)
      if (newJoinersOnly) {
        conditions.push(`ou.start_date >= NOW() - INTERVAL '30 days'`);
      }

      // Build ORDER BY clause
      let orderBy: string;
      // Only the two keywords reach the SQL text; anything else sorts ascending.
      const order = String(sortOrder).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
      switch (sortBy) {
        case 'department':
          orderBy = `ou.department ${order} NULLS LAST, ou.first_name ${order}, ou.id ${order}`;
          break;
        case 'start_date':
          orderBy = `ou.start_date ${order} NULLS LAST, ou.id ${order}`;
          break;
        case 'name':
        default:
          orderBy = `ou.first_name ${order}, ou.last_name ${order}, ou.id ${order}`;
      }

      const whereClause = conditions.join(' AND ');

      // Get people with media flags
      const query = `
        SELECT
          ou.id,
          ou.email,
          ou.first_name,
          ou.last_name,
          ou.job_title_name,
          ou.department,
          ou.location,
          ou.photo_url,
          ou.start_date,
          EXISTS(SELECT 1 FROM user_media um WHERE um.user_id = ou.id AND um.media_type = 'voice_intro') as has_voice_intro,
          EXISTS(SELECT 1 FROM user_media um WHERE um.user_id = ou.id AND um.media_type = 'video_intro') as has_video_intro,
          (SELECT COUNT(*) FROM user_interests ui WHERE ui.user_id = ou.id) as interest_count,
          (SELECT COUNT(*) FROM user_expertise_topics uet WHERE uet.user_id = ou.id) as expertise_count,
          CASE WHEN ou.start_date >= NOW() - INTERVAL '30 days' THEN true ELSE false END as is_new_joiner
        FROM person_directory ou
        WHERE ${whereClause}
        ${hasMedia ? 'AND EXISTS(SELECT 1 FROM user_media um WHERE um.user_id = ou.id)' : ''}
        ORDER BY ${orderBy}
        LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
      `;

      params.push(limit, offset);
      const result = await db.query(query, params);

      const people: PersonCard[] = result.rows.map((row: any) => ({
        id: row.id,
        email: row.email,
        first_name: row.first_name,
        last_name: row.last_name,
        full_name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
        job_title_name: row.job_title_name,
        department: row.department,
        location: row.location,
        photo_url: row.photo_url,
        has_media: row.has_voice_intro || row.has_video_intro,
        has_voice_intro: row.has_voice_intro,
        has_video_intro: row.has_video_intro,
        interest_count: parseInt(row.interest_count, 10),
        expertise_count: parseInt(row.expertise_count, 10),
        is_new_joiner: row.is_new_joiner,
      }));

      return { people };
    } catch (error: any) {
      logger.error('Error listing people:', error);
      throw error;
    }
  }

  /**
   * Get a single person's profile
   */
  async getPersonProfile(
    personId: string,
    viewerId: string,
    organizationId: string
  ): Promise<PersonProfile | null> {
    try {
      // Get basic profile
      const userResult = await db.query(
        `SELECT
          ou.id, ou.email, ou.first_name, ou.last_name,
          ou.job_title_name, ou.department, ou.location,
          ou.photo_url, ou.pronouns, ou.bio, ou.current_status,
          ou.start_date, ou.mobile_phone, ou.work_phone,
          ou.timezone, ou.organizational_unit, ou.employment_type_name,
          ou.reports_to_id, ou.profile_completeness,
          CASE WHEN ou.start_date >= NOW() - INTERVAL '30 days' THEN true ELSE false END as is_new_joiner
        FROM person_directory ou
        WHERE ou.id = $1 AND ou.organization_id = $2 AND ou.is_active = true`,
        [personId, organizationId]
      );

      if (userResult.rows.length === 0) {
        return null;
      }

      const user = userResult.rows[0];

      // Get visibility settings for the person being viewed
      const visibilityResult = await db.query(
        `SELECT field_name, visibility FROM user_field_visibility WHERE user_id = $1`,
        [personId]
      );
      const visibility: Record<string, string> = {};
      visibilityResult.rows.forEach((row: any) => {
        visibility[row.field_name] = row.visibility;
      });

      // Check relationship for privacy filtering
      const relationship = await this.getRelationship(viewerId, personId);

      // Get manager info if exists
      let manager = undefined;
      if (user.reports_to_id) {
        const managerResult = await db.query(
          `SELECT id, first_name, last_name, email, job_title_name
           FROM person_directory WHERE id = $1 AND is_active = true`,
          [user.reports_to_id]
        );
        if (managerResult.rows.length > 0) {
          const m = managerResult.rows[0];
          manager = {
            id: m.id,
            first_name: m.first_name,
            last_name: m.last_name,
            email: m.email,
            job_title_name: m.job_title_name,
          };
        }
      }

      // Get fun facts (if visible)
      let funFacts: any[] = [];
      if (this.canViewField(visibility.fun_facts, relationship)) {
        const funFactsResult = await db.query(
          `SELECT id, emoji, content FROM user_fun_facts
           WHERE user_id = $1 ORDER BY display_order ASC`,
          [personId]
        );
        funFacts = funFactsResult.rows.map((row: any) => ({
          id: row.id,
          emoji: row.emoji,
          content: row.content,
        }));
      }

      // Get interests (if visible)
      let interests: any[] = [];
      if (this.canViewField(visibility.interests, relationship)) {
        const interestsResult = await db.query(
          `SELECT id, interest, category FROM user_interests
           WHERE user_id = $1 ORDER BY interest ASC`,
          [personId]
        );
        interests = interestsResult.rows.map((row: any) => ({
          id: row.id,
          interest: row.interest,
          category: row.category,
        }));
      }

      // Get expertise topics
      const expertiseResult = await db.query(
        `SELECT id, topic, skill_level FROM user_expertise_topics
         WHERE user_id = $1 ORDER BY topic ASC`,
        [personId]
      );
      const expertiseTopics = expertiseResult.rows.map((row: any) => ({
        id: row.id,
        topic: row.topic,
        skill_level: row.skill_level,
      }));

      // Get media flags
      const mediaResult = await db.query(
        `SELECT media_type FROM user_media WHERE user_id = $1`,
        [personId]
      );
      const mediaTypes = mediaResult.rows.map((r: any) => r.media_type);

      // Apply privacy filtering to sensitive fields
      const profile: PersonProfile = {
        id: user.id,
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name,
        full_name: `${user.first_name || ''} ${user.last_name || ''}`.trim(),
        job_title_name: user.job_title_name,
        department: user.department,
        location: user.location,
        photo_url: user.photo_url,
        pronouns: user.pronouns,
        bio: this.canViewField(visibility.bio, relationship) ? user.bio : undefined,
        current_status: user.current_status,
        start_date: user.start_date,
        timezone: user.timezone,
        organizational_unit: user.organizational_unit,
        employment_type_name: user.employment_type_name,
        reports_to_id: user.reports_to_id,
        manager,
        fun_facts: funFacts,
        interests,
        expertise_topics: expertiseTopics,
        media: {
          has_voice_intro: mediaTypes.includes('voice_intro') &&
            this.canViewField(visibility.voice_intro, relationship),
          has_video_intro: mediaTypes.includes('video_intro') &&
            this.canViewField(visibility.video_intro, relationship),
          has_name_pronunciation: mediaTypes.includes('name_pronunciation'),
        },
        profile_completeness: user.profile_completeness,
        is_new_joiner: user.is_new_joiner,
      };

      // Apply phone visibility
      if (this.canViewField(visibility.phone, relationship)) {
        profile.mobile_phone = user.mobile_phone;
        profile.work_phone = user.work_phone;
      }

      return profile;
    } catch (error: any) {
      logger.error('Error getting person profile:', error);
      throw error;
    }
  }

  /**
   * Search people by name, skills, or interests
   */
  async searchPeople(
    organizationId: string,
    query: string,
    options: { limit?: number; offset?: number; searchFields?: ('name' | 'skills' | 'interests')[] } = {}
  ): Promise<PersonCard[]> {
    const { limit = 10, offset = 0, searchFields = ['name', 'skills', 'interests'] } = options;

    try {
      // The People directory is the internal colleague finder: staff only
      // (person_type). Contacts, guests among them, have their own admin Users
      // tabs and must not clutter the colleague directory.
      const conditions: string[] = ['ou.organization_id = $1', 'ou.is_active = true', "ou.person_type = 'staff'"];
      const searchConditions: string[] = [];
      const params: any[] = [organizationId, `%${query.toLowerCase()}%`];

      if (searchFields.includes('name')) {
        searchConditions.push(`LOWER(ou.first_name || ' ' || ou.last_name) LIKE $2`);
        searchConditions.push(`LOWER(ou.job_title_name) LIKE $2`);
      }

      if (searchFields.includes('skills')) {
        searchConditions.push(`EXISTS(
          SELECT 1 FROM user_expertise_topics uet
          WHERE uet.user_id = ou.id AND LOWER(uet.topic) LIKE $2
        )`);
      }

      if (searchFields.includes('interests')) {
        searchConditions.push(`EXISTS(
          SELECT 1 FROM user_interests ui
          WHERE ui.user_id = ou.id AND LOWER(ui.interest) LIKE $2
        )`);
      }

      if (searchConditions.length > 0) {
        conditions.push(`(${searchConditions.join(' OR ')})`);
      }

      const whereClause = conditions.join(' AND ');

      const result = await db.query(
        `SELECT
          ou.id, ou.email, ou.first_name, ou.last_name,
          ou.job_title_name, ou.department, ou.location, ou.photo_url,
          ou.start_date,
          EXISTS(SELECT 1 FROM user_media um WHERE um.user_id = ou.id AND um.media_type = 'voice_intro') as has_voice_intro,
          EXISTS(SELECT 1 FROM user_media um WHERE um.user_id = ou.id AND um.media_type = 'video_intro') as has_video_intro,
          (SELECT COUNT(*) FROM user_interests ui WHERE ui.user_id = ou.id) as interest_count,
          (SELECT COUNT(*) FROM user_expertise_topics uet WHERE uet.user_id = ou.id) as expertise_count,
          CASE WHEN ou.start_date >= NOW() - INTERVAL '30 days' THEN true ELSE false END as is_new_joiner
        FROM person_directory ou
        WHERE ${whereClause}
        ORDER BY ou.first_name, ou.last_name, ou.id
        LIMIT $3 OFFSET $4`,
        [...params, limit, offset]
      );

      return result.rows.map((row: any) => ({
        id: row.id,
        email: row.email,
        first_name: row.first_name,
        last_name: row.last_name,
        full_name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
        job_title_name: row.job_title_name,
        department: row.department,
        location: row.location,
        photo_url: row.photo_url,
        has_media: row.has_voice_intro || row.has_video_intro,
        has_voice_intro: row.has_voice_intro,
        has_video_intro: row.has_video_intro,
        interest_count: parseInt(row.interest_count, 10),
        expertise_count: parseInt(row.expertise_count, 10),
        is_new_joiner: row.is_new_joiner,
      }));
    } catch (error: any) {
      logger.error('Error searching people:', error);
      throw error;
    }
  }

  /**
   * Get new joiners (people who started in the last 30 days)
   */
  async getNewJoiners(organizationId: string, limit = 10, offset = 0): Promise<PersonCard[]> {
    return this.listPeople({
      organizationId,
      newJoinersOnly: true,
      limit,
      offset,
      sortBy: 'start_date',
      sortOrder: 'desc',
    }).then((result) => result.people);
  }

  /**
   * Get available filter options (departments, locations)
   */
  async getFilterOptions(organizationId: string): Promise<{
    departments: string[];
    locations: string[];
  }> {
    try {
      const [deptResult, locResult] = await Promise.all([
        db.query(
          `SELECT DISTINCT department FROM person_directory
           WHERE organization_id = $1 AND is_active = true AND person_type = 'staff' AND department IS NOT NULL
           ORDER BY department`,
          [organizationId]
        ),
        db.query(
          `SELECT DISTINCT location FROM person_directory
           WHERE organization_id = $1 AND is_active = true AND person_type = 'staff' AND location IS NOT NULL
           ORDER BY location`,
          [organizationId]
        ),
      ]);

      return {
        departments: deptResult.rows.map((r: any) => r.department),
        locations: locResult.rows.map((r: any) => r.location),
      };
    } catch (error: any) {
      logger.error('Error getting filter options:', error);
      throw error;
    }
  }

  /**
   * Find people by expertise topic
   */
  async findByExpertise(
    organizationId: string,
    topic: string,
    limit = 10,
    offset = 0
  ): Promise<PersonCard[]> {
    try {
      const result = await db.query(
        // One row per person, at their best matching level. (SELECT DISTINCT
        // with this ORDER BY is refused by Postgres: the CASE is not in the
        // select list. The lateral pick also stops a person with two matching
        // topics from showing twice.)
        `SELECT
          ou.id, ou.email, ou.first_name, ou.last_name,
          ou.job_title_name, ou.department, ou.location, ou.photo_url,
          ou.start_date, best.skill_level,
          EXISTS(SELECT 1 FROM user_media um WHERE um.user_id = ou.id AND um.media_type = 'voice_intro') as has_voice_intro,
          EXISTS(SELECT 1 FROM user_media um WHERE um.user_id = ou.id AND um.media_type = 'video_intro') as has_video_intro,
          (SELECT COUNT(*) FROM user_interests ui WHERE ui.user_id = ou.id) as interest_count,
          (SELECT COUNT(*) FROM user_expertise_topics uet2 WHERE uet2.user_id = ou.id) as expertise_count,
          CASE WHEN ou.start_date >= NOW() - INTERVAL '30 days' THEN true ELSE false END as is_new_joiner
        FROM person_directory ou
        JOIN LATERAL (
          SELECT uet.skill_level,
                 CASE uet.skill_level
                   WHEN 'expert' THEN 1
                   WHEN 'advanced' THEN 2
                   WHEN 'intermediate' THEN 3
                   WHEN 'beginner' THEN 4
                   ELSE 5
                 END AS level_rank
            FROM user_expertise_topics uet
           WHERE uet.user_id = ou.id AND LOWER(uet.topic) LIKE LOWER($2)
           ORDER BY level_rank
           LIMIT 1
        ) best ON true
        WHERE ou.organization_id = $1 AND ou.is_active = true AND ou.person_type = 'staff'
        ORDER BY best.level_rank, ou.first_name, ou.id
        LIMIT $3 OFFSET $4`,
        [organizationId, `%${topic}%`, limit, offset]
      );

      return result.rows.map((row: any) => ({
        id: row.id,
        email: row.email,
        first_name: row.first_name,
        last_name: row.last_name,
        full_name: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
        job_title_name: row.job_title_name,
        department: row.department,
        location: row.location,
        photo_url: row.photo_url,
        has_media: row.has_voice_intro || row.has_video_intro,
        has_voice_intro: row.has_voice_intro,
        has_video_intro: row.has_video_intro,
        interest_count: parseInt(row.interest_count, 10),
        expertise_count: parseInt(row.expertise_count, 10),
        is_new_joiner: row.is_new_joiner,
      }));
    } catch (error: any) {
      logger.error('Error finding people by expertise:', error);
      throw error;
    }
  }

  /**
   * Whether the viewer may play this person's media. The person must be an
   * active member of the organization; voice and video intros also follow the
   * person's visibility setting for them, exactly as getPersonProfile applies
   * it to has_voice_intro / has_video_intro (the person always sees their own).
   * Name pronunciation has no setting: the profile always shows it.
   */
  async canViewPersonMedia(
    personId: string,
    viewerId: string,
    organizationId: string,
    mediaType: 'voice_intro' | 'video_intro' | 'name_pronunciation'
  ): Promise<boolean> {
    const person = await db.query(
      `SELECT 1 FROM person_directory WHERE id = $1 AND organization_id = $2 AND is_active = true`,
      [personId, organizationId]
    );
    if (person.rows.length === 0) {
      return false;
    }
    if (mediaType === 'name_pronunciation') {
      return true;
    }
    const setting = await db.query(
      `SELECT visibility FROM user_field_visibility WHERE user_id = $1 AND field_name = $2`,
      [personId, mediaType]
    );
    const relationship = await this.getRelationship(viewerId, personId);
    return this.canViewField(setting.rows[0]?.visibility, relationship);
  }

  /**
   * Determine the relationship between two users for privacy filtering
   */
  private async getRelationship(
    viewerId: string,
    targetId: string
  ): Promise<'self' | 'manager' | 'team' | 'other'> {
    if (viewerId === targetId) {
      return 'self';
    }

    try {
      // Check if viewer is the target's manager
      const managerCheck = await db.query(
        `SELECT 1 FROM person_directory WHERE id = $1 AND reports_to_id = $2`,
        [targetId, viewerId]
      );
      if (managerCheck.rows.length > 0) {
        return 'manager';
      }

      // Check if they share the same manager (team members)
      const teamCheck = await db.query(
        `SELECT 1 FROM person_directory ou1
         JOIN person_directory ou2 ON ou1.reports_to_id = ou2.reports_to_id
         WHERE ou1.id = $1 AND ou2.id = $2`,
        [viewerId, targetId]
      );
      if (teamCheck.rows.length > 0) {
        return 'team';
      }

      return 'other';
    } catch (error) {
      logger.error('Error determining relationship:', error);
      return 'other';
    }
  }

  /**
   * Check if a field can be viewed based on visibility setting and relationship
   */
  private canViewField(
    visibility: string | undefined,
    relationship: 'self' | 'manager' | 'team' | 'other'
  ): boolean {
    // Default to 'everyone' if no visibility setting
    const vis = visibility || 'everyone';

    if (relationship === 'self') {
      return true;
    }

    switch (vis) {
      case 'everyone':
        return true;
      case 'team':
        return relationship === 'manager' || relationship === 'team';
      case 'manager':
        return relationship === 'manager';
      case 'none':
        return false;
      default:
        return true;
    }
  }
}

export const peopleService = new PeopleService();

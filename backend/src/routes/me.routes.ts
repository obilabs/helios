import express from 'express';
import multer from 'multer';
import { requireAuth, requireEmployee } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { mediaUploadService, MediaType, refreshProfileCompleteness } from '../services/media-upload.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { updatePerson, PersonWriteError, type PersonContactBody, type PersonFields } from '../lib/person-store.js';
import { created, fail, notFound, ok, readListQuery, listReply, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { refuseRetiredNames } from '../lib/retired-names.js';

const router = express.Router();

/**
 * @openapi
 * tags:
 *   - name: My Profile
 *     description: Self-service endpoints for the current user
 */

/**
 * All /me routes require employee access
 * These are self-service features for employees only
 * External admins cannot access their own profile (they don't have one)
 */
router.use(requireAuth);
router.use(requireEmployee);

// Configure multer for memory storage (files kept in memory as Buffer)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB max (video)
  },
});

// =====================================================
// PROFILE ENDPOINTS
// =====================================================

/**
 * @openapi
 * /api/v1/me/profile:
 *   get:
 *     summary: Get my profile
 *     description: Get the current user's full profile for viewing and editing.
 *     tags: [My Profile]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: User profile
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     profile:
 *                       type: object
 *                       properties:
 *                         id:
 *                           type: string
 *                         email:
 *                           type: string
 *                         first_name:
 *                           type: string
 *                         last_name:
 *                           type: string
 *                         job_title_name:
 *                           type: string
 *                         department:
 *                           type: string
 *                         bio:
 *                           type: string
 *                         pronouns:
 *                           type: string
 *                     fun_facts:
 *                       type: array
 *                     interests:
 *                       type: array
 *                     expertise_topics:
 *                       type: array
 *                     visibility:
 *                       type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: No active person for this session (`not_found`)
 */
router.get('/profile', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return refuseSignedOut(res);
    }

    // Get user profile with all editable fields
    const userResult = await db.query(
      `SELECT
        id, email, first_name, last_name, job_title_name, department,
        bio, pronouns, professional_designation, current_status, photo_url,
        mobile_phone, work_phone, timezone, preferred_language,
        location, organizational_unit, employment_type_name, start_date,
        profile_completeness, profile_updated_at, created_at
       FROM person_directory
       WHERE id = $1 AND is_active = true`,
      [userId]
    );

    if (userResult.rows.length === 0) {
      return notFound(res, 'User not found');
    }

    const user = userResult.rows[0];

    // Get fun facts
    const funFactsResult = await db.query(
      `SELECT id, emoji, content, display_order
       FROM user_fun_facts
       WHERE user_id = $1
       ORDER BY display_order ASC`,
      [userId]
    );

    // Get interests
    const interestsResult = await db.query(
      `SELECT id, interest, category
       FROM user_interests
       WHERE user_id = $1
       ORDER BY interest ASC`,
      [userId]
    );

    // Get expertise topics
    const expertiseResult = await db.query(
      `SELECT id, topic, skill_level
       FROM user_expertise_topics
       WHERE user_id = $1
       ORDER BY topic ASC`,
      [userId]
    );

    // Get media
    const mediaResult = await db.query(
      `SELECT id, media_type, file_name, duration_seconds, transcription, created_at
       FROM user_media
       WHERE user_id = $1`,
      [userId]
    );

    // Get visibility settings
    const visibilityResult = await db.query(
      `SELECT field_name, visibility
       FROM user_field_visibility
       WHERE user_id = $1`,
      [userId]
    );

    // Convert visibility to object
    const visibility: Record<string, string> = {};
    visibilityResult.rows.forEach((row: any) => {
      visibility[row.field_name] = row.visibility;
    });

    // Convert media to object by type
    const media: Record<string, any> = {};
    mediaResult.rows.forEach((row: any) => {
      media[row.media_type] = {
        id: row.id,
        file_name: row.file_name,
        duration_seconds: row.duration_seconds,
        transcription: row.transcription,
        created_at: row.created_at
      };
    });

    return ok(res, {
        profile: {
          id: user.id,
          email: user.email,
          first_name: user.first_name,
          last_name: user.last_name,
          job_title_name: user.job_title_name,
          department: user.department,
          bio: user.bio,
          pronouns: user.pronouns,
          professional_designation: user.professional_designation,
          current_status: user.current_status,
          photo_url: user.photo_url,
          mobile_phone: user.mobile_phone,
          work_phone: user.work_phone,
          timezone: user.timezone,
          preferred_language: user.preferred_language,
          location: user.location,
          organizational_unit: user.organizational_unit,
          employment_type_name: user.employment_type_name,
          start_date: user.start_date,
          profile_completeness: user.profile_completeness || 0,
          profile_updated_at: user.profile_updated_at,
          created_at: user.created_at
        },
        fun_facts: funFactsResult.rows.map((row: any) => ({
          id: row.id,
          emoji: row.emoji,
          content: row.content,
          display_order: row.display_order
        })),
        interests: interestsResult.rows.map((row: any) => ({
          id: row.id,
          interest: row.interest,
          category: row.category
        })),
        expertise_topics: expertiseResult.rows.map((row: any) => ({
          id: row.id,
          topic: row.topic,
          skill_level: row.skill_level
        })),
        media,
        visibility
    });
  } catch (error: any) {
    logger.error('Error fetching profile:', error);
    return serverError(res, 'The profile could not be read.');
  }
});

const refuseOldProfileNames = refuseRetiredNames({
  firstName: 'first_name',
  lastName: 'last_name',
  professionalDesignation: 'professional_designation',
  currentStatus: 'current_status',
  preferredLanguage: 'preferred_language',
  mobilePhone: 'mobile_phone', // vocabulary-allow: an old name, quoted to refuse it
  workPhone: 'work_phone', // vocabulary-allow: an old name, quoted to refuse it
});

/**
 * @openapi
 * /api/v1/me/profile:
 *   put:
 *     summary: Update my profile
 *     description: Update the current user's profile information.
 *     tags: [My Profile]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               bio:
 *                 type: string
 *               pronouns:
 *                 type: string
 *               professional_designation:
 *                 type: string
 *                 description: Letters after the name in the email signature, e.g. PhD
 *               current_status:
 *                 type: string
 *               mobile_phone:
 *                 type: string
 *               work_phone:
 *                 type: string
 *               timezone:
 *                 type: string
 *               preferred_language:
 *                 type: string
 *     responses:
 *       200:
 *         description: "Profile updated: `{ data: { updated: true } }`"
 *       400:
 *         description: "`validation_failed` (field names in `details.fields`), `no_fields`, `email_not_editable` (an administrator changes the address), or an old field name (`invalid_request`); `{ error: { code, message, details? } }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.put('/profile', refuseOldProfileNames, async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;

    if (!userId || !organizationId) {
      return refuseSignedOut(res);
    }

    const {
      first_name: firstName,
      last_name: lastName,
      bio,
      pronouns,
      professional_designation: professionalDesignation,
      current_status: currentStatus,
      timezone,
      preferred_language: preferredLanguage
    } = req.body;
    // Shared vocabulary names (VOCABULARY.md), typed so a renamed field cannot be read under its old name.
    const { mobile_phone, work_phone }: PersonContactBody = req.body;

    if (req.body.email !== undefined) {
      return fail(res, 400, 'email_not_editable', 'You cannot change your own email address here, because you sign in with it. Ask an administrator to change it.');
    }

    const fields: PersonFields = {};
    if (firstName !== undefined) fields.first_name = firstName;
    if (lastName !== undefined) fields.last_name = lastName;
    if (bio !== undefined) fields.bio = bio;
    if (pronouns !== undefined) fields.pronouns = pronouns;
    // Letters after the name ("PhD", "CPA"), used by email signatures as
    // {{professional_designation}} and {{full_name_with_designation}}. Until
    // 2026-12-01 no screen could set it, so the merge field was always empty.
    if (professionalDesignation !== undefined) {
      const value = typeof professionalDesignation === 'string' ? professionalDesignation.trim() : '';
      if (value.length > 50) {
        return fail(res, 400, 'validation_failed', 'Professional designation must be 50 characters or fewer', {
          fields: [{ field: 'professional_designation', message: 'Must be 50 characters or fewer' }],
        });
      }
      fields.professional_designation = value || null;
    }
    if (currentStatus !== undefined) fields.current_status = currentStatus;
    if (mobile_phone !== undefined) fields.mobile_phone = mobile_phone;
    if (work_phone !== undefined) fields.work_phone = work_phone;
    if (timezone !== undefined) fields.timezone = timezone;
    if (preferredLanguage !== undefined) fields.preferred_language = preferredLanguage;

    if (Object.keys(fields).length === 0) {
      return fail(res, 400, 'no_fields', 'No fields to update');
    }

    // Always update profile_updated_at. A change to a field a signature
    // shows queues the person's signature again (person-store).
    fields.profile_updated_at = new Date();
    try {
      await updatePerson(userId, fields);
    } catch (error) {
      if (error instanceof PersonWriteError && error.code === 'reports_to_loop') {
        return fail(res, 400, 'reports_to_loop', 'This would create a circular reporting structure');
      }
      throw error;
    }

    // Recalculate profile completeness
    await refreshProfileCompleteness(userId, false);

    logger.info('Profile updated', { userId });

    return ok(res, { updated: true });
  } catch (error: any) {
    logger.error('Error updating profile:', error);
    return serverError(res, 'The profile could not be saved.');
  }
});

// =====================================================
// FUN FACTS ENDPOINTS
// =====================================================

/**
 * POST /api/v1/me/fun-facts - Add a new fun fact
 */
router.post('/fun-facts', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { emoji, content } = req.body;

    if (!userId) {
      return refuseSignedOut(res);
    }

    if (!content || content.trim().length === 0) {
      return fail(res, 400, 'fields_required', 'Content is required');
    }

    // Get max display order
    const maxOrderResult = await db.query(
      `SELECT COALESCE(MAX(display_order), -1) + 1 as next_order
       FROM user_fun_facts WHERE user_id = $1`,
      [userId]
    );
    const nextOrder = maxOrderResult.rows[0].next_order;

    const result = await db.query(
      `INSERT INTO user_fun_facts (user_id, emoji, content, display_order)
       VALUES ($1, $2, $3, $4)
       RETURNING id, emoji, content, display_order`,
      [userId, emoji || null, content.trim(), nextOrder]
    );

    // Update profile completeness
    await refreshProfileCompleteness(userId);

    return created(res, {
      id: result.rows[0].id,
      emoji: result.rows[0].emoji,
      content: result.rows[0].content,
      display_order: result.rows[0].display_order
    });
  } catch (error: any) {
    logger.error('Error adding fun fact:', error);
    return serverError(res, 'The fun fact could not be added.');
  }
});

/**
 * PUT /api/v1/me/fun-facts/:id - Update a fun fact
 */
router.put('/fun-facts/:id', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { id } = req.params;
    const { emoji, content } = req.body;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const result = await db.query(
      `UPDATE user_fun_facts
       SET emoji = $1, content = $2, updated_at = NOW()
       WHERE id = $3 AND user_id = $4
       RETURNING id, emoji, content, display_order`,
      [emoji || null, content?.trim(), id, userId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Fun fact not found');
    }

    return ok(res, {
      id: result.rows[0].id,
      emoji: result.rows[0].emoji,
      content: result.rows[0].content,
      display_order: result.rows[0].display_order
    });
  } catch (error: any) {
    logger.error('Error updating fun fact:', error);
    return serverError(res, 'The fun fact could not be saved.');
  }
});

/**
 * DELETE /api/v1/me/fun-facts/:id - Delete a fun fact
 */
router.delete('/fun-facts/:id', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { id } = req.params;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const result = await db.query(
      `DELETE FROM user_fun_facts WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Fun fact not found');
    }

    // Update profile completeness
    await refreshProfileCompleteness(userId);

    return ok(res, { deleted: true, id });
  } catch (error: any) {
    logger.error('Error deleting fun fact:', error);
    return serverError(res, 'The fun fact could not be deleted.');
  }
});

// =====================================================
// INTERESTS ENDPOINTS
// =====================================================

/**
 * POST /api/v1/me/interests - Add a new interest
 */
router.post('/interests', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { interest, category } = req.body;

    if (!userId) {
      return refuseSignedOut(res);
    }

    if (!interest || interest.trim().length === 0) {
      return fail(res, 400, 'fields_required', 'Interest is required');
    }

    const normalizedInterest = interest.trim().toLowerCase();

    const result = await db.query(
      `INSERT INTO user_interests (user_id, interest, category)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, interest) DO NOTHING
       RETURNING id, interest, category`,
      [userId, normalizedInterest, category || null]
    );

    if (result.rows.length === 0) {
      return fail(res, 409, 'already_exists', 'Interest already exists');
    }

    // Update profile completeness
    await refreshProfileCompleteness(userId);

    return created(res, {
      id: result.rows[0].id,
      interest: result.rows[0].interest,
      category: result.rows[0].category
    });
  } catch (error: any) {
    logger.error('Error adding interest:', error);
    return serverError(res, 'The interest could not be added.');
  }
});

/**
 * DELETE /api/v1/me/interests/:id - Delete an interest
 */
router.delete('/interests/:id', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { id } = req.params;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const result = await db.query(
      `DELETE FROM user_interests WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Interest not found');
    }

    // Update profile completeness
    await refreshProfileCompleteness(userId);

    return ok(res, { deleted: true, id });
  } catch (error: any) {
    logger.error('Error deleting interest:', error);
    return serverError(res, 'The interest could not be deleted.');
  }
});

// =====================================================
// EXPERTISE TOPICS ENDPOINTS (Ask Me About)
// =====================================================

/**
 * POST /api/v1/me/expertise - Add a new expertise topic
 */
router.post('/expertise', refuseRetiredNames({ skillLevel: 'skill_level' }), async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { topic, skill_level: skillLevel } = req.body;

    if (!userId) {
      return refuseSignedOut(res);
    }

    if (!topic || topic.trim().length === 0) {
      return fail(res, 400, 'fields_required', 'Topic is required');
    }

    const normalizedTopic = topic.trim().toLowerCase();

    const result = await db.query(
      `INSERT INTO user_expertise_topics (user_id, topic, skill_level)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, topic) DO NOTHING
       RETURNING id, topic, skill_level`,
      [userId, normalizedTopic, skillLevel || null]
    );

    if (result.rows.length === 0) {
      return fail(res, 409, 'already_exists', 'Topic already exists');
    }

    // Update profile completeness
    await refreshProfileCompleteness(userId);

    return created(res, {
      id: result.rows[0].id,
      topic: result.rows[0].topic,
      skill_level: result.rows[0].skill_level
    });
  } catch (error: any) {
    logger.error('Error adding expertise topic:', error);
    return serverError(res, 'The topic could not be added.');
  }
});

/**
 * DELETE /api/v1/me/expertise/:id - Delete an expertise topic
 */
router.delete('/expertise/:id', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { id } = req.params;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const result = await db.query(
      `DELETE FROM user_expertise_topics WHERE id = $1 AND user_id = $2 RETURNING id`,
      [id, userId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Expertise topic not found');
    }

    // Update profile completeness
    await refreshProfileCompleteness(userId);

    return ok(res, { deleted: true, id });
  } catch (error: any) {
    logger.error('Error deleting expertise topic:', error);
    return serverError(res, 'The topic could not be deleted.');
  }
});

// =====================================================
// PRIVACY SETTINGS ENDPOINTS
// =====================================================

/**
 * GET /api/v1/me/privacy - Get privacy settings
 */
router.get('/privacy', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return refuseSignedOut(res);
    }

    // Initialize default settings if they don't exist
    await db.query('SELECT initialize_user_visibility_settings($1)', [userId]);

    const result = await db.query(
      `SELECT field_name, visibility FROM user_field_visibility WHERE user_id = $1`,
      [userId]
    );

    const settings: Record<string, string> = {};
    result.rows.forEach((row: any) => {
      settings[row.field_name] = row.visibility;
    });

    return ok(res, settings);
  } catch (error: any) {
    logger.error('Error fetching privacy settings:', error);
    return serverError(res, 'The privacy settings could not be read.');
  }
});

/**
 * PUT /api/v1/me/privacy - Update privacy settings
 */
router.put('/privacy', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { settings } = req.body; // { field_name: visibility }

    if (!userId) {
      return refuseSignedOut(res);
    }

    if (!settings || typeof settings !== 'object') {
      return fail(res, 400, 'invalid_settings', 'Settings must be an object');
    }

    const validVisibilities = ['everyone', 'team', 'manager', 'none'];

    // Update each field's visibility
    for (const [fieldName, visibility] of Object.entries(settings)) {
      if (!validVisibilities.includes(visibility as string)) {
        continue; // Skip invalid visibilities
      }

      await db.query(
        `INSERT INTO user_field_visibility (user_id, field_name, visibility, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id, field_name)
         DO UPDATE SET visibility = $3, updated_at = NOW()`,
        [userId, fieldName, visibility]
      );
    }

    return ok(res, { updated: true });
  } catch (error: any) {
    logger.error('Error updating privacy settings:', error);
    return serverError(res, 'The privacy settings could not be saved.');
  }
});

// =====================================================
// TEAM ENDPOINTS
// =====================================================

/**
 * @openapi
 * /api/v1/me/team:
 *   get:
 *     summary: Get my team
 *     description: Get the current user's team - manager, peers (same manager), and direct reports.
 *     tags: [My Profile]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Team information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     manager:
 *                       type: object
 *                       nullable: true
 *                     peers:
 *                       type: array
 *                       items:
 *                         type: object
 *                     direct_reports:
 *                       type: array
 *                       items:
 *                         type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/team', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;

    if (!userId || !organizationId) {
      return refuseSignedOut(res);
    }

    // Get current user's manager
    const userResult = await db.query(
      `SELECT reports_to_id FROM person_directory WHERE id = $1`,
      [userId]
    );

    const reportsTo: string | null = userResult.rows[0]?.reports_to_id ?? null;

    // Get manager info
    let manager = null;
    if (reportsTo) {
      const managerResult = await db.query(
        `SELECT id, first_name, last_name, email, job_title_name, department, photo_url
         FROM person_directory WHERE id = $1 AND is_active = true`,
        [reportsTo]
      );
      if (managerResult.rows.length > 0) {
        const m = managerResult.rows[0];
        manager = {
          id: m.id,
          first_name: m.first_name,
          last_name: m.last_name,
          email: m.email,
          job_title_name: m.job_title_name,
          department: m.department,
          photo_url: m.photo_url
        };
      }
    }

    // Get peers (same manager, excluding self)
    let peers: any[] = [];
    if (reportsTo) {
      const peersResult = await db.query(
        `SELECT id, first_name, last_name, email, job_title_name, department, photo_url
         FROM person_directory
         WHERE reports_to_id = $1 AND id != $2 AND is_active = true
         ORDER BY first_name, last_name`,
        [reportsTo, userId]
      );
      peers = peersResult.rows.map((p: any) => ({
        id: p.id,
        first_name: p.first_name,
        last_name: p.last_name,
        email: p.email,
        job_title_name: p.job_title_name,
        department: p.department,
        photo_url: p.photo_url
      }));
    }

    // Get direct reports
    const reportsResult = await db.query(
      `SELECT id, first_name, last_name, email, job_title_name, department, photo_url
       FROM person_directory
       WHERE reports_to_id = $1 AND is_active = true
       ORDER BY first_name, last_name`,
      [userId]
    );
    const directReports = reportsResult.rows.map((r: any) => ({
      id: r.id,
      first_name: r.first_name,
      last_name: r.last_name,
      email: r.email,
      job_title_name: r.job_title_name,
      department: r.department,
      photo_url: r.photo_url
    }));

    return ok(res, {
      manager,
      peers,
      direct_reports: directReports
    });
  } catch (error: any) {
    logger.error('Error fetching team:', error);
    return serverError(res, 'The team could not be read.');
  }
});

// =====================================================
// MEDIA ENDPOINTS
// =====================================================

/**
 * GET /api/v1/me/media/constraints - Get media upload constraints for client validation
 */
router.get('/media/constraints', async (_req: express.Request, res: express.Response) => {
  return ok(res, mediaUploadService.getMediaConstraints());
});

/**
 * GET /api/v1/me/media - Get all media for current user
 */
router.get('/media', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const media = await mediaUploadService.getAllMedia(userId);

    return ok(res, media);
  } catch (error: any) {
    logger.error('Error fetching media:', error);
    return serverError(res, 'The media could not be read.');
  }
});

/**
 * GET /api/v1/me/media/:type - Get specific media type
 */
router.get('/media/:type', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const mediaType = req.params.type as MediaType;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const validTypes: MediaType[] = ['voice_intro', 'video_intro', 'name_pronunciation'];
    if (!validTypes.includes(mediaType)) {
      return fail(res, 400, 'invalid_media_type', 'Invalid media type');
    }

    const media = await mediaUploadService.getMedia(userId, mediaType);

    if (!media) {
      return notFound(res, 'Media not found');
    }

    return ok(res, media);
  } catch (error: any) {
    logger.error('Error fetching media:', error);
    return serverError(res, 'The media could not be read.');
  }
});

/**
 * POST /api/v1/me/media/:type - Upload media
 */
router.post('/media/:type', upload.single('file'), async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;
    const mediaType = req.params.type as MediaType;

    if (!userId || !organizationId) {
      return refuseSignedOut(res);
    }

    const validTypes: MediaType[] = ['voice_intro', 'video_intro', 'name_pronunciation'];
    if (!validTypes.includes(mediaType)) {
      return fail(res, 400, 'invalid_media_type', 'Invalid media type');
    }

    if (!req.file) {
      return fail(res, 400, 'file_required', 'No file uploaded');
    }

    // Get duration from request body (client should calculate this)
    const durationSeconds = req.body.duration ? parseInt(req.body.duration, 10) : undefined;

    const result = await mediaUploadService.uploadMedia({
      userId,
      organizationId,
      mediaType,
      buffer: req.file.buffer,
      mimeType: req.file.mimetype,
      fileName: req.file.originalname,
      durationSeconds,
    });

    if (!result.success) {
      // A file the rules refuse names the rule; a storage failure is logged by
      // the service and answered with fixed text (the same 400 as before).
      return result.invalid
        ? fail(res, 400, 'invalid_media', result.error || 'This file cannot be used.')
        : fail(res, 400, 'upload_failed', 'The file could not be stored.');
    }

    return created(res, {
      media_id: result.mediaId,
      presigned_url: result.presignedUrl,
    });
  } catch (error: any) {
    logger.error('Error uploading media:', error);
    return serverError(res, 'The file could not be uploaded.');
  }
});

/**
 * DELETE /api/v1/me/media/:type - Delete media
 */
router.delete('/media/:type', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const mediaType = req.params.type as MediaType;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const validTypes: MediaType[] = ['voice_intro', 'video_intro', 'name_pronunciation'];
    if (!validTypes.includes(mediaType)) {
      return fail(res, 400, 'invalid_media_type', 'Invalid media type');
    }

    const success = await mediaUploadService.deleteMedia(userId, mediaType);

    if (!success) {
      return serverError(res, 'Failed to delete media');
    }

    return ok(res, { deleted: true, media_type: mediaType });
  } catch (error: any) {
    logger.error('Error deleting media:', error);
    return serverError(res, 'The media could not be deleted.');
  }
});

// =====================================================
// VIEW PREFERENCE ENDPOINTS
// =====================================================

/**
 * @openapi
 * /api/v1/me/view-preference:
 *   get:
 *     summary: Get view preference
 *     description: Get the user's current view preference (admin vs user view).
 *     tags: [My Profile]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: View preference
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     view_preference:
 *                       type: string
 *                       enum: [admin, user]
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/view-preference', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return refuseSignedOut(res);
    }

    const result = await db.query(
      `SELECT user_preferences FROM person_directory WHERE id = $1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'User not found');
    }

    const preferences = result.rows[0].user_preferences || {};
    const viewPreference = preferences.view_preference || 'admin'; // Default to admin

    return ok(res, { view_preference: viewPreference });
  } catch (error: any) {
    logger.error('Error fetching view preference:', error);
    return serverError(res, 'The view preference could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/me/view-preference:
 *   put:
 *     summary: Set view preference
 *     description: Set the user's view preference (admin vs user view).
 *     tags: [My Profile]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [view_preference]
 *             properties:
 *               view_preference:
 *                 type: string
 *                 enum: [admin, user]
 *               from_view:
 *                 type: string
 *                 description: Previous view (for audit logging)
 *     responses:
 *       200:
 *         description: View preference updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     view_preference:
 *                       type: string
 *       400:
 *         description: "`invalid_view_preference`, or an old field name (`invalid_request`); `{ error: { code, message, details? } }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.put('/view-preference', refuseRetiredNames({ viewPreference: 'view_preference', fromView: 'from_view' }), async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;
    const userEmail = req.user?.email;
    const { view_preference: viewPreference, from_view: fromView } = req.body;

    if (!userId || !organizationId) {
      return refuseSignedOut(res);
    }

    // Validate view preference
    if (!viewPreference || !['admin', 'user'].includes(viewPreference)) {
      return fail(res, 400, 'invalid_view_preference', 'Invalid view preference. Must be "admin" or "user"');
    }

    // Get current preference to detect changes
    const currentResult = await db.query(
      `SELECT user_preferences FROM person_directory WHERE id = $1`,
      [userId]
    );
    const currentPreferences = currentResult.rows[0]?.user_preferences || {};
    const previousView = fromView || currentPreferences.view_preference || 'admin';

    // Update user preferences JSONB with view preference
    await updatePerson(userId, { user_preferences: { ...currentPreferences, view_preference: viewPreference } });

    // Track view switch in audit log if view actually changed
    if (previousView !== viewPreference && userEmail) {
      await activityTracker.trackViewSwitch(
        organizationId,
        userId,
        userEmail,
        previousView as 'admin' | 'user',
        viewPreference as 'admin' | 'user',
        req.ip || undefined,
        req.get('user-agent') || undefined
      );
    }

    logger.info('View preference updated', { userId, viewPreference, previousView });

    return ok(res, { view_preference: viewPreference });
  } catch (error: any) {
    logger.error('Error updating view preference:', error);
    return serverError(res, 'The view preference could not be saved.');
  }
});

// =====================================================
// GROUPS ENDPOINTS
// =====================================================

/**
 * @openapi
 * /api/v1/me/groups:
 *   get:
 *     summary: Get my groups
 *     description: The groups the current user belongs to, by name; a core list (`limit` 1 to 500, default 100, and `cursor`).
 *     tags: [My Profile]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 100
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The `next_cursor` of the previous page
 *     responses:
 *       200:
 *         description: User's groups
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       name:
 *                         type: string
 *                       description:
 *                         type: string
 *                       email:
 *                         type: string
 *                       role:
 *                         type: string
 *                       member_count:
 *                         type: integer
 *       400:
 *         description: "`limit` or `cursor` not valid (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/groups', async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const organizationId = req.user?.organizationId;

    if (!userId || !organizationId) {
      return refuseSignedOut(res);
    }

    const q = readListQuery(req, res);
    if (!q) return;

    // The groups the person is a member of.
    const result = await db.query(
      `SELECT
        g.id,
        g.name,
        g.description,
        g.email,
        COALESCE(g.external_source, 'helios') AS source,
        COALESCE(d.group_type, 'helios') AS group_type,
        g.external_id,
        d.external_url,
        g.created_at,
        COALESCE(mr.role, 'member') AS role,
        gm.membership_source,
        gm.created_at AS joined_at,
        (SELECT count(*)::int FROM group_members c JOIN people cp ON cp.id = c.person_id AND cp.deleted_at IS NULL WHERE c.group_id = g.id) AS member_count
       FROM groups g
       JOIN group_members gm ON gm.group_id = g.id AND gm.person_id = $1
       LEFT JOIN helios_group_details d ON d.group_id = g.id
       LEFT JOIN helios_group_member_roles mr ON mr.group_id = gm.group_id AND mr.person_id = gm.person_id
       WHERE g.organization_id = $2
       ORDER BY g.name ASC, g.id ASC
       LIMIT $3 OFFSET $4`,
      [userId, organizationId, q.limit + 1, q.offset]
    );

    const groups = result.rows.map((row: any) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      email: row.email,
      source: row.source,
      group_type: row.group_type,
      external_id: row.external_id,
      external_url: row.external_url,
      created_at: row.created_at,
      role: row.role,
      membership_source: row.membership_source,
      joined_at: row.joined_at,
      member_count: row.member_count,
    }));

    return listReply(res, groups, q);
  } catch (error: any) {
    logger.error('Error fetching user groups:', error);
    return serverError(res, 'The groups could not be read.');
  }
});

export default router;

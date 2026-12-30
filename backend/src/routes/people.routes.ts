import express from 'express';
import { requireAuth, requireEmployee } from '../middleware/auth.js';
import { peopleService } from '../services/people.service.js';
import { mediaUploadService } from '../services/media-upload.service.js';
import { logger } from '../utils/logger.js';
import { fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { refuseRetiredNames, retiredValueCheck } from '../lib/retired-names.js';

const router = express.Router();

/**
 * All people routes require employee access
 * External admins (MSPs, consultants) cannot access the people directory
 */
router.use(requireAuth);
router.use(requireEmployee);

const refuseOldListNames = refuseRetiredNames({
  sortBy: 'sort_by', sortOrder: 'sort_order', newJoinersOnly: 'new_joiners_only', hasMedia: 'has_media',
});
const refusedOldSort = retiredValueCheck({ startDate: 'start_date' });

/**
 * @openapi
 * /api/v1/people:
 *   get:
 *     summary: List people
 *     description: |
 *       List people in the organization directory with pagination and filtering.
 *       Only accessible by employees (not external admins).
 *     tags: [People Directory]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by name or email
 *       - in: query
 *         name: department
 *         schema:
 *           type: string
 *         description: Filter by department
 *       - in: query
 *         name: location
 *         schema:
 *           type: string
 *         description: Filter by location
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 20
 *         description: Number of results to return
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The `next_cursor` of the previous page
 *       - in: query
 *         name: sort_by
 *         schema:
 *           type: string
 *           enum: [name, department, start_date]
 *           default: name
 *         description: Sort field
 *       - in: query
 *         name: sort_order
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *           default: asc
 *         description: Sort order
 *       - in: query
 *         name: new_joiners_only
 *         schema:
 *           type: boolean
 *           default: false
 *         description: Only show new joiners (last 30 days)
 *     responses:
 *       200:
 *         description: One page of people (core list)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: "`limit` or `cursor` not valid, or an old name was used (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', refuseOldListNames, async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return refuseSignedOut(res);
    }

    if (refusedOldSort(res, req.query.sort_by)) return;
    const q = readListQuery(req, res, 20);
    if (!q) return;

    const {
      search,
      department,
      location,
      sort_by: sortBy = 'name',
      sort_order: sortOrder = 'asc',
      new_joiners_only: newJoinersOnly = 'false',
      has_media: hasMedia = 'false',
    } = req.query;

    const result = await peopleService.listPeople({
      organizationId,
      search: search as string,
      department: department as string,
      location: location as string,
      limit: q.limit + 1,
      offset: q.offset,
      sortBy: sortBy as 'name' | 'department' | 'start_date',
      sortOrder: sortOrder as 'asc' | 'desc',
      newJoinersOnly: newJoinersOnly === 'true',
      hasMedia: hasMedia === 'true',
    });

    return listReply(res, result.people, q);
  } catch (error: any) {
    logger.error('Error listing people:', error);
    return serverError(res, 'The directory could not be read.');
  }
});

/**
 * @openapi
 * /api/v1/people/search:
 *   get:
 *     operationId: search_people
 *     summary: Search people
 *     description: Search people by name, skills, or interests.
 *     tags: [People Directory]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *           minLength: 2
 *         description: Search query (min 2 characters)
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 10
 *         description: Maximum number of results
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The `next_cursor` of the previous page
 *       - in: query
 *         name: fields
 *         schema:
 *           type: string
 *         description: Comma-separated search fields (name,skills,interests)
 *     responses:
 *       200:
 *         description: Search results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: "Query shorter than 2 characters (`query_too_short`), or `limit`/`cursor` not valid (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/search', async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return refuseSignedOut(res);
    }

    const { q, fields } = req.query;

    if (!q || typeof q !== 'string' || q.trim().length < 2) {
      return fail(res, 400, 'query_too_short', 'Search query must be at least 2 characters');
    }

    const page = readListQuery(req, res, 10);
    if (!page) return;

    // Parse search fields
    let searchFields: ('name' | 'skills' | 'interests')[] = ['name', 'skills', 'interests'];
    if (fields && typeof fields === 'string') {
      searchFields = fields.split(',') as ('name' | 'skills' | 'interests')[];
    }

    const people = await peopleService.searchPeople(organizationId, q.trim(), {
      limit: page.limit + 1,
      offset: page.offset,
      searchFields,
    });

    return listReply(res, people, page);
  } catch (error: any) {
    logger.error('Error searching people:', error);
    return serverError(res, 'The search could not be run.');
  }
});

/**
 * @openapi
 * /api/v1/people/new:
 *   get:
 *     operationId: list_new_people
 *     summary: Get new joiners
 *     description: Get recently joined people (last 30 days).
 *     tags: [People Directory]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 10
 *         description: Maximum number of results
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The `next_cursor` of the previous page
 *     responses:
 *       200:
 *         description: New joiners
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: "`limit` or `cursor` not valid (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/new', async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return refuseSignedOut(res);
    }

    const q = readListQuery(req, res, 10);
    if (!q) return;

    const people = await peopleService.getNewJoiners(organizationId, q.limit + 1, q.offset);

    return listReply(res, people, q);
  } catch (error: any) {
    logger.error('Error getting new joiners:', error);
    return serverError(res, 'The new joiners could not be read.');
  }
});

/**
 * GET /api/v1/people/filters
 * Get available filter options (departments, locations)
 */
router.get('/filters', async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return refuseSignedOut(res);
    }

    const filters = await peopleService.getFilterOptions(organizationId);

    return ok(res, filters);
  } catch (error: any) {
    logger.error('Error getting filter options:', error);
    return serverError(res, 'The filters could not be read.');
  }
});

/**
 * GET /api/v1/people/by-skill/:topic
 * Find people with specific expertise
 */
router.get('/by-skill/:topic', async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return refuseSignedOut(res);
    }

    const { topic } = req.params;

    if (!topic || topic.trim().length < 2) {
      return fail(res, 400, 'topic_too_short', 'Topic must be at least 2 characters');
    }

    const q = readListQuery(req, res, 10);
    if (!q) return;

    const people = await peopleService.findByExpertise(organizationId, topic.trim(), q.limit + 1, q.offset);

    return listReply(res, people, q);
  } catch (error: any) {
    logger.error('Error finding people by skill:', error);
    return serverError(res, 'The search could not be run.');
  }
});

/**
 * GET /api/v1/people/:id
 * Get a single person's profile
 */
router.get('/:id', async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const viewerId = req.user?.userId;

    if (!organizationId || !viewerId) {
      return refuseSignedOut(res);
    }

    const { id } = req.params;

    if (!isUuid(id)) {
      return fail(res, 400, 'invalid_id', 'Invalid person ID');
    }

    const profile = await peopleService.getPersonProfile(id, viewerId, organizationId);

    if (!profile) {
      return notFound(res, 'Person not found');
    }

    return ok(res, profile);
  } catch (error: any) {
    logger.error('Error getting person profile:', error);
    return serverError(res, 'The profile could not be read.');
  }
});

/**
 * GET /api/v1/people/:id/media/:type
 * Get a person's media (voice intro, video intro, name pronunciation)
 * Returns presigned URL for playback.
 *
 * The person must be an active member of the caller's organization, and
 * their visibility setting for that media must let the caller see it (as on
 * the profile, where it sets has_voice_intro / has_video_intro). Otherwise the
 * answer is 404, the same as no media.
 */
router.get('/:id/media/:type', async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const viewerId = req.user?.userId;

    if (!organizationId || !viewerId) {
      return refuseSignedOut(res);
    }

    const { id, type } = req.params;

    if (!isUuid(id)) {
      return fail(res, 400, 'invalid_id', 'Invalid person ID');
    }

    // Validate media type
    const validTypes = ['voice_intro', 'video_intro', 'name_pronunciation'];
    if (!validTypes.includes(type)) {
      return fail(res, 400, 'invalid_media_type', 'Invalid media type');
    }

    if (!(await peopleService.canViewPersonMedia(id, viewerId, organizationId, type as any))) {
      return notFound(res, 'Media not found');
    }

    // Get media with presigned URL
    const media = await mediaUploadService.getMedia(id, type as any);

    if (!media) {
      return notFound(res, 'Media not found');
    }

    return ok(res, media);
  } catch (error: any) {
    logger.error('Error getting person media:', error);
    return serverError(res, 'The media could not be read.');
  }
});

export default router;

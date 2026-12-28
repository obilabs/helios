import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { db } from '../database/connection.js';
import { updatePerson } from '../lib/person-store.js';
import { logger } from '../utils/logger.js';
import { fail, notFound, ok, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { retiredNamesCheck } from '../lib/retired-names.js';

const router = express.Router();

/** The keys Helios itself keeps in a person's preferences had other names before. */
const refusedOldKey = retiredNamesCheck({ viewPreference: 'view_preference', dashboardWidgets: 'dashboard_widgets' });

/**
 * @openapi
 * tags:
 *   - name: User Preferences
 *     description: User preference management
 */

/**
 * @openapi
 * /api/v1/user-preferences:
 *   get:
 *     summary: Get preferences
 *     description: Get current user's preferences.
 *     tags: [User Preferences]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: User preferences
 *       404:
 *         description: User not found
 */
router.get('/', requireAuth, async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return refuseSignedOut(res, 'Unauthorized');
    }

    const result = await db.query(
      `SELECT user_preferences FROM person_directory WHERE id = $1`,
      [userId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'User not found');
    }

    const preferences = result.rows[0].user_preferences || {};

    return ok(res, preferences);
  } catch (error: any) {
    logger.error('Failed to read user preferences', { error: error?.message });
    return serverError(res, 'Failed to read preferences');
  }
});

/**
 * @openapi
 * /api/v1/user-preferences:
 *   put:
 *     summary: Update preferences
 *     description: Update current user's preferences.
 *     tags: [User Preferences]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - preferences
 *             properties:
 *               preferences:
 *                 type: object
 *     responses:
 *       200:
 *         description: Preferences updated
 *       400:
 *         description: Invalid preferences (`invalid_preferences`), or an old key in them (`invalid_request`)
 *       404:
 *         description: User not found
 */
router.put('/', requireAuth, async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { preferences } = req.body;

    if (!userId) {
      return refuseSignedOut(res, 'Unauthorized');
    }

    if (!preferences || typeof preferences !== 'object') {
      return fail(res, 400, 'invalid_preferences', 'Invalid preferences object');
    }
    if (refusedOldKey(res, preferences)) return;

    // Update user preferences
    const found = await updatePerson(userId, { user_preferences: preferences });

    if (!found) {
      return notFound(res, 'User not found');
    }

    return ok(res, JSON.parse(JSON.stringify(preferences)));
  } catch (error: any) {
    logger.error('Failed to save user preferences', { error: error?.message });
    return serverError(res, 'Failed to save preferences');
  }
});

/**
 * @openapi
 * /api/v1/user-preferences/dashboard-widgets:
 *   patch:
 *     summary: Update dashboard widgets
 *     tags: [User Preferences]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - widgets
 *             properties:
 *               widgets:
 *                 type: array
 *                 items:
 *                   type: object
 *     responses:
 *       200:
 *         description: Widgets updated
 *       400:
 *         description: Invalid widgets array
 */
router.patch('/dashboard-widgets', requireAuth, async (req: express.Request, res: express.Response) => {
  try {
    const userId = req.user?.userId;
    const { widgets } = req.body;

    if (!userId) {
      return refuseSignedOut(res, 'Unauthorized');
    }

    if (!Array.isArray(widgets)) {
      return fail(res, 400, 'invalid_widgets', 'Widgets must be an array');
    }

    // Get current preferences
    const current = await db.query(
      `SELECT user_preferences FROM person_directory WHERE id = $1`,
      [userId]
    );

    const currentPreferences = current.rows[0]?.user_preferences || {};

    // Update only dashboard widgets
    const updatedPreferences = {
      ...currentPreferences,
      dashboard_widgets: widgets
    };

    // Save back
    await updatePerson(userId, { user_preferences: updatedPreferences });

    return ok(res, JSON.parse(JSON.stringify(updatedPreferences)));
  } catch (error: any) {
    logger.error('Failed to save dashboard widgets', { error: error?.message });
    return serverError(res, 'Failed to save dashboard widgets');
  }
});

export default router;

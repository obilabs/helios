import { requirePermission } from '../middleware/require-permission.js';
import { guardKnownTarget } from '../lib/account-guard.js';
import { Router, Response } from 'express';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { fail, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { encryptInitialPassword as encrypt, decryptInitialPassword as decrypt } from '../lib/initial-password-store.js';

const router = Router();

/** No organization on the session: 400, as these routes always answered. */
function noOrganization(res: Response): Response {
  return fail(res, 400, 'no_organization', 'Organization ID required');
}

// Encryption lives in lib/initial-password-store.ts (shared with onboarding).

/**
 * Store an initial password for a newly created user
 */
router.post('/', requirePermission('passwords:write'), guardKnownTarget((r) => r.body?.email), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { email, password } = req.body;

    if (!organizationId || !email || !password) {
      return fail(res, 400, 'fields_required', 'Email and password required');
    }

    const encryptedPassword = encrypt(password);

    // Upsert - replace if exists
    await db.query(`
      INSERT INTO user_initial_passwords (organization_id, user_email, encrypted_password, created_by)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (organization_id, user_email)
      DO UPDATE SET
        encrypted_password = EXCLUDED.encrypted_password,
        created_by = EXCLUDED.created_by,
        created_at = NOW(),
        revealed_at = NULL,
        revealed_by = NULL,
        cleared_at = NULL,
        cleared_by = NULL
    `, [organizationId, email.toLowerCase(), encryptedPassword, userId]);

    logger.info('Initial password stored', { organizationId, email, createdBy: userId });

    return ok(res, { stored: true, email });

  } catch (error: any) {
    logger.error('Failed to store initial password', { error: error.message });
    return serverError(res, 'The initial password could not be stored.');
  }
});

/**
 * Reveal an initial password for a user
 */
router.get('/:email', requirePermission('passwords:write'), guardKnownTarget((r) => r.params.email), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { email } = req.params;

    if (!organizationId) {
      return noOrganization(res);
    }

    const result = await db.query(`
      SELECT id, encrypted_password, created_at, revealed_at, cleared_at
      FROM user_initial_passwords
      WHERE organization_id = $1 AND user_email = $2
    `, [organizationId, email.toLowerCase()]);

    if (result.rows.length === 0) {
      return notFound(res, 'Initial password not found');
    }

    const record = result.rows[0];

    // Check if already cleared
    if (record.cleared_at) {
      return fail(res, 400, 'password_cleared', 'Initial password has been cleared (user likely changed their password)');
    }

    // Decrypt and return
    const password = decrypt(record.encrypted_password);

    // Mark as revealed
    await db.query(`
      UPDATE user_initial_passwords
      SET revealed_at = NOW(), revealed_by = $3
      WHERE organization_id = $1 AND user_email = $2
    `, [organizationId, email.toLowerCase(), userId]);

    logger.info('Initial password revealed', { organizationId, email, revealedBy: userId });

    // The reveal itself: the one reply that carries the stored password.
    return ok(res, {
      email,
      password,
      created_at: record.created_at,
      previously_revealed: !!record.revealed_at
    });

  } catch (error: any) {
    logger.error('Failed to reveal initial password', { error: error.message });
    return serverError(res, 'The initial password could not be read.');
  }
});

/**
 * Clear an initial password (after user changes their password)
 */
router.delete('/:email', requirePermission('passwords:write'), guardKnownTarget((r) => r.params.email), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;
    const { email } = req.params;

    if (!organizationId) {
      return noOrganization(res);
    }

    // Soft delete - mark as cleared but keep record for audit
    const result = await db.query(`
      UPDATE user_initial_passwords
      SET cleared_at = NOW(), cleared_by = $3
      WHERE organization_id = $1 AND user_email = $2 AND cleared_at IS NULL
      RETURNING id
    `, [organizationId, email.toLowerCase(), userId]);

    if (result.rows.length === 0) {
      return notFound(res, 'Initial password not found');
    }

    logger.info('Initial password cleared', { organizationId, email, clearedBy: userId });

    return ok(res, { cleared: true, email });

  } catch (error: any) {
    logger.error('Failed to clear initial password', { error: error.message });
    return serverError(res, 'The initial password could not be cleared.');
  }
});

/**
 * List all initial passwords (metadata only, not the actual passwords)
 */
router.get('/', requirePermission('passwords:write'), refuseRetiredNames({ includeCleared: 'include_cleared' }), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const { include_cleared: includeCleared } = req.query;

    if (!organizationId) {
      return noOrganization(res);
    }

    let query = `
      SELECT
        user_email as email,
        created_at,
        revealed_at,
        cleared_at
      FROM user_initial_passwords
      WHERE organization_id = $1
    `;

    if (includeCleared !== 'true') {
      query += ` AND cleared_at IS NULL`;
    }

    const q = readListQuery(req, res);
    if (!q) return;
    query += ` ORDER BY created_at DESC, user_email ASC LIMIT $2 OFFSET $3`;

    const result = await db.query(query, [organizationId, q.limit + 1, q.offset]);

    return listReply(res, result.rows, q);

  } catch (error: any) {
    logger.error('Failed to list initial passwords', { error: error.message });
    return serverError(res, 'The initial passwords could not be listed.');
  }
});

/**
 * Clear all initial passwords
 */
router.delete('/', requirePermission('passwords:write'), async (req, res) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const result = await db.query(`
      UPDATE user_initial_passwords
      SET cleared_at = NOW(), cleared_by = $2
      WHERE organization_id = $1 AND cleared_at IS NULL
    `, [organizationId, userId]);

    logger.info('All initial passwords cleared', { organizationId, clearedBy: userId, count: result.rowCount });

    return ok(res, { cleared: true, count: result.rowCount });

  } catch (error: any) {
    logger.error('Failed to clear all initial passwords', { error: error.message });
    return serverError(res, 'The initial passwords could not be cleared.');
  }
});

export default router;

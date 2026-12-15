/**
 * Mail Search routes (D-083, D-050). Admin only.
 *
 * A search is a recorded job: Helios finds the copies of a named message in
 * every active mailbox and stores their headers (never bodies). The admin then
 * moves chosen copies of that job to Trash, or back. Every search, removal and
 * restore is written to the audit log first; if that fails, nothing happens.
 * The business rules live in services/mail-search.service.ts.
 */
import { requirePermission } from '../middleware/require-permission.js';
import express from 'express';
import { requireAuth } from '../middleware/auth.js';
import { mailSearchService, MailSearchError, type Actor } from '../services/mail-search.service.js';

const router = express.Router();

/**
 * @openapi
 * tags:
 *   - name: Mail Search
 *     description: Find a named message in every mailbox and move copies to Trash or back (admin only)
 */

function actorOf(req: express.Request): Actor {
  return {
    userId: req.user?.userId,
    email: req.user?.email,
    ip: req.ip,
    userAgent: req.get('user-agent') || undefined,
  };
}

const HTTP: Record<MailSearchError['code'], number> = {
  invalid: 400,
  not_connected: 409,
  scope_not_granted: 409,
  not_found: 404,
  audit_failed: 503,
};

function fail(res: express.Response, error: unknown, fallback: string) {
  if (error instanceof MailSearchError) {
    return res.status(HTTP[error.code]).json({ success: false, code: error.code, error: error.message });
  }
  return res.status(500).json({ success: false, error: fallback });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function matchIdsOf(body: any): string[] {
  const ids = Array.isArray(body?.matchIds) ? body.matchIds : [];
  return ids.filter((x: unknown) => typeof x === 'string' && UUID_RE.test(x)).slice(0, 1000);
}

/**
 * @openapi
 * /api/v1/email-security/status:
 *   get:
 *     summary: Whether Mail Search can run
 *     description: Google connected, and whether the opt-in mail permission (gmail.modify) is granted.
 *     tags: [Mail Search]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Status
 */
router.get('/status', requirePermission('mail_messages:read'), async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user!.organizationId;
    return res.json({ success: true, data: await mailSearchService.status(organizationId) });
  } catch (error) {
    return fail(res, error, 'Could not check Mail Search.');
  }
});

/**
 * @openapi
 * /api/v1/email-security/searches:
 *   get:
 *     summary: Recent searches
 *     tags: [Mail Search]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: The most recent searches, newest first
 *   post:
 *     summary: Search every mailbox for a named message
 *     description: Records the search, then lists the copies found (headers only).
 *     tags: [Mail Search]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [searchBy, value]
 *             properties:
 *               searchBy: { type: string, enum: [sender, subject, messageId] }
 *               value: { type: string }
 *               dateFrom: { type: string, format: date }
 *               dateTo: { type: string, format: date }
 *     responses:
 *       200:
 *         description: The search and the copies it found
 *       400:
 *         description: The search is not valid
 *       409:
 *         description: Google is not connected, or the Mail Search permission is not granted
 */
router.get('/searches', requirePermission('mail_messages:read'), async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user!.organizationId;
    return res.json({ success: true, data: { searches: await mailSearchService.list(organizationId) } });
  } catch (error) {
    return fail(res, error, 'Could not load recent searches.');
  }
});

router.post('/searches', requirePermission('mail_messages:read'), async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user!.organizationId;
    const { searchBy, value, dateFrom, dateTo } = req.body || {};
    const data = await mailSearchService.search(organizationId, actorOf(req), { searchBy, value, dateFrom, dateTo });
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error, 'The search could not be run.');
  }
});

/**
 * @openapi
 * /api/v1/email-security/searches/{id}:
 *   get:
 *     summary: One search and the copies it found
 *     tags: [Mail Search]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: The search and its copies
 *       404:
 *         description: Not found
 */
router.get('/searches/:id', requirePermission('mail_messages:read'), async (req: express.Request, res: express.Response) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ success: false, error: 'That search was not found.' });
    const organizationId = req.user!.organizationId;
    return res.json({ success: true, data: await mailSearchService.get(organizationId, req.params.id) });
  } catch (error) {
    return fail(res, error, 'Could not load the search.');
  }
});

/**
 * @openapi
 * /api/v1/email-security/searches/{id}/trash:
 *   post:
 *     summary: Move chosen copies to Trash
 *     description: Only copies this search found. Gmail keeps them in Trash for 30 days. Recorded in the audit log first.
 *     tags: [Mail Search]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [matchIds, reason]
 *             properties:
 *               matchIds: { type: array, items: { type: string, format: uuid } }
 *               reason: { type: string }
 *     responses:
 *       200:
 *         description: How many copies moved, and any that could not be
 * /api/v1/email-security/searches/{id}/restore:
 *   post:
 *     summary: Move chosen copies back out of Trash
 *     tags: [Mail Search]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: How many copies moved back
 */
router.post('/searches/:id/trash', requirePermission('mail_messages:delete'), async (req: express.Request, res: express.Response) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ success: false, error: 'That search was not found.' });
    const organizationId = req.user!.organizationId;
    const data = await mailSearchService.trash(organizationId, actorOf(req), req.params.id, matchIdsOf(req.body), req.body?.reason);
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error, 'The copies could not be moved to Trash.');
  }
});

router.post('/searches/:id/restore', requirePermission('mail_messages:delete'), async (req: express.Request, res: express.Response) => {
  try {
    if (!UUID_RE.test(req.params.id)) return res.status(404).json({ success: false, error: 'That search was not found.' });
    const organizationId = req.user!.organizationId;
    const data = await mailSearchService.restore(organizationId, actorOf(req), req.params.id, matchIdsOf(req.body), req.body?.reason);
    return res.json({ success: true, data });
  } catch (error) {
    return fail(res, error, 'The copies could not be moved back.');
  }
});

export default router;

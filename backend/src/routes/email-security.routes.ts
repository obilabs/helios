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
import { mailSearchService, MailSearchError } from '../services/mail-search.service.js';
import { fail as failWith, listReply, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { orgOf, refuseBadId } from '../lib/signature-replies.js';
import { logger } from '../utils/logger.js';
import { mailSearchActor as actorOf } from '../lib/request-actor.js';
import { refuseRetiredNames, retiredValueCheck } from '../lib/retired-names.js';

/*
 * Replies are core's shapes (lib/api-reply.ts):
 *
 *   200 { data }                 the status, a search and its copies, a move result
 *   200 { data, next_cursor }    the searches, newest first (25 a page unless `limit` says otherwise)
 *   400 invalid_request          `limit` outside 1 to 500, or a cursor this server did not issue
 *   400 invalid_id               the search id in the path is not a UUID
 *   400 invalid                  the search or move was not allowed as asked (the service's reason)
 *   404 not_found                no such search
 *   409 not_connected, scope_not_granted
 *   503 audit_failed             the action could not be recorded first, so it was not done
 *   500 internal_error           fixed text; never what the database or Google said
 */

const router = express.Router();

const refuseOldSearchNames = refuseRetiredNames({ searchBy: 'search_by', dateFrom: 'date_from', dateTo: 'date_to' });
/** The old value of `search_by`. */
const refusedOldSearchBy = retiredValueCheck({ messageId: 'message_id' });
const refuseOldMoveNames = refuseRetiredNames({ matchIds: 'match_ids' });

/**
 * @openapi
 * tags:
 *   - name: Mail Search
 *     description: Find a named message in every mailbox and move copies to Trash or back (admin only)
 */

const HTTP: Record<MailSearchError['code'], number> = {
  invalid: 400,
  not_connected: 409,
  scope_not_granted: 409,
  not_found: 404,
  audit_failed: 503,
};

function fail(req: express.Request, res: express.Response, error: unknown, fallback: string) {
  if (error instanceof MailSearchError) {
    // The service's own words for people, with its code.
    return failWith(res, HTTP[error.code], error.code, error.message);
  }
  logger.error(fallback, orgOf(req));
  return serverError(res, fallback);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function matchIdsOf(body: any): string[] {
  const ids = Array.isArray(body?.match_ids) ? body.match_ids : [];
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
    return ok(res, await mailSearchService.status(organizationId));
  } catch (error) {
    return fail(req, res, error, 'Could not check Mail Search.');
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
 *             required: [search_by, value]
 *             properties:
 *               search_by: { type: string, enum: [sender, subject, message_id] }
 *               value: { type: string }
 *               date_from: { type: string, format: date }
 *               date_to: { type: string, format: date }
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
    const q = readListQuery(req, res, 25);
    if (!q) return;
    const organizationId = req.user!.organizationId;
    return listReply(res, await mailSearchService.list(organizationId, { limit: q.limit + 1, offset: q.offset }), q);
  } catch (error) {
    return fail(req, res, error, 'Could not load recent searches.');
  }
});

router.post('/searches', requirePermission('mail_messages:read'), refuseOldSearchNames, async (req: express.Request, res: express.Response) => {
  try {
    const organizationId = req.user!.organizationId;
    const { search_by: searchBy, value, date_from: dateFrom, date_to: dateTo } = req.body || {};
    if (refusedOldSearchBy(res, searchBy)) return;
    const data = await mailSearchService.search(organizationId, actorOf(req), { searchBy, value, dateFrom, dateTo });
    return ok(res, data);
  } catch (error) {
    return fail(req, res, error, 'The search could not be run.');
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
    if (refuseBadId(res, req.params.id, 'search')) return;
    const organizationId = req.user!.organizationId;
    return ok(res, await mailSearchService.get(organizationId, req.params.id));
  } catch (error) {
    return fail(req, res, error, 'Could not load the search.');
  }
});

/**
 * @openapi
 * /api/v1/email-security/searches/{id}/trash:
 *   post:
 *     operationId: trash_email_security_search_copies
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
 *             required: [match_ids, reason]
 *             properties:
 *               match_ids: { type: array, items: { type: string, format: uuid } }
 *               reason: { type: string }
 *     responses:
 *       200:
 *         description: How many copies moved, and any that could not be
 * /api/v1/email-security/searches/{id}/restore:
 *   post:
 *     operationId: restore_email_security_search_copies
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
router.post('/searches/:id/trash', requirePermission('mail_messages:delete'), refuseOldMoveNames, async (req: express.Request, res: express.Response) => {
  try {
    if (refuseBadId(res, req.params.id, 'search')) return;
    const organizationId = req.user!.organizationId;
    const data = await mailSearchService.trash(organizationId, actorOf(req), req.params.id, matchIdsOf(req.body), req.body?.reason);
    return ok(res, data);
  } catch (error) {
    return fail(req, res, error, 'The copies could not be moved to Trash.');
  }
});

router.post('/searches/:id/restore', requirePermission('mail_messages:delete'), refuseOldMoveNames, async (req: express.Request, res: express.Response) => {
  try {
    if (refuseBadId(res, req.params.id, 'search')) return;
    const organizationId = req.user!.organizationId;
    const data = await mailSearchService.restore(organizationId, actorOf(req), req.params.id, matchIdsOf(req.body), req.body?.reason);
    return ok(res, data);
  } catch (error) {
    return fail(req, res, error, 'The copies could not be moved back.');
  }
});

export default router;

/**
 * Deleted people: the one place Helios shows them. Restoring one is
 * PATCH /organization/users/:person_id/restore, as before.
 *
 * Reading them needs `admin:full`. Erasing someone and putting them on hold
 * are an owner's.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { db } from '../database/connection.js';
import { authenticateToken } from '../middleware/auth.js';
import { requirePermission } from '../middleware/require-permission.js';
import { guardTarget, holdsOwner } from '../lib/account-guard.js';
import { badRequest, fail, listReply, noContent, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { AUDIT_ENTRY_COLUMNS, auditEntry } from '../lib/audit-entry.js';
import { AUDIT_REFUSAL, beginAudit } from '../lib/audited-change.js';
import { heliosIdOnly } from '../lib/person-id-param.js';
import { forgetNotices, noticesFor } from '../lib/person-notices.js';
import { safeErrorFields } from '../lib/safe-error-fields.js';
import { forgetRequestAccess } from '../lib/session-gate.js';
import { deletionSent, isRunning } from '../lib/unfinished-offboardings.js';
import { removeErasedFiles } from '../services/erased-files.service.js';
import { cacheService } from '../services/cache.service.js';
import { logger } from '../utils/logger.js';

const router = Router();
router.use(authenticateToken);

interface LinkedAccount { source: 'google_workspace' | 'microsoft_365'; email: string | null; state: string; last_seen_at: string | null }

/** Someone deleted and not erased, with who did it, a hold, and the accounts linked to them. */
const DELETED_SQL = `
  SELECT p.id, p.person_type, p.first_name, p.last_name, p.email, p.deleted_at, p.deleted_reason,
         (SELECT person_display_name(by_person) FROM accounts a JOIN people by_person ON by_person.id = a.person_id WHERE a.id = p.deleted_by) AS deleted_by_name,
         (SELECT jsonb_build_object('reason', h.reason, 'held_at', h.held_at,
                                    'held_by_name', (SELECT person_display_name(by_person) FROM accounts a JOIN people by_person ON by_person.id = a.person_id WHERE a.id = h.held_by))
            FROM helios_person_holds h WHERE h.person_id = p.id) AS hold,
         COALESCE((SELECT jsonb_agg(jsonb_build_object('source', pa.source, 'email', pa.email, 'state', pa.platform_state, 'last_seen_at', pa.last_synced_at)
                                    ORDER BY pa.source, pa.created_at)
                     FROM platform_accounts pa WHERE pa.person_id = p.id), '[]'::jsonb) AS linked_accounts
    FROM people p
   WHERE p.organization_id = $1 AND p.deleted_at IS NOT NULL AND p.erased_at IS NULL`;

/** What an admin types to erase this person: their address, or their name when they have none. */
const confirmWith = (p: { email: string | null; first_name: string | null; last_name: string | null }): string =>
  p.email ?? ([p.first_name, p.last_name].filter(Boolean).join(' ') || 'erase');

const PLATFORM = { google_workspace: 'Google Workspace', microsoft_365: 'Microsoft 365' } as const;

/** The accounts Helios does not know to be deleted at Google or Microsoft. */
const stillThere = (accounts: LinkedAccount[]): LinkedAccount[] => accounts.filter((a) => a.state !== 'deleted');

async function deletedPerson(req: Request): Promise<any | null> {
  return (await db.query(`${DELETED_SQL} AND p.id = $2`, [req.user?.organizationId, req.params['person_id']])).rows[0] ?? null;
}

async function ownerOnly(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (await holdsOwner(req.user?.userId ?? null)) return next();
    fail(res, 403, 'owner_only', 'Only an owner can do this.');
  } catch (error) {
    logger.error('Could not check whether the caller is an owner', safeErrorFields(error));
    serverError(res);
  }
}

/**
 * @openapi
 * /organization/deleted-people:
 *   get:
 *     summary: List deleted people
 *     description: >
 *       People who were deleted and not erased, the last one deleted first, with who deleted them, a hold
 *       (`hold`, or null) and the Google Workspace and Microsoft 365 accounts linked to them (`linked_accounts`,
 *       in the state Helios saw last). Needs admin:full.
 *     tags: [Deleted people]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: query, name: search, schema: { type: string }, description: Part of a name or an address }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 500 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "`{ data: DeletedPerson[], next_cursor }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('admin:full'), async (req: Request, res: Response) => {
  const q = readListQuery(req, res);
  if (!q) return;
  const given: unknown = req.query['search'] ?? '';
  if (typeof given !== 'string') return badRequest(res, 'search must be given once, as text');
  const search = given.trim();
  try {
    const like = search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const r = await db.query(
      `${DELETED_SQL}
         AND ($2::text IS NULL OR concat_ws(' ', p.first_name, p.last_name) ILIKE $2 OR p.preferred_name ILIKE $2 OR p.email ILIKE $2
              OR EXISTS (SELECT 1 FROM platform_accounts pa WHERE pa.person_id = p.id AND pa.email ILIKE $2))
       ORDER BY p.deleted_at DESC, p.id LIMIT $3 OFFSET $4`,
      [req.user?.organizationId, like, q.limit + 1, q.offset],
    );
    return listReply(res, r.rows, q);
  } catch (error) {
    logger.error('Failed to list deleted people', safeErrorFields(error));
    return serverError(res, 'Failed to list deleted people');
  }
});

/**
 * @openapi
 * /organization/deleted-people/{person_id}:
 *   get:
 *     summary: Get a deleted person
 *     description: >
 *       What Helios holds about them, `notices` of the last change, and what an erase needs (`erase`): whether the caller
 *       may (`allowed`: an owner), the text to type (`confirm_with`), and `accounts_left`, the linked accounts Helios does not know to be deleted at
 *       Google or Microsoft. Needs admin:full.
 *     tags: [Deleted people]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: person_id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: "`{ data: DeletedPersonDetails }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: Nobody with this id is deleted
 */
router.get('/:person_id', requirePermission('admin:full'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const person = await deletedPerson(req);
    if (!person) return notFound(res, 'Deleted person not found');
    const more = (await db.query(
      `SELECT pd.preferred_name, pd.job_title_name, pd.department, pd.location, pd.employment_type_name, pd.work_phone, pd.mobile_phone,
              pd.employee_id, pd.start_date::text, pd.end_date::text, pd.created_at,
              (SELECT person_display_name(m) FROM people m WHERE m.id = pd.reports_to_id) AS manager_name,
              (SELECT max(s.taken_at) FROM user_google_snapshots s WHERE s.user_id = pd.id) AS last_snapshot_at,
              (SELECT count(*)::int FROM user_media m WHERE m.user_id = pd.id) AS recordings
         FROM person_directory pd WHERE pd.id = $1`,
      [person.id],
    )).rows[0];
    return ok(res, {
      ...person, ...more,
      notices: noticesFor(req.user!.organizationId!, person.id),
      erase: { allowed: await holdsOwner(req.user?.userId ?? null), confirm_with: confirmWith(person), accounts_left: stillThere(person.linked_accounts) },
    });
  } catch (error) {
    logger.error('Failed to read a deleted person', safeErrorFields(error));
    return serverError(res, 'Failed to read this person');
  }
});

/**
 * @openapi
 * /organization/deleted-people/{person_id}/logs:
 *   get:
 *     summary: List the audit entries of a deleted person
 *     description: Core audit log items of what was done to them and what they did, newest first. Needs admin:full.
 *     tags: [Deleted people]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: person_id, required: true, schema: { type: string, format: uuid } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 500 } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "`{ data: AuditLog[], next_cursor }`"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: Nobody with this id is deleted
 */
router.get('/:person_id/logs', requirePermission('admin:full'), heliosIdOnly, async (req: Request, res: Response) => {
  const q = readListQuery(req, res);
  if (!q) return;
  try {
    const person = await deletedPerson(req);
    if (!person) return notFound(res, 'Deleted person not found');
    const r = await db.query(
      `SELECT ${AUDIT_ENTRY_COLUMNS} FROM helios_audit_entries al
        WHERE al.organization_id = $1
          AND (al.target_id = $2::text OR al.actor_id = $2::uuid OR al.actor_id = (SELECT id FROM accounts WHERE person_id = $2::uuid))
        ORDER BY al.chain_seq DESC LIMIT $3 OFFSET $4`,
      [req.user?.organizationId, person.id, q.limit + 1, q.offset],
    );
    return listReply(res, r.rows.map(auditEntry), q);
  } catch (error) {
    logger.error('Failed to read the log of a deleted person', safeErrorFields(error));
    return serverError(res, 'Failed to read the log of this person');
  }
});

/**
 * @openapi
 * /organization/deleted-people/{person_id}/hold:
 *   put:
 *     summary: Keep a deleted person
 *     description: Puts them on hold, with a reason. Someone on hold cannot be erased; they can be restored. An owner's.
 *     tags: [Deleted people]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: person_id, required: true, schema: { type: string, format: uuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, maxLength: 500 } } }
 *     responses:
 *       200:
 *         description: "`{ data: DeletedPerson }`"
 *       400:
 *         description: No reason, or one longer than 500 characters
 *       404:
 *         description: Nobody with this id is deleted
 *   delete:
 *     summary: Take the hold off a deleted person
 *     description: They can be erased again. An owner's.
 *     tags: [Deleted people]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: person_id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       204:
 *         description: The hold is off
 *       404:
 *         description: Nobody with this id is deleted and on hold
 */
router.put('/:person_id/hold', requirePermission('admin:full'), ownerOnly, guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 500) return badRequest(res, 'Say why this person is kept, in at most 500 characters.');
  try {
    const before = await deletedPerson(req);
    if (!before) return notFound(res, 'Deleted person not found');
    const audit = await beginAudit(req, {
      action: 'person.hold', targetType: 'person', targetId: before.id, targetIdentifier: confirmWith(before), changesBefore: { reason: before.hold?.reason ?? null },
    });
    if (!audit) return serverError(res, AUDIT_REFUSAL);
    // Waits for an erase that is running, and then finds nobody.
    const r = await db.query(
      `WITH person AS (SELECT id, organization_id FROM people
                        WHERE id = $1 AND organization_id = $2 AND deleted_at IS NOT NULL AND erased_at IS NULL FOR UPDATE)
       INSERT INTO helios_person_holds (person_id, organization_id, reason, held_by) SELECT id, organization_id, $3, $4 FROM person
       ON CONFLICT (person_id) DO UPDATE SET reason = EXCLUDED.reason, held_by = EXCLUDED.held_by, held_at = now()`,
      [before.id, req.user?.organizationId, reason, req.user?.userId],
    );
    await audit.done(r.rowCount ? 'success' : 'failure', { changesAfter: { reason } });
    const after = r.rowCount ? await deletedPerson(req) : null;
    return after ? ok(res, after) : notFound(res, 'Deleted person not found');
  } catch (error) {
    logger.error('Failed to put a person on hold', safeErrorFields(error));
    return serverError(res, 'The hold was not saved.');
  }
});

router.delete('/:person_id/hold', requirePermission('admin:full'), ownerOnly, guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  try {
    const before = await deletedPerson(req);
    if (!before?.hold) return notFound(res, 'This person is not on hold');
    const audit = await beginAudit(req, {
      action: 'person.hold.release', targetType: 'person', targetId: before.id, targetIdentifier: confirmWith(before), changesBefore: { reason: before.hold.reason },
    });
    if (!audit) return serverError(res, AUDIT_REFUSAL);
    await db.query('DELETE FROM helios_person_holds WHERE person_id = $1 AND organization_id = $2', [before.id, req.user?.organizationId]);
    await audit.done('success');
    return noContent(res);
  } catch (error) {
    logger.error('Failed to take a hold off a person', safeErrorFields(error));
    return serverError(res, 'The hold was not taken off.');
  }
});

/** What helios_erase_person() refuses, by the name of the rule. */
const REFUSED: Record<string, [string, string]> = {
  helios_erase_not_deleted: ['not_deleted', 'This person is no longer deleted. Nothing was erased.'],
  helios_erase_on_hold: ['on_hold', 'This person is on hold. Take the hold off first. Nothing was erased.'],
  helios_erase_action_running: ['action_running', 'A scheduled action for this person is being carried out. Nothing was erased. Try again when it has finished.'],
};

/**
 * @openapi
 * /organization/deleted-people/{person_id}/erase:
 *   post:
 *     summary: Erase a deleted person permanently
 *     description: >
 *       Removes what Helios holds about them. It cannot be undone. An empty record stays, so counts and history stay
 *       right, and their audit entries read "Deleted user". Nothing is changed at Google or Microsoft: when a linked
 *       account is not known to be deleted there, the answer is 409 `linked_accounts_left` until the request says
 *       `linked_accounts: "leave"`. An account that is still there comes back into Helios as a new person with the
 *       next sync. All or nothing. An owner's.
 *     tags: [Deleted people]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - { in: path, name: person_id, required: true, schema: { type: string, format: uuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [confirm]
 *             properties:
 *               confirm: { type: string, description: The person's address, or their name when they have none (`erase.confirm_with` of the details) }
 *               linked_accounts: { type: string, enum: [leave] }
 *     responses:
 *       200:
 *         description: "`{ data: { id, erased_at, files_left } }`; `files_left` counts recordings storage has not removed yet (tried again later)"
 *       400:
 *         description: The confirmation does not match
 *       404:
 *         description: Nobody with this id is deleted
 *       409:
 *         description: "`linked_accounts_left`, `on_hold`, `action_running` or `not_deleted`"
 */
router.post('/:person_id/erase', requirePermission('admin:full'), ownerOnly, guardTarget('person_id'), heliosIdOnly, async (req: Request, res: Response) => {
  const organizationId = req.user!.organizationId!;
  const { confirm, linked_accounts: linkedAccounts } = req.body ?? {};
  if (linkedAccounts !== undefined && linkedAccounts !== 'leave') return badRequest(res, 'linked_accounts must be "leave"');
  try {
    const person = await deletedPerson(req);
    if (!person) return notFound(res, 'Deleted person not found');
    if (typeof confirm !== 'string' || confirm.trim().toLowerCase() !== confirmWith(person).trim().toLowerCase()) {
      return fail(res, 400, 'confirmation_needed', 'Type the address of the person exactly, or their name when they have no address. Nothing was erased.');
    }
    if (isRunning(person.id) || deletionSent(person.id)) return fail(res, 409, ...REFUSED['helios_erase_action_running']!);
    const left = stillThere(person.linked_accounts);
    if (left.length && linkedAccounts !== 'leave') {
      return fail(res, 409, 'linked_accounts_left',
        `Helios does not know their account to be deleted at ${[...new Set(left.map((a) => PLATFORM[a.source]))].join(' and ')}. Erasing them in Helios does not delete it there, and the next sync adds an account that is still there as a new person. Nothing was erased.`,
        { accounts_left: left });
    }
    // Core records the erase itself (person.erase), in the same transaction.
    const audit = await beginAudit(req, {
      action: 'person.erase', targetType: 'person', targetId: person.id, targetIdentifier: person.id,
      changesBefore: { accounts_left: left.map((a) => a.source) },
    });
    if (!audit) return serverError(res, AUDIT_REFUSAL);
    try {
      await db.query('SELECT helios_erase_person($1, $2)', [person.id, req.user?.userId]);
    } catch (error) {
      const refused = REFUSED[(error as { constraint?: string }).constraint ?? ''];
      await audit.done('failure', { errorMessage: refused?.[1] ?? 'Nothing was erased.' });
      if (refused) return fail(res, 409, ...refused);
      throw error;
    }
    // Everything below is after the erase: none of it can undo it.
    forgetNotices(organizationId, person.id);
    forgetRequestAccess(person.id);
    cacheService.invalidateDirectory(organizationId).catch((): void => undefined);
    await removeErasedFiles(person.id).catch((error: unknown) => logger.warn('Could not remove files after an erase; tried again later', safeErrorFields(error)));
    const after = (await db.query(
      'SELECT erased_at, (SELECT count(*)::int FROM helios_erased_files WHERE person_id = $1) AS files_left FROM people WHERE id = $1', [person.id],
    )).rows[0];
    return ok(res, { id: person.id, erased_at: after.erased_at, files_left: after.files_left });
  } catch (error) {
    logger.error('Failed to erase a person', safeErrorFields(error));
    return serverError(res, 'Helios could not finish. Reload the list to see whether the person is still there.');
  }
});

export default router;

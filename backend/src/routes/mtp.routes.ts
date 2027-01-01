import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import {
  authenticateMtpPairing,
  requirePairedMtpKey,
  requireActorAssertion,
} from '../middleware/mtp-auth.js';
import { mtpPairingService } from '../services/mtp-pairing.service.js';
import { mtpPollService } from '../services/mtp-poll.service.js';
import { googleWorkspaceService } from '../services/google-workspace.service.js';
import { PartlyDoneError, userOffboardingService } from '../services/user-offboarding.service.js';
import { checkProxyTargets, decideTarget, peopleNamed, proxyActor } from '../lib/account-guard.js';
import { accountNamed } from '../lib/mailbox-account.js';
import { finishDeletion, followTransfer, TRANSFER_LIST_MS } from '../lib/offboarding-keeps-data.js';
import { beginRun, type OffboardingRun } from '../lib/unfinished-offboardings.js';
import { mayHaveSession } from '../lib/session-gate.js';
import { securityAudit, AuditActions } from '../services/security-audit.service.js';
import {
  MTP_API_VERSION,
  MTP_CAPABILITIES,
  MTP_POLL_ENDPOINT,
  mtpHandshakeResponseSchema,
  mtpPollResponseSchema,
  mtpOffboardRequestSchema,
  mtpOffboardResponseSchema,
  mtpRevokeResponseSchema,
} from '../types/mtp-contract.js';

/**
 * Helios MTP surface — /api/v1/mtp/* (OpenSpec: mtp-integration)
 *
 * Consumed by the MTP's HeliosAdapter (platform change `mtp-helios-adapter`).
 * Auth on every endpoint is a `helios-mtp-pairing` bearer key; the pairing
 * gates live in middleware/mtp-auth.ts and the atomic single-use bind lives
 * in services/mtp-pairing.service.ts (design D2).
 *
 * Endpoints:
 *   POST /handshake  complete the one-time bind; returns org + scopes +
 *                    server capabilities (seam-review g18)
 *   GET  /poll       header-free read; directory/security aggregate (D3)
 *   POST /actions/offboard-user  scoped + actor-asserted Workspace offboard (D5)
 *   POST /revoke     MSP self-revocation of the presenting pairing; actor-
 *                    asserted + audited; ends MSP access ONLY, never a
 *                    Workspace user (D5/g12, `mtp-revoke-cascade`)
 *
 * Response payloads are `.parse()`d through the frozen Zod contract shapes
 * (types/mtp-contract.ts) so drift fails loudly here, not in the MTP.
 */

const router = Router();

// Every MTP endpoint authenticates the pairing bearer.
router.use(authenticateMtpPairing);

/**
 * POST /api/v1/mtp/handshake
 *
 * First call on an unbound key inside its 15-minute window atomically and
 * permanently binds the key (paired_at / paired_from_ip / paired_user_agent).
 * Refusals: 409 already_paired, 410 window_closed, 403 revoked, 401 invalid.
 */
router.post('/handshake', async (req: Request, res: Response): Promise<void> => {
  try {
    const pairing = req.mtpPairing!;

    const result = await mtpPairingService.completeHandshake(pairing.keyHash, {
      ip: req.ip || req.socket.remoteAddress || null,
      userAgent: (req.headers['user-agent'] as string) || null,
    });

    if (!result.ok || !result.pairing) {
      switch (result.kind) {
        case 'already_paired':
          res.status(409).json({
            success: false,
            kind: 'already_paired',
            error: 'Pairing key already bound',
            message:
              'This pairing key has already been bound. Issue a new key to pair another MTP.',
          });
          return;
        case 'window_closed':
          res.status(410).json({
            success: false,
            kind: 'window_closed',
            error: 'Pairing window closed',
            message:
              'The 15-minute pairing window has expired. Ask the organization to issue a new key.',
          });
          return;
        case 'revoked':
          res.status(403).json({
            success: false,
            kind: 'revoked',
            revoked: true,
            revoked_at: result.revokedAt ?? null,
            error: 'MSP access revoked',
            message: 'This MTP pairing has been revoked by the organization',
          });
          return;
        default:
          res.status(401).json({
            success: false,
            kind: 'invalid_key',
            error: 'Invalid pairing key',
            message: 'The provided pairing key is not recognized',
          });
          return;
      }
    }

    const orgResult = await db.query(
      'SELECT id, name, created_at FROM organizations WHERE id = $1',
      [result.pairing.organizationId]
    );

    if (orgResult.rows.length === 0) {
      // Should be impossible (FK), but never bind-and-500 silently.
      logger.error('MTP handshake bound a key for a missing organization', {
        keyId: result.pairing.id,
        organizationId: result.pairing.organizationId,
      });
      res.status(500).json({
        success: false,
        error: 'Organization not found',
        message: 'Pairing bound but the organization record could not be loaded',
      });
      return;
    }

    const org = orgResult.rows[0];

    const payload = mtpHandshakeResponseSchema.parse({
      organization: {
        id: org.id,
        name: org.name,
        created_at: new Date(org.created_at).toISOString(),
      },
      pairing: {
        id: result.pairing.id,
        display_name: result.pairing.name,
        scopes: result.pairing.scopes,
      },
      server: {
        api_version: MTP_API_VERSION,
        capabilities: [...MTP_CAPABILITIES],
        poll_endpoint: MTP_POLL_ENDPOINT,
      },
    });

    res.status(200).json(payload);
  } catch (error: any) {
    logger.error('MTP handshake failed', {
      error: error.message,
      stack: error.stack,
    });
    res.status(500).json({
      success: false,
      error: 'Handshake failed',
      message: 'An error occurred while completing the handshake',
    });
  }
});

/**
 * GET /api/v1/mtp/poll
 *
 * Header-free read (no actor assertion — reads never require it, per spec).
 * Requires an already-bound, non-revoked pairing. Returns the Helios-native
 * directory/security aggregate (design D3): user/group counts,
 * suspended/at-risk accounts, security-event counts, GW sync freshness.
 */
router.get(
  '/poll',
  requirePairedMtpKey,
  async (req: Request, res: Response): Promise<void> => {
    try {
      const pairing = req.mtpPairing!;

      const aggregate = await mtpPollService.getDirectorySecurityAggregate(
        pairing.organizationId
      );

      const payload = mtpPollResponseSchema.parse({
        organization_id: pairing.organizationId,
        polled_at: new Date().toISOString(),
        ...aggregate,
      });

      // Track usage (async, don't block the poll)
      db.query('UPDATE api_keys SET last_used_at = NOW() WHERE id = $1', [
        pairing.id,
      ]).catch((error) => {
        logger.error('Failed to update MTP pairing last_used_at', {
          keyId: pairing.id,
          error: error.message,
        });
      });

      res.status(200).json(payload);
    } catch (error: any) {
      logger.error('MTP poll failed', {
        error: error.message,
        stack: error.stack,
      });
      res.status(500).json({
        success: false,
        error: 'Poll failed',
        message: 'An error occurred while building the poll aggregate',
      });
    }
  }
);

/** How long after a request came in it still waits for a Drive transfer. MTP stops waiting for the reply after 30 seconds. */
const TRANSFER_WAIT_MS = 18_000;

/**
 * Why the person who made the pairing may not offboard anyone of `names`, or
 * null. A pairing nobody made may offboard no one Helios knows.
 */
async function offboardRefused(
  pairing: { id: string; organizationId: string }, names: string[],
): Promise<{ code: string; message: string } | null> {
  const actor = await proxyActor(undefined, pairing.id);
  const people = actor ? await peopleNamed(actor, names) : [];
  const decision = !actor ? await checkProxyTargets(null, pairing.organizationId, names)
    : people.length > 0 ? decideTarget(people, { removesAccess: true }) : { ok: true };
  if (decision.ok) return null;
  // Someone who may not sign in may change nobody, so nor may the pairing they made.
  const maker = actor ? (await db.query(
    `SELECT a.status AS account_status, p.deleted_at AS person_deleted_at FROM accounts a JOIN people p ON p.id = a.person_id WHERE a.id = $1`, [actor],
  )).rows[0] : null;
  if (actor && !mayHaveSession(maker)) {
    return { code: decision.code!, message: 'The administrator who made this pairing is suspended or no longer in Helios, so the pairing cannot offboard people in Helios any more. Make a new pairing in Helios.' };
  }
  return { code: decision.code!, message: `Helios does not let this pairing offboard this person: ${decision.error}` };
}

/**
 * POST /api/v1/mtp/actions/offboard-user
 *
 * The one destructive write Helios exposes to the MTP (OpenSpec mtp-integration
 * task group 3, seam-review g11). Suspends / (optionally transfers Drive then)
 * deletes a real Google Workspace account.
 *
 * Gates (in middleware order):
 *   requirePairedMtpKey      — bound, non-revoked pairing
 *   requirePermission        — the pairing was granted `people:offboard`
 *                              (issued separately from mtp:read) → else 403
 *   requireActorAssertion    — X-Actor-Email / X-Actor-Name present → else 400
 *
 * Design D5 — this action is INDEPENDENT of pairing revocation. Revoking the
 * MSP's access (api-keys route) never calls this; offboarding a user never
 * revokes the pairing. The two are deliberately decoupled to prevent a
 * "revoke access → mass-suspend real accounts" coupling.
 *
 * Org-scoping — the target is resolved ONLY within the pairing's organization
 * (`gw_synced_users WHERE organization_id = <pairing org>`); an MSP tech can
 * never reach a user in another organization.
 *
 * Same rules as an offboarding in Helios: the target rule is asked first, as
 * the person who made the pairing (403 `target_refused`), and with a Drive
 * transfer the account is deleted only when Google confirms the transfer. If
 * it does not within TRANSFER_WAIT_MS, or the transfer failed, or another one
 * from the account is unfinished, the account is suspended and the reply is 502
 * `drive_transfer_failed`, whose message says so: a 200 to `delete` means
 * deleted. What was settled at the start is asked again right before the change.
 *
 * Every outcome (success, blocked, failure) is written to the append-only
 * security audit with the asserted MSP technician as the actor (task 3.4).
 */
router.post(
  '/actions/offboard-user',
  requirePairedMtpKey,
  requirePermission('people:offboard', { from: 'mtp_pairing' }),
  requireActorAssertion,
  async (req: Request, res: Response): Promise<void> => {
    const pairing = req.mtpPairing!;
    const actor = req.mtpActor!;
    const orgId = pairing.organizationId;
    const waitUntil = Date.now() + TRANSFER_WAIT_MS;
    const actorIp = req.ip || req.socket.remoteAddress || undefined;
    const actorUserAgent = (req.headers['user-agent'] as string) || undefined;

    const parsed = mtpOffboardRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        kind: 'invalid_request',
        error: 'Invalid offboard request',
        message: parsed.error.issues.map((e) => e.message).join('; '),
      });
      return;
    }
    const { user_email, action, transfer_drive_to } = parsed.data;
    const auditAction =
      action === 'delete' ? AuditActions.PERSON_DELETE : AuditActions.ACCOUNT_SUSPEND;

    // Common audit envelope for this request.
    const audit = (
      outcome: 'success' | 'failure' | 'blocked',
      extra: { errorCode?: string; errorMessage?: string; changesAfter?: Record<string, any> } = {},
    ) =>
      securityAudit.log({
        // The MSP, through its pairing key; the person it reported.
        actorType: 'provider',
        actorId: pairing.id,
        actorEmail: actor.email,
        context: { key_type: 'mtp_pairing' },
        actorIp,
        actorUserAgent,
        action: auditAction,
        actionCategory: 'admin',
        targetType: 'workspace_user',
        targetIdentifier: user_email,
        organizationId: orgId,
        outcome,
        flagged: action === 'delete',
        ...extra,
      });

    let run: OffboardingRun | undefined;
    try {
      const refuse = async (
        outcome: 'failure' | 'blocked', status: number, kind: string, error: string, message: string,
        errorCode = kind, changesAfter?: Record<string, any>,
      ) => {
        await audit(outcome, { errorCode, errorMessage: message, ...(changesAfter && { changesAfter }) });
        res.status(status).json({ success: false, kind, error, message });
      };
      const notFound = () => refuse('blocked', 404, 'user_not_found', 'User not found',
        'No Workspace user with that email in this organization');

      // Resolve the target strictly within the pairing's organization.
      const target = await db.query(
        `SELECT google_id FROM gw_synced_users WHERE organization_id = $1 AND lower(email) = lower($2)`,
        [orgId, user_email]
      );
      if (target.rows.length === 0) {
        await notFound();
        return;
      }

      // The address says who is meant. The account is the one Google has under
      // it now, and must be the one Helios has for that person.
      const live = await accountNamed(orgId, user_email, 'offboard');
      if (live.ok === false) {
        if (live.code === 'not_found') await notFound();
        else await refuse('failure', 502, 'workspace_error', 'Offboard failed', live.message, live.code);
        return;
      }
      const { account } = live;
      if (!target.rows.some((row: { google_id: string }) => row.google_id === account.id)) {
        await refuse('failure', 502, 'workspace_error', 'Offboard failed',
          'At Google this address belongs to another account than the one Helios has for it. Nothing was changed. Run a directory sync in Helios, then try again.',
          'account_mismatch');
        return;
      }

      // Asked before the first change, about everyone the account names. The
      // actor is the person who made the pairing.
      const refused = await offboardRefused(pairing, [account.id, ...live.addresses, user_email]);
      if (refused) {
        await refuse('blocked', 403, 'target_refused', 'Offboard refused', refused.message, refused.code);
        return;
      }

      // Who the account is linked to, and what is said about them from here on.
      const linked = async (): Promise<{ id: string; status: string } | undefined> => (await db.query(
        `SELECT id, status FROM person_directory WHERE organization_id = $1 AND google_workspace_id = $2 ORDER BY deleted_at NULLS FIRST LIMIT 1`,
        [orgId, account.id],
      )).rows[0];
      const person = await linked();
      run = beginRun(person?.id ?? account.id);
      const present = (status?: string) => status === 'active' || status === 'invited';
      /** Whether it still holds, for a transfer takes a while. Answers the request when it does not. */
      const overtaken = async (changesAfter: Record<string, any>): Promise<boolean> => {
        const left = transfer_drive_to ? ' The account was not changed; the transfer of its files goes on.' : ' The account was not changed.';
        const key = (await db.query('SELECT revoked_at FROM api_keys WHERE id = $1', [pairing.id])).rows[0];
        if (!key || key.revoked_at) {
          const message = `This MTP pairing has been revoked by the organization.${left}`;
          await audit('blocked', { errorCode: 'revoked', errorMessage: message, changesAfter });
          res.status(403).json({ success: false, kind: 'revoked', revoked: true, revoked_at: key?.revoked_at ?? null, error: 'MSP access revoked', message });
          return true;
        }
        const now = await linked();
        const stopped = async (why: string): Promise<true> => {
          await refuse('blocked', 403, 'target_refused', 'Offboard stopped', why + left, 'offboarding_stopped', changesAfter);
          return true;
        };
        const back = now?.status === 'deleted' && person?.status !== 'deleted' ? 'The person was removed from Helios.'
          : person && !present(person.status) && present(now?.status) ? 'The person was made active again.' : null;
        if (back) return stopped(back);
        if (now?.id !== person?.id) {
          await refuse('failure', 502, 'workspace_error', 'Offboard failed', `The account was linked to someone else in Helios meanwhile.${left}`, 'account_mismatch', changesAfter);
          return true;
        }
        const refusedNow = await offboardRefused(pairing, [account.id, ...live.addresses, user_email]);
        if (refusedNow) await refuse('blocked', 403, 'target_refused', 'Offboard refused', `${refusedNow.message.replace(/\.$/, '')}.${left}`, refusedNow.code, changesAfter);
        if (refusedNow) return true;
        // Last, with no wait from here to what the caller does next.
        return run!.stopped ? stopped(run!.stopped) : false;
      };

      // The files first. A deletion waits until Google confirms that they have
      // moved; suspending keeps them, so it waits only for Google to accept.
      let transfer: Record<string, unknown> | undefined;
      let unconfirmed: string | null = null;
      let failed: string | null = null;
      if (transfer_drive_to) {
        const receiver = await accountNamed(orgId, transfer_drive_to, 'read');
        if (receiver.ok === false) {
          await refuse('failure', 502, 'drive_transfer_failed', 'Drive transfer failed',
            `The person who gets the files could not be used, so nothing was changed: ${receiver.message}`,
            undefined, { transfer_drive_to });
          return;
        }
        if (receiver.account.id === account.id) {
          await refuse('failure', 502, 'drive_transfer_failed', 'Drive transfer failed',
            'The files were to go to the account of the person who is leaving, so nothing was changed. Choose someone else.', undefined, { transfer_drive_to });
          return;
        }
        try {
          const asked = await userOffboardingService.transferDrive(orgId, account, receiver.account.id,
            // The list of transfers has its time before `waitUntil` too.
            action === 'delete' ? waitUntil - TRANSFER_LIST_MS : 0,
            { actorType: 'provider', actorId: pairing.id, actorEmail: actor.email, context: { key_type: 'mtp_pairing' } });
          transfer = { ...asked };
          if (!asked.transfer_confirmed) {
            unconfirmed = `Google has not confirmed that the Drive transfer${asked.transfer_id ? ` (${asked.transfer_id})` : ''} is complete. ${followTransfer(asked.transfer_id)}`;
          }
        } catch (error: any) {
          if (error instanceof PartlyDoneError) {
            transfer = { ...error.details };
            unconfirmed = error.message;
          } else {
            failed = String(error.message);
          }
        }
      }

      // Whoever asked for it: a transfer that is still moving files holds the deletion back.
      let notSeen: string | undefined;
      if (action === 'delete' && !unconfirmed && !failed) {
        ({ moving: unconfirmed, notSeen } = await userOffboardingService.unfinishedTransfer(orgId, account.id, !!transfer_drive_to, [user_email, ...live.addresses], waitUntil));
      }

      // The reply has no field for what was not looked at, and its shape is fixed: the audit log says it.
      const changesAfter = {
        action, transfer_drive_to: transfer_drive_to ?? null, ...(transfer && { transfer }), ...(notSeen && { transfers_checked: false, note: notSeen }),
      };
      if (await overtaken(changesAfter)) return;

      // Not confirmed: suspended in place of deleted, which can be undone.
      const deletes = action === 'delete' && !unconfirmed && !failed;
      const result = deletes
        // It reads the account once more first: asked again after that, right before the deletion is sent.
        ? await googleWorkspaceService.deleteUser(orgId, account.id, async () => {
          if (await overtaken(changesAfter)) throw new Error('Answered already');
          run!.deletionSent = true;
        }).catch((error: unknown): null => { if (res.headersSent) return null; throw error; })
        : await googleWorkspaceService.suspendUser(orgId, account.id);
      if (!result) return;

      // Reflect the change in the local cache (best-effort; the next sync
      // reconciles authoritatively from Google).
      if (result.success) {
        await db
          .query(
            deletes
              ? 'DELETE FROM gw_synced_users WHERE organization_id = $1 AND google_id = $2'
              : `UPDATE gw_synced_users SET is_suspended = true, updated_at = NOW()
                  WHERE organization_id = $1 AND google_id = $2`,
            [orgId, account.id]
          )
          .catch((e) => logger.warn('offboard: local cache update failed', { error: e.message }));
      }

      if (failed || action === 'delete' && unconfirmed) {
        const reason = (failed ?? unconfirmed)!.replace(/\.$/, '');
        const kept = action === 'delete' ? ' and not deleted' : '';
        const done = result.success ? `The account was suspended${kept}`
          : `The account was not changed, and it could not be suspended either (${result.error})`;
        await refuse('failure', 502, 'drive_transfer_failed',
          action === 'suspend' ? 'Drive transfer failed' : result.success ? 'Account suspended, not deleted' : 'Account not deleted',
          failed ? `${done}. Its files were not transferred: ${reason}.`
            : `${done}: ${reason}. Once that is settled, ask for the deletion again without a transfer, or ${finishDeletion(user_email, false)}.`,
          failed ? undefined : 'drive_transfer_not_confirmed', { ...changesAfter, suspended: result.success, deleted: false });
        return;
      }
      if (!result.success) {
        await refuse('failure', 502, 'workspace_error', 'Offboard failed',
          result.error || 'Google Workspace rejected the offboard action', undefined, changesAfter);
        return;
      }

      await audit('success', { changesAfter });

      const payload = mtpOffboardResponseSchema.parse({
        success: true,
        action,
        user_email,
        outcome: action === 'delete' ? 'deleted' : 'suspended',
      });
      res.status(200).json(payload);
    } catch (error: any) {
      logger.error('MTP offboard-user failed', {
        error: error.message,
        stack: error.stack,
        organizationId: orgId,
        actor: actor.email,
      });
      // Best-effort audit of the unexpected failure.
      await audit('failure', { errorCode: 'internal_error', errorMessage: error.message }).catch(
        () => {}
      );
      res.status(500).json({
        success: false,
        error: 'Offboard failed',
        message: 'An error occurred while performing the offboard action',
      });
    } finally {
      run?.end();
    }
  }
);

/**
 * POST /api/v1/mtp/revoke
 *
 * The MSP severs its OWN access to this Helios install (mtp-revoke-cascade,
 * g12). The presenting pairing key selects which pairing is revoked (self-
 * revoke); `revokePairing()` sets `api_keys.revoked_at` (and revoked_by)
 * and records an `msp_access_revoked` security event — it touches ONLY the
 * pairing key + audit trail.
 *
 * D5 INVARIANT (verified): this handler NEVER imports or calls
 * googleWorkspaceService. Revoking MSP access does not suspend, delete, or
 * otherwise alter a single Google Workspace user. Offboard (above) is the only
 * path that touches Workspace, and it is a separate, explicitly-scoped action.
 *
 * NO scope gate: a bound pairing may always revoke itself (kill switch). It is
 * actor-asserted (`X-Actor-*`) + audited so the acting technician is on record.
 * Idempotent: a caller whose key is already revoked is rejected upstream by
 * authenticateMtpPairing (403 `kind:'revoked'`) and never reaches here; the
 * null branch below only covers the narrow revoke-between-auth-and-handler race.
 */
router.post(
  '/revoke',
  requirePairedMtpKey,
  requireActorAssertion,
  async (req: Request, res: Response): Promise<void> => {
    const pairing = req.mtpPairing!;
    const actor = req.mtpActor!;
    const orgId = pairing.organizationId;
    const actorIp = req.ip || req.socket.remoteAddress || undefined;
    const actorUserAgent = (req.headers['user-agent'] as string) || undefined;

    const audit = (
      outcome: 'success' | 'failure',
      extra: { errorCode?: string; errorMessage?: string; changesAfter?: Record<string, any> } = {},
    ) =>
      securityAudit.log({
        // The MSP, through its pairing key; the person it reported.
        actorType: 'provider',
        actorId: pairing.id,
        actorEmail: actor.email,
        context: { key_type: 'mtp_pairing' },
        actorIp,
        actorUserAgent,
        action: AuditActions.API_KEY_REVOKE,
        actionCategory: 'admin',
        targetType: 'mtp_pairing',
        targetId: pairing.id,
        targetIdentifier: pairing.name,
        organizationId: orgId,
        outcome,
        // A pairing revoke is a notable access change — surface it for review.
        flagged: true,
        ...extra,
      });

    try {
      // `revokedBy` is a portal-user UUID column; the MTP actor is an email, not
      // a portal user, so we leave it null and attribute the human via the
      // append-only audit log below (and the security_event metadata).
      const revoked = await mtpPairingService.revokePairing(pairing.id, orgId, {
        reason: `MSP self-revoke via MTP by ${actor.email}`,
      });

      if (!revoked) {
        // TOCTOU: the key was revoked between the auth check and here. Idempotent
        // success — the end state (access gone) already holds.
        await audit('success', { changesAfter: { already_revoked: true } });
        res.status(200).json(
          mtpRevokeResponseSchema.parse({
            success: true,
            revoked: true,
            already_revoked: true,
            revoked_at: null,
          })
        );
        return;
      }

      await audit('success', { changesAfter: { revoked_at: revoked.revokedAt.toISOString() } });
      res.status(200).json(
        mtpRevokeResponseSchema.parse({
          success: true,
          revoked: true,
          revoked_at: revoked.revokedAt.toISOString(),
        })
      );
    } catch (error: any) {
      logger.error('MTP revoke failed', {
        error: error.message,
        stack: error.stack,
        organizationId: orgId,
        actor: actor.email,
        pairingId: pairing.id,
      });
      await audit('failure', { errorCode: 'internal_error', errorMessage: error.message }).catch(
        () => {}
      );
      res.status(500).json({
        success: false,
        error: 'Revoke failed',
        message: 'An error occurred while revoking the MSP pairing',
      });
    }
  }
);

export default router;

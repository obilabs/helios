/**
 * Group scenarios API (D-048). Admin only, behind the `directory.group_scenarios`
 * feature flag (preview until every built-in scenario is verified live).
 *
 *   GET    /group-scenarios                    every scenario (built-in + custom) with its drill-in
 *   GET    /group-scenarios/status             Google connected? Groups Settings scope authorised?
 *   GET    /group-scenarios/setting-fields     the Groups Settings fields and values a scenario may use
 *   GET    /group-scenarios/:key               one scenario
 *   POST   /group-scenarios                    create a custom scenario (from a built-in base or from scratch)
 *   PATCH  /group-scenarios/:key               built-in: { disabled } only; custom: any field but key
 *   DELETE /group-scenarios/:key               custom only (built-ins: 409, disable instead)
 *   POST   /group-scenarios/:key/groups        create a group from the scenario and verify it
 *
 * Status codes for POST /:key/groups, so a caller can never mistake a partial
 * result for success:
 *   201  group created, every step ok, read-back matches (outcome "verified")
 *   207  group created, but a step failed or the read-back differs
 *        (outcome "partial" or "mismatch"; body lists steps and mismatches)
 *   400  invalid request (nothing created)
 *   404  unknown scenario, or the feature is off
 *   409  scenario disabled, Google not connected, Groups Settings scope not
 *        authorised, or the address already exists (nothing created)
 *   502  Google refused or failed before the group existed (nothing created)
 *
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the scenario list
 * as `{ data, next_cursor }`, 204 for a delete, and
 * `{ error: { code, message, details? } }` with a snake_case code
 * (`not_found`, `validation_failed` with `details.fields`, `already_exists`,
 * `builtin_not_deletable`, `scenario_disabled`, `google_not_configured`,
 * `settings_scope_not_authorised`, `settings_scope_unknown`, `google_rejected`,
 * `google_workspace_error`, `internal_error`). A 207 answers `{ data }`, the
 * result whose `outcome` ("partial" or "mismatch") says what is wrong.
 */
import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response, NextFunction } from 'express';

import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { created, fail, noContent, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { orgOf } from '../lib/signature-replies.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { featureFlagsService } from '../services/feature-flags.service.js';
import { securityAudit, AuditActions, type AuditLogEntry } from '../services/security-audit.service.js';
import { activityTracker } from '../services/activity-tracker.service.js';
import { GROUP_SETTING_FIELDS, MEMBER_DELIVERY_VALUES, MAX_GROUP_ALIASES } from '../config/group-scenarios.js';
import { GroupScenarioService, ScenarioError } from '../services/group-scenarios/group-scenario.service.js';
import { gatewayForOrganization } from '../services/group-scenarios/google-groups.gateway.js';

export const GROUP_SCENARIOS_FLAG = 'directory.group_scenarios';

const router = Router();

const service = new GroupScenarioService({ db, gateway: gatewayForOrganization });


router.use(async (_req: Request, res: Response, next: NextFunction) => {
  try {
    if (!(await featureFlagsService.isEnabled(GROUP_SCENARIOS_FLAG))) {
      return fail(res, 404, 'not_found', 'Group scenarios are not enabled for this organization');
    }
    next();
  } catch (error) {
    next(error);
  }
});

function orgId(req: Request): string {
  return (req as any).user?.organizationId;
}

function actorId(req: Request): string | undefined {
  const user = (req as any).user || {};
  return user.userId || user.id || undefined;
}

function actorEmail(req: Request): string | undefined {
  return (req as any).user?.email || undefined;
}

/** One audit entry of these routes: the caller and the organization, and what was done. */
async function audit(req: Request, entry: Omit<AuditLogEntry, 'organizationId'>): Promise<void> {
  await securityAudit.log({
    actionCategory: 'admin',
    actorId: actorId(req),
    actorEmail: actorEmail(req),
    actorIp: req.ip || undefined,
    actorUserAgent: req.get('User-Agent') || undefined,
    organizationId: orgId(req),
    ...entry,
  });
}

/** A scenario sent with an old field name is refused with the new one. */
const refuseOldNames = refuseRetiredNames({
  baseKey: 'base_key', userStory: 'user_story', whatHappens: 'what_happens', outsideSendersSee: 'outside_senders_see',
  membersSee: 'members_see', memberDelivery: 'member_delivery', suggestedAliases: 'suggested_aliases',
  manualSteps: 'manual_steps', emailChecklist: 'email_checklist', acceptsExternalMail: 'accepts_external_mail',
});

/** The snake_case code for a ScenarioError's code (`VALIDATION_ERROR` is core's `validation_failed`). */
export function scenarioCode(code: string): string {
  if (code === 'VALIDATION_ERROR') return 'validation_failed';
  return code.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'invalid_request';
}

function handleError(req: Request, res: Response, error: unknown, what: string): Response {
  if (error instanceof ScenarioError) {
    const details = error.details && error.details.length > 0 ? { fields: error.details } : undefined;
    return fail(res, error.status, scenarioCode(error.code), error.message, details);
  }
  logger.error(`Group scenarios: failed to ${what}`, orgOf(req));
  return serverError(res, `Failed to ${what}`);
}

router.get('/', requirePermission('groups:read'), async (req: Request, res: Response) => {
  try {
    const q = readListQuery(req, res);
    if (!q) return;
    // Built-in scenarios first (in code order), then custom ones by name, then id.
    return pageOf(res, await service.list(orgId(req)), q);
  } catch (error) {
    return handleError(req, res, error, 'list group scenarios');
  }
});

router.get('/status', requirePermission('groups:read'), async (req: Request, res: Response) => {
  try {
    return ok(res, await service.settingsScopeStatus(orgId(req)));
  } catch (error) {
    return handleError(req, res, error, 'check the Groups Settings scope');
  }
});

router.get('/setting-fields', requirePermission('groups:read'), async (_req: Request, res: Response) => {
  return ok(res, {
    settings: GROUP_SETTING_FIELDS,
    member_delivery: MEMBER_DELIVERY_VALUES,
    max_aliases: MAX_GROUP_ALIASES,
  });
});

router.get('/:key', requirePermission('groups:read'), async (req: Request, res: Response) => {
  try {
    return ok(res, await service.get(orgId(req), req.params.key));
  } catch (error) {
    return handleError(req, res, error, 'load the group scenario');
  }
});

router.post('/', requirePermission('groups:write'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const scenario = await service.createCustom(orgId(req), actorId(req) ?? null, req.body || {});
    await audit(req, {
      action: 'group_scenario.create',
      targetType: 'group_scenario',
      targetIdentifier: scenario.key,
      outcome: 'success',
      changesAfter: { key: scenario.key, base_key: scenario.base_key, settings: scenario.settings },
    });
    return created(res, scenario);
  } catch (error) {
    return handleError(req, res, error, 'create the group scenario');
  }
});

router.patch('/:key', requirePermission('groups:write'), refuseOldNames, async (req: Request, res: Response) => {
  try {
    const scenario = await service.update(orgId(req), actorId(req) ?? null, req.params.key, req.body || {});
    await audit(req, {
      action: 'group_scenario.update',
      targetType: 'group_scenario',
      targetIdentifier: scenario.key,
      outcome: 'success',
      changesAfter: req.body || {},
    });
    return ok(res, scenario);
  } catch (error) {
    return handleError(req, res, error, 'update the group scenario');
  }
});

router.delete('/:key', requirePermission('groups:write'), async (req: Request, res: Response) => {
  try {
    await service.deleteCustom(orgId(req), req.params.key);
    await audit(req, {
      action: 'group_scenario.delete',
      targetType: 'group_scenario',
      targetIdentifier: req.params.key,
      outcome: 'success',
    });
    return noContent(res);
  } catch (error) {
    return handleError(req, res, error, 'delete the group scenario');
  }
});

router.post('/:key/groups', requirePermission('groups:write'), async (req: Request, res: Response) => {
  const organizationId = orgId(req);
  const body = req.body || {};
  try {
    const result = await service.createFromScenario(organizationId, req.params.key, {
      email: body.email,
      name: body.name,
      description: body.description,
      aliases: body.aliases,
      members: body.members,
    });

    // The Groups page lists the local copy; without a sync the new group is
    // invisible in Helios until the next scheduled one.
    try {
      const { googleWorkspaceService } = await import('../services/google-workspace.service.js');
      // Google's groups list can take minutes to include a new group, so add
      // it from the create answer first; the sync then brings its members.
      await googleWorkspaceService.recordCreatedGroup(organizationId, {
        id: result.group.id,
        email: result.group.email,
        name: typeof body.name === 'string' ? body.name.trim() : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
      });
      const synced = await googleWorkspaceService.syncGroups(organizationId);
      if (synced && synced.success === false) throw new Error(synced.error || 'sync failed');
    } catch {
      result.warnings.push('The group exists in Google but the Helios group list could not be refreshed; it appears after the next sync.');
      logger.warn('Group created from scenario but local sync failed', orgOf(req));
    }

    await audit(req, {
      action: AuditActions.GROUP_CREATE,
      targetType: 'group',
      targetId: result.group.id,
      targetIdentifier: result.group.email,
      outcome: result.outcome === 'verified' ? 'success' : 'partial',
      changesAfter: {
        scenario: result.scenario_key,
        outcome: result.outcome,
        steps: result.steps,
        mismatches: result.mismatches,
      },
    });
    // Also shown on the Security Events page.
    await activityTracker.trackGroupChange(organizationId, result.group.id, actorId(req) || '', actorEmail(req) || '', 'created', { groupName: body.name, email: result.group.email, scenario: result.scenario_key });

    if (result.outcome === 'verified') return created(res, result);
    // 207: the group exists but is not what the scenario asked for. The
    // status and the result's `outcome` ("partial" or "mismatch") keep any
    // client from reading this as a clean create.
    return ok(res, result, 207);
  } catch (error) {
    return handleError(req, res, error, 'create the group from the scenario');
  }
});

export default router;

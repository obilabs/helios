/**
 * Automation Routes
 *
 * API endpoints for the unified rules engine:
 * - Named conditions CRUD
 * - Automation rules CRUD
 * - Rule testing and evaluation
 *
 * Replies are core's shapes (lib/api-reply.ts):
 *
 *   200/201 { data }                 one condition, one rule, a result
 *   200     { data, next_cursor }    the condition list, the rule list, a condition's rules
 *   400     invalid_id               an id in the path is not a UUID
 *   400     validation_failed        a field is missing or not allowed; `details.fields` names it
 *   401     unauthorized             the session carries no organization
 *   404     not_found                no such condition, rule or person
 *   409     already_exists, in_use   a condition name is taken; a condition is in use
 *   500     internal_error           fixed text; never what the database said
 *
 * A failure is logged with fixed text and the organization id only.
 */

import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response, NextFunction } from 'express';

import { authenticateToken } from '../middleware/auth.js';
import { rulesEngineService, RuleType, UnknownRuleFactError } from '../services/rules-engine.service.js';
import { logger } from '../utils/logger.js';
import { created, fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { invalid, orgOf } from '../lib/signature-replies.js';

const router = Router();

// All routes require authentication
router.use(authenticateToken);

// Automation rules run as the system: every route needs admin:full.

const noOrganization = (res: Response) => refuseSignedOut(res, 'Organization not found');
const invalidId = (res: Response, what: string) => fail(res, 400, 'invalid_id', `Invalid ${what} ID`);
const NAME_RULE = 'Name must start with a letter and contain only lowercase letters, numbers, and underscores';

/** The rules engine's own refusal of a condition tree ("Invalid conditions: ..."): the caller's input, safe to show. */
const invalidConditions = (error: unknown): string | null => {
  const message = (error as Error | undefined)?.message;
  return typeof message === 'string' && message.startsWith('Invalid conditions') ? message : null;
};
const caughtText = (error: unknown): string => {
  const message = (error as Error | undefined)?.message;
  return typeof message === 'string' ? message : '';
};

// =====================
// Named Conditions
// =====================

/**
 * GET /api/v1/automation/conditions
 * List all named conditions for the organization
 */
router.get('/conditions', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const q = readListQuery(req, res);
    if (!q) return;

    const conditions = await rulesEngineService.listNamedConditions(organizationId, { limit: q.limit + 1, offset: q.offset });
    return listReply(res, conditions, q);
  } catch {
    logger.error('Error listing named conditions', orgOf(req));
    return serverError(res, 'Failed to list named conditions');
  }
});

/**
 * GET /api/v1/automation/conditions/:id
 * Get a single named condition
 */
router.get('/conditions/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'condition');

    const condition = await rulesEngineService.getNamedCondition(organizationId, req.params.id);

    if (!condition) {
      return notFound(res, 'Named condition not found');
    }

    return ok(res, condition);
  } catch {
    logger.error('Error getting named condition', orgOf(req));
    return serverError(res, 'Failed to get named condition');
  }
});

/**
 * POST /api/v1/automation/conditions
 * Create a new named condition
 */
router.post('/conditions', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const { name, displayName, description, conditions } = req.body;

    if (!name || !displayName || !conditions) {
      const missing = (['name', 'displayName', 'conditions'] as const).find((f) => !req.body?.[f]) ?? 'name';
      return invalid(res, missing, 'Missing required fields: name, displayName, conditions');
    }

    // Validate name format (slug-like)
    if (!/^[a-z][a-z0-9_]*$/.test(name)) {
      return invalid(res, 'name', NAME_RULE);
    }

    const result = await rulesEngineService.createNamedCondition(
      organizationId,
      { name, displayName, description, conditions },
      userId
    );

    return created(res, { condition: result.condition, validation: result.validation });
  } catch (error) {
    const refused = invalidConditions(error);
    if (refused) {
      return invalid(res, 'conditions', refused);
    }

    if (caughtText(error).includes('duplicate key')) {
      return fail(res, 409, 'already_exists', 'A condition with this name already exists');
    }

    logger.error('Error creating named condition', orgOf(req));
    return serverError(res, 'Failed to create named condition');
  }
});

/**
 * PUT /api/v1/automation/conditions/:id
 * Update a named condition
 */
router.put('/conditions/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'condition');

    const { name, displayName, description, conditions } = req.body;

    // Validate name format if provided
    if (name && !/^[a-z][a-z0-9_]*$/.test(name)) {
      return invalid(res, 'name', NAME_RULE);
    }

    const result = await rulesEngineService.updateNamedCondition(
      organizationId,
      req.params.id,
      { name, displayName, description, conditions },
      userId
    );

    if (!result) {
      return notFound(res, 'Named condition not found');
    }

    return ok(res, { condition: result.condition, validation: result.validation });
  } catch (error) {
    const refused = invalidConditions(error);
    if (refused) {
      return invalid(res, 'conditions', refused);
    }

    logger.error('Error updating named condition', orgOf(req));
    return serverError(res, 'Failed to update named condition');
  }
});

/**
 * DELETE /api/v1/automation/conditions/:id
 * Delete a named condition
 */
router.delete('/conditions/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'condition');

    const deleted = await rulesEngineService.deleteNamedCondition(organizationId, req.params.id);

    if (!deleted) {
      return notFound(res, 'Named condition not found');
    }

    return ok(res, { deleted: true, id: req.params.id });
  } catch (error) {
    // The rules engine's own refusal: "Cannot delete condition that is in use by N rule(s)".
    const message = caughtText(error);
    if (message.startsWith('Cannot delete condition that is in use')) {
      return fail(res, 409, 'in_use', message);
    }

    logger.error('Error deleting named condition', orgOf(req));
    return serverError(res, 'Failed to delete named condition');
  }
});

/**
 * GET /api/v1/automation/conditions/:id/usage
 * Get rules that use this named condition
 */
router.get('/conditions/:id/usage', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'condition');

    const q = readListQuery(req, res);
    if (!q) return;

    const rules = await rulesEngineService.getConditionUsage(organizationId, req.params.id, { limit: q.limit + 1, offset: q.offset });
    return listReply(res, rules, q);
  } catch {
    logger.error('Error getting condition usage', orgOf(req));
    return serverError(res, 'Failed to get condition usage');
  }
});

// =====================
// Automation Rules
// =====================

/**
 * GET /api/v1/automation/rules
 * List automation rules
 */
router.get('/rules', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }

    const q = readListQuery(req, res);
    if (!q) return;

    const { ruleType, isEnabled } = req.query;

    const rules = await rulesEngineService.listRules(organizationId, {
      ruleType: ruleType as RuleType | undefined,
      isEnabled: isEnabled === undefined ? undefined : isEnabled === 'true'
    }, { limit: q.limit + 1, offset: q.offset });

    return listReply(res, rules, q);
  } catch {
    logger.error('Error listing automation rules', orgOf(req));
    return serverError(res, 'Failed to list automation rules');
  }
});

/**
 * GET /api/v1/automation/rules/:id
 * Get a single rule
 */
router.get('/rules/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'rule');

    const rule = await rulesEngineService.getRule(organizationId, req.params.id);

    if (!rule) {
      return notFound(res, 'Rule not found');
    }

    return ok(res, rule);
  } catch {
    logger.error('Error getting rule', orgOf(req));
    return serverError(res, 'Failed to get rule');
  }
});

/**
 * POST /api/v1/automation/rules
 * Create a new automation rule
 */
router.post('/rules', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const { name, description, ruleType, conditions, priority, isEnabled, config } = req.body;

    if (!name || !ruleType || !conditions) {
      const missing = (['name', 'ruleType', 'conditions'] as const).find((f) => !req.body?.[f]) ?? 'name';
      return invalid(res, missing, 'Missing required fields: name, ruleType, conditions');
    }

    // Validate rule type
    const validTypes: RuleType[] = ['dynamic_group', 'template_match', 'training_assign', 'notification', 'workflow'];
    if (!validTypes.includes(ruleType)) {
      return invalid(res, 'ruleType', `Invalid rule type. Must be one of: ${validTypes.join(', ')}`);
    }

    const result = await rulesEngineService.createRule(
      organizationId,
      { name, description, ruleType, conditions, priority, isEnabled, config },
      userId
    );

    return created(res, { rule: result.rule, validation: result.validation });
  } catch (error) {
    const refused = invalidConditions(error);
    if (refused) {
      return invalid(res, 'conditions', refused);
    }

    logger.error('Error creating rule', orgOf(req));
    return serverError(res, 'Failed to create rule');
  }
});

/**
 * PUT /api/v1/automation/rules/:id
 * Update an automation rule
 */
router.put('/rules/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'rule');

    const { name, description, conditions, priority, isEnabled, config } = req.body;

    const result = await rulesEngineService.updateRule(
      organizationId,
      req.params.id,
      { name, description, conditions, priority, isEnabled, config },
      userId
    );

    if (!result) {
      return notFound(res, 'Rule not found');
    }

    return ok(res, { rule: result.rule, validation: result.validation });
  } catch (error) {
    const refused = invalidConditions(error);
    if (refused) {
      return invalid(res, 'conditions', refused);
    }

    logger.error('Error updating rule', orgOf(req));
    return serverError(res, 'Failed to update rule');
  }
});

/**
 * DELETE /api/v1/automation/rules/:id
 * Delete an automation rule
 */
router.delete('/rules/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'rule');

    const deleted = await rulesEngineService.deleteRule(organizationId, req.params.id);

    if (!deleted) {
      return notFound(res, 'Rule not found');
    }

    return ok(res, { deleted: true, id: req.params.id });
  } catch {
    logger.error('Error deleting rule', orgOf(req));
    return serverError(res, 'Failed to delete rule');
  }
});

/**
 * POST /api/v1/automation/rules/:id/test
 * Test a rule with sample facts
 */
router.post('/rules/:id/test', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.id)) return invalidId(res, 'rule');

    const { facts } = req.body;

    if (!facts || typeof facts !== 'object') {
      return invalid(res, 'facts', 'Facts object is required');
    }

    const result = await rulesEngineService.evaluateRule(
      organizationId,
      req.params.id,
      facts,
      {
        organizationId,
        triggeredBy: 'manual_test',
        userId: req.user?.userId
      }
    );

    return ok(res, {
      matched: result.matched,
      evaluationTimeMs: result.evaluationTimeMs,
      events: result.events
    });
  } catch (error) {
    // A saved condition names a field that is not a rule field (a retired name).
    if (error instanceof UnknownRuleFactError) return invalid(res, 'conditions', error.message);
    // The rule, or a named condition it refers to, is gone.
    if (caughtText(error).includes('not found')) {
      return notFound(res, 'The rule, or a condition it uses, was not found');
    }

    logger.error('Error testing rule', orgOf(req));
    return serverError(res, 'Failed to test rule');
  }
});

/**
 * POST /api/v1/automation/rules/evaluate
 * Evaluate all rules of a type with given facts
 */
router.post('/rules/evaluate', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const { ruleType, facts } = req.body;

    if (!ruleType || !facts) {
      return invalid(res, ruleType ? 'facts' : 'ruleType', 'Missing required fields: ruleType, facts');
    }

    const result = await rulesEngineService.evaluateRulesByType(
      organizationId,
      ruleType as RuleType,
      facts,
      {
        organizationId,
        triggeredBy: 'manual_evaluate',
        userId: req.user?.userId
      }
    );

    return ok(res, {
      matchedRules: result.matchedRules.map(r => ({
        id: r.id,
        name: r.name,
        priority: r.priority,
        config: r.config
      })),
      matchCount: result.matchedRules.length,
      evaluationTimeMs: result.evaluationTimeMs
    });
  } catch (error) {
    if (error instanceof UnknownRuleFactError) return invalid(res, 'conditions', error.message);
    logger.error('Error evaluating rules', orgOf(req));
    return serverError(res, 'Failed to evaluate rules');
  }
});

/**
 * POST /api/v1/automation/validate
 * Validate conditions without creating a rule
 */
router.post('/validate', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const { conditions } = req.body;

    if (!conditions) {
      return invalid(res, 'conditions', 'Conditions are required');
    }

    const validation = await rulesEngineService.validateConditions(organizationId, conditions);

    return ok(res, validation);
  } catch {
    logger.error('Error validating conditions', orgOf(req));
    return serverError(res, 'Failed to validate conditions');
  }
});

/**
 * POST /api/v1/automation/test
 * Test conditions without creating a rule
 */
router.post('/test', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const { conditions, facts } = req.body;

    if (!conditions || !facts) {
      return invalid(res, conditions ? 'facts' : 'conditions', 'Conditions and facts are required');
    }

    const result = await rulesEngineService.testRule(organizationId, conditions, facts);

    return ok(res, {
      matched: result.matched,
      errors: result.errors
    });
  } catch {
    logger.error('Error testing conditions', orgOf(req));
    return serverError(res, 'Failed to test conditions');
  }
});

/**
 * GET /api/v1/automation/facts
 * Get available facts/fields for rule building. A fixed catalogue, not a
 * stored list: one `{ data: { facts, grouped, categories } }`.
 */
router.get('/facts', requirePermission('admin:full'), (_req: Request, res: Response) => {
  try {
    const facts = rulesEngineService.getAvailableFacts();

    // Group by category
    const grouped = facts.reduce((acc, fact) => {
      if (!acc[fact.category]) {
        acc[fact.category] = [];
      }
      acc[fact.category].push(fact);
      return acc;
    }, {} as Record<string, typeof facts>);

    return ok(res, {
      facts,
      grouped,
      categories: Object.keys(grouped)
    });
  } catch {
    logger.error('Error getting available facts', orgOf(_req));
    return serverError(res, 'Failed to get available facts');
  }
});

/**
 * POST /api/v1/automation/user-facts/:userId
 * Build facts for a specific user (for testing/preview)
 */
router.post('/user-facts/:userId', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      return noOrganization(res);
    }
    if (!isUuid(req.params.userId)) return invalidId(res, 'person');

    const facts = await rulesEngineService.buildUserFacts(organizationId, req.params.userId);

    return ok(res, facts);
  } catch (error) {
    if (caughtText(error).includes('not found')) {
      return notFound(res, 'Person not found');
    }

    logger.error('Error building user facts', orgOf(req));
    return serverError(res, 'Failed to build user facts');
  }
});

export default router;

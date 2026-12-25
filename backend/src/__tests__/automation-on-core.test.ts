/**
 * Automation (/api/v1/automation), bulk operations (/api/v1/bulk), group
 * scenarios (/api/v1/group-scenarios) and data quality
 * (/api/v1/organization/data-quality) answer core's reply shapes (7c-6):
 * `{ data }`, `{ data, next_cursor }` and `{ error: { code, message, details? } }`,
 * with the statuses they had.
 *
 * The services, the CSV parser, the feature flag, the audit log and the
 * session check are mocked; the routers, `requirePermission`, multer,
 * express-validator and the reply helpers are real. The status table pins
 * every status the old bodies had, so it passes before and after the move;
 * the body assertions are the move. The one status that changes is an id in
 * the path that is not a UUID: it reached Postgres and was a 500, it is now
 * 400 `invalid_id` (kept out of the status table, in its own block).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

const rules: Record<string, any> = {};
for (const m of ['listNamedConditions', 'getNamedCondition', 'createNamedCondition', 'updateNamedCondition', 'deleteNamedCondition',
  'getConditionUsage', 'listRules', 'getRule', 'createRule', 'updateRule', 'deleteRule', 'evaluateRule', 'evaluateRulesByType',
  'validateConditions', 'testRule', 'getAvailableFacts', 'buildUserFacts']) rules[m] = fn();
const bulk: Record<string, any> = {};
for (const m of ['createBulkOperation', 'queueBulkOperation', 'getBulkOperation', 'getBulkOperations', 'createTemplate', 'getTemplates',
  'getTemplate', 'updateTemplate', 'deleteTemplate', 'estimateBulkOperationTime', 'processBulkUserUpdatesWithSync',
  'processBulkSuspendWithSync', 'processBulkMoveOUWithSync', 'processBulkGroupMembershipWithSync']) bulk[m] = fn();
const csv: Record<string, any> = {};
for (const m of ['parseCSV', 'validateData', 'transformToSystemFormat', 'generateTemplate', 'exportToCSV']) csv[m] = fn();
const quality: Record<string, any> = {};
for (const m of ['getDepartmentQuality', 'getLocationQuality', 'getCostCenterQuality', 'getDataQualityReport', 'getManagerQuality',
  'resolveOrphanedDepartment', 'resolveOrphanedLocation', 'autoImportMasterData']) quality[m] = fn();
const scenarios: Record<string, any> = {};
for (const m of ['list', 'settingsScopeStatus', 'get', 'createCustom', 'update', 'deleteCustom', 'createFromScenario']) scenarios[m] = fn();
const workspace = { recordCreatedGroup: fn(), syncGroups: fn() };
const flags = { isEnabled: fn() };
const audit = { log: fn() };
const tracker = { trackGroupChange: fn() };
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };

class ScenarioError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string,
    public readonly details?: Array<{ field?: string; message: string }>) {
    super(message);
    this.name = 'ScenarioError';
  }
}

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'] },
  reader: { userId: 'u-reader', email: 'reader@example.com', organizationId: 'org-1', permissions: ['people:read', 'groups:read'] },
  member: { userId: 'u-member', email: 'member@example.com', organizationId: 'org-1', permissions: [] },
};

const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: fn() } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/rules-engine.service.js', () => ({
  rulesEngineService: rules,
  UnknownRuleFactError: class UnknownRuleFactError extends Error {},
}));
jest.unstable_mockModule('../services/bulk-operations.service.js', () => ({ bulkOperationsService: bulk }));
jest.unstable_mockModule('../services/csv-parser.service.js', () => ({ csvParserService: csv }));
jest.unstable_mockModule('../services/data-quality.service.js', () => ({ dataQualityService: quality }));
jest.unstable_mockModule('../services/feature-flags.service.js', () => ({ featureFlagsService: flags }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({ securityAudit: audit, AuditActions: { GROUP_CREATE: 'group.create' } }));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: tracker }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: workspace }));
jest.unstable_mockModule('../services/group-scenarios/google-groups.gateway.js', () => ({ gatewayForOrganization: async (): Promise<null> => null }));
jest.unstable_mockModule('../services/group-scenarios/group-scenario.service.js', () => ({
  ScenarioError,
  GroupScenarioService: class { constructor() { return scenarios; } },
}));

const { default: automationRoutes } = await import('../routes/automation.routes.js');
const { default: bulkRoutes } = await import('../routes/bulk-operations.routes.js');
const { default: scenarioRoutes } = await import('../routes/group-scenarios.routes.js');
const { default: qualityRoutes } = await import('../routes/data-quality.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  // As api-mount: the session check before every /api/v1 router.
  a.use('/api/v1', authenticate);
  a.use('/api/v1/organization/data-quality', qualityRoutes);
  a.use('/api/v1/bulk', bulkRoutes);
  a.use('/api/v1/group-scenarios', scenarioRoutes);
  a.use('/api/v1/automation', automationRoutes);
  return a;
}

// Built at run time so no fixture looks like real data.
const DB_TEXT = ['relation', '"automation_rules"', 'does not exist'].join(' ');
const UUID_TEXT = ['invalid input syntax for type uuid:', '"nope"'].join(' ');
const GOOGLE_TEXT = ['Request had insufficient', 'authentication scopes'].join(' ');
const CAUGHT = [DB_TEXT, UUID_TEXT, GOOGLE_TEXT];

const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';
const isUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
/** Postgres refuses a non-UUID for a uuid column: the services threw, as here. */
const uuidColumn = (id: unknown) => { if (!isUuid(id)) throw new Error(UUID_TEXT); };

const CONDITION: Record<string, any> = { id: ID, name: 'engineers', displayName: 'Engineers', conditions: { all: [] }, usageCount: 0 };
const RULE: Record<string, any> = { id: ID, name: 'Rule', ruleType: 'dynamic_group', conditions: { all: [] }, priority: 1, isEnabled: true, config: {} };
const VALIDATION: Record<string, any> = { valid: true, errors: [], warnings: [] };
const OPERATION: Record<string, any> = { id: ID, organization_id: 'org-1', operation_type: 'user_update', status: 'pending', total_items: 4, processed_items: 1, success_count: 1, failure_count: 0 };
const TEMPLATE: Record<string, any> = { id: ID, organization_id: 'org-1', name: 'Template', operation_type: 'user_update', template_data: [] };
const SYNC: Record<string, any> = { failureCount: 0, localResults: [{ success: true }], gwResults: [{ success: true }] };
const SCENARIO: Record<string, any> = { key: 'custom-one', name: 'Custom', source: 'custom', disabled: false, baseKey: null, settings: {} };
const CREATED: Record<string, any> = { outcome: 'verified', scenarioKey: 'custom-one', group: { id: 'gid-1', email: 'team@example.com' }, steps: [], mismatches: [], warnings: [], manualSteps: [], emailChecklist: [] };
const QUALITY: Record<string, any> = { managed: 2, orphaned: [{ value: 'Sales', count: 2 }], unmapped: 1 };
const CSV_FILE = { buffer: Buffer.from('email\na@example.com\n'), name: 'people.csv', type: 'text/csv' };

beforeEach(() => {
  for (const f of [...Object.values(rules), ...Object.values(bulk), ...Object.values(csv), ...Object.values(quality),
    ...Object.values(scenarios), workspace.recordCreatedGroup, workspace.syncGroups, flags.isEnabled, audit.log,
    tracker.trackGroupChange, ...Object.values(logged)]) f.mockReset();
  rules.listNamedConditions.mockResolvedValue([CONDITION, { ...CONDITION, id: ID2 }, { ...CONDITION, id: ID3 }]);
  rules.getNamedCondition.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return CONDITION; });
  rules.createNamedCondition.mockResolvedValue({ condition: CONDITION, validation: VALIDATION });
  rules.updateNamedCondition.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return { condition: CONDITION, validation: VALIDATION }; });
  rules.deleteNamedCondition.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return true; });
  rules.getConditionUsage.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return [RULE]; });
  rules.listRules.mockResolvedValue([RULE, { ...RULE, id: ID2 }]);
  rules.getRule.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return RULE; });
  rules.createRule.mockResolvedValue({ rule: RULE, validation: VALIDATION });
  rules.updateRule.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return { rule: RULE, validation: VALIDATION }; });
  rules.deleteRule.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return true; });
  rules.evaluateRule.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return { matched: true, evaluationTimeMs: 2, events: [] as any[] }; });
  rules.evaluateRulesByType.mockResolvedValue({ matchedRules: [RULE], evaluationTimeMs: 3 });
  rules.validateConditions.mockResolvedValue(VALIDATION);
  rules.testRule.mockResolvedValue({ matched: false, errors: [] });
  rules.getAvailableFacts.mockReturnValue([{ fact: 'department', label: 'Department', type: 'string', operators: ['equal'], category: 'Work' }]);
  rules.buildUserFacts.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return { department: 'Sales' }; });

  bulk.createBulkOperation.mockResolvedValue(OPERATION);
  bulk.queueBulkOperation.mockResolvedValue(undefined);
  bulk.getBulkOperation.mockImplementation(async (id: string) => { uuidColumn(id); return OPERATION; });
  bulk.getBulkOperations.mockResolvedValue([OPERATION]);
  bulk.createTemplate.mockResolvedValue(TEMPLATE);
  bulk.getTemplates.mockResolvedValue([TEMPLATE, { ...TEMPLATE, id: ID2 }]);
  bulk.getTemplate.mockImplementation(async (id: string) => { uuidColumn(id); return TEMPLATE; });
  bulk.updateTemplate.mockImplementation(async (id: string) => { uuidColumn(id); return TEMPLATE; });
  bulk.deleteTemplate.mockImplementation(async (id: string) => { uuidColumn(id); });
  bulk.estimateBulkOperationTime.mockReturnValue({ seconds: 4 });
  for (const m of ['processBulkUserUpdatesWithSync', 'processBulkSuspendWithSync', 'processBulkMoveOUWithSync', 'processBulkGroupMembershipWithSync']) {
    bulk[m].mockResolvedValue(SYNC);
  }
  csv.parseCSV.mockReturnValue({ success: true, data: [{ email: 'a@example.com' }], headers: ['email'], errors: [] });
  csv.validateData.mockReturnValue({ success: true, data: [{ email: 'a@example.com' }], errors: [], meta: { total_rows: 1, valid_rows: 1, error_rows: 0 } });
  csv.transformToSystemFormat.mockReturnValue([{ email: 'a@example.com' }]);
  csv.generateTemplate.mockReturnValue('email\n');
  csv.exportToCSV.mockReturnValue('email\na@example.com\n');

  for (const m of ['getDepartmentQuality', 'getLocationQuality', 'getCostCenterQuality']) quality[m].mockResolvedValue(QUALITY);
  quality.getDataQualityReport.mockResolvedValue({ departments: QUALITY, timestamp: '2026-12-01T00:00:00.000Z' });
  quality.getManagerQuality.mockResolvedValue({ valid: 3, orphaned: 0, circular: 0 });
  quality.resolveOrphanedDepartment.mockResolvedValue({ affected: 2 });
  quality.resolveOrphanedLocation.mockResolvedValue({ affected: 1 });
  quality.autoImportMasterData.mockResolvedValue({ imported: 2 });

  scenarios.list.mockResolvedValue([SCENARIO, { ...SCENARIO, key: 'custom-two' }, { ...SCENARIO, key: 'custom-three' }]);
  scenarios.settingsScopeStatus.mockResolvedValue({ googleConfigured: true, settingsScope: { state: 'authorised', scope: 's' } });
  scenarios.get.mockResolvedValue(SCENARIO);
  scenarios.createCustom.mockResolvedValue(SCENARIO);
  scenarios.update.mockResolvedValue({ ...SCENARIO, disabled: true });
  scenarios.deleteCustom.mockResolvedValue(undefined);
  scenarios.createFromScenario.mockImplementation(async () => ({ ...CREATED, warnings: [] as string[] }));
  workspace.recordCreatedGroup.mockResolvedValue('local-id');
  workspace.syncGroups.mockResolvedValue({ success: true });
  flags.isEnabled.mockResolvedValue(true);
  audit.log.mockResolvedValue('audit-1');
  tracker.trackGroupChange.mockResolvedValue(undefined);
});

/** A request; `file` attaches a multipart upload (with optional form fields). */
const send = (verb: string, path: string, as?: string, body?: object, file?: typeof CSV_FILE) => {
  let r = (request(app()) as any)[verb](path);
  if (as) r = r.set('x-as', as);
  if (file) {
    r = r.attach('file', file.buffer, { filename: file.name, contentType: file.type });
    for (const [k, v] of Object.entries(body ?? {})) r = r.field(k, String(v));
  } else if (body) {
    r = r.send(body);
  }
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; call: () => request.Test }

const A = '/api/v1/automation';
const B = '/api/v1/bulk';
const G = '/api/v1/group-scenarios';
const Q = '/api/v1/organization/data-quality';

/** [verb, path, permission, body, file, status for a good admin call] for every moved route. */
type Route = [string, string, string, object?, typeof CSV_FILE?, number?];
const ROUTES: Route[] = [
  // automation (17)
  ['get', `${A}/conditions`, 'admin:full'],
  ['get', `${A}/conditions/${ID}`, 'admin:full'],
  ['post', `${A}/conditions`, 'admin:full', { name: 'engineers', displayName: 'Engineers', conditions: { all: [] } }, undefined, 201],
  ['put', `${A}/conditions/${ID}`, 'admin:full', { displayName: 'Engineers' }],
  ['delete', `${A}/conditions/${ID}`, 'admin:full'],
  ['get', `${A}/conditions/${ID}/usage`, 'admin:full'],
  ['get', `${A}/rules`, 'admin:full'],
  ['get', `${A}/rules/${ID}`, 'admin:full'],
  ['post', `${A}/rules`, 'admin:full', { name: 'Rule', ruleType: 'dynamic_group', conditions: { all: [] } }, undefined, 201],
  ['put', `${A}/rules/${ID}`, 'admin:full', { isEnabled: false }],
  ['delete', `${A}/rules/${ID}`, 'admin:full'],
  ['post', `${A}/rules/${ID}/test`, 'admin:full', { facts: { department: 'Sales' } }],
  ['post', `${A}/rules/evaluate`, 'admin:full', { ruleType: 'dynamic_group', facts: { department: 'Sales' } }],
  ['post', `${A}/validate`, 'admin:full', { conditions: { all: [] } }],
  ['post', `${A}/test`, 'admin:full', { conditions: { all: [] }, facts: {} }],
  ['get', `${A}/facts`, 'admin:full'],
  ['post', `${A}/user-facts/${ID}`, 'admin:full'],
  // bulk operations (17)
  ['post', `${B}/upload`, 'admin:full', { operation_type: 'user_update' }, CSV_FILE],
  ['post', `${B}/preview`, 'admin:full', { operation_type: 'user_update', items: [{ email: 'a@example.com' }] }],
  ['post', `${B}/execute`, 'admin:full', { operation_type: 'user_update', items: [{ email: 'a@example.com' }] }],
  ['get', `${B}/status/${ID}`, 'admin:full'],
  ['get', `${B}/history`, 'admin:full'],
  ['get', `${B}/template/user_update`, 'admin:full'],
  ['post', `${B}/export`, 'admin:full', { data: [{ email: 'a@example.com' }] }],
  ['post', `${B}/templates`, 'admin:full', { name: 'T', operation_type: 'user_update', template_data: [{}] }],
  ['get', `${B}/templates`, 'admin:full'],
  ['get', `${B}/templates/${ID}`, 'admin:full'],
  ['put', `${B}/templates/${ID}`, 'admin:full', { name: 'Renamed' }],
  ['delete', `${B}/templates/${ID}`, 'admin:full'],
  ['post', `${B}/sync/users`, 'admin:full', { items: [{ email: 'a@example.com' }] }],
  ['post', `${B}/sync/suspend`, 'admin:full', { person_emails: ['a@example.com'] }],
  ['post', `${B}/sync/move-ou`, 'admin:full', { person_emails: ['a@example.com'], target_organizational_unit: '/Sales' }],
  ['post', `${B}/sync/group-members`, 'admin:full', { operations: [{ person_email: 'a@example.com', group_id: 'g1', operation: 'add' }] }],
  ['get', `${B}/sync/estimate?item_count=10`, 'admin:full'],
  // group scenarios (8)
  ['get', G, 'groups:read'],
  ['get', `${G}/status`, 'groups:read'],
  ['get', `${G}/setting-fields`, 'groups:read'],
  ['get', `${G}/custom-one`, 'groups:read'],
  ['post', G, 'groups:write', { key: 'custom-one', name: 'Custom' }, undefined, 201],
  ['patch', `${G}/custom-one`, 'groups:write', { disabled: true }],
  ['delete', `${G}/custom-one`, 'groups:write', undefined, undefined, 204],
  ['post', `${G}/custom-one/groups`, 'groups:write', { email: 'team@example.com', name: 'Team' }, undefined, 201],
  // data quality (8)
  ['get', `${Q}/orphans`, 'people:read'],
  ['get', `${Q}/report`, 'people:read'],
  ['get', `${Q}/departments`, 'people:read'],
  ['get', `${Q}/locations`, 'people:read'],
  ['get', `${Q}/cost-centers`, 'people:read'],
  ['get', `${Q}/managers`, 'people:read'],
  ['post', `${Q}/resolve-orphan`, 'admin:full', { entity_type: 'department', orphaned_value: 'Sales', resolution: 'create' }],
  ['post', `${Q}/auto-import`, 'admin:full', { entity_type: 'departments' }],
];

/** No session: 401. A member holds no permission: 403 `forbidden`. A reader holds people:read and groups:read only. */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, perm, body, file]) => [
  { name: `${verb} ${path}: no session`, status: 401, code: 'unauthorized', call: () => send(verb, path, undefined, body, file) },
  { name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body, file) },
  ...(perm === 'admin:full' || perm === 'groups:write'
    ? [{ name: `${verb} ${path}: reader`, status: 403, code: 'forbidden', call: () => send(verb, path, 'reader', body, file) }]
    : []),
]);

const SUCCESSES: Case[] = [
  ...ROUTES.map(([verb, path, _p, body, file, status]) => ({
    name: `${verb} ${path}: admin`, status: status ?? 200, call: () => send(verb, path, 'admin', body, file),
  })),
  ...ROUTES.filter(([, , perm]) => perm === 'people:read' || perm === 'groups:read').map(([verb, path, , body]) => ({
    name: `${verb} ${path}: reader`, status: 200, call: () => send(verb, path, 'reader', body),
  })),
];

const none = (): void => undefined;
const resolves = (f: any, value: any) => (): void => { f.mockResolvedValue(value); };
const returns = (f: any, value: any) => (): void => { f.mockReturnValue(value); };
const throws = (f: any, text = DB_TEXT) => (): void => { f.mockRejectedValue(new Error(text)); };
const throwsSync = (f: any, text = DB_TEXT) => (): void => { f.mockImplementation(() => { throw new Error(text); }); };
const scenarioThrows = (f: any, status: number, code: string, message: string, details?: any) => (): void => {
  f.mockRejectedValue(new ScenarioError(status, code, message, details));
};
const withCase = (name: string, status: number, code: string, setup: () => void, verb: string, path: string,
  body?: object, file?: typeof CSV_FILE): Case =>
  ({ name, status, code, call: () => { setup(); return send(verb, path, 'admin', body, file); } });

const OUTCOMES: Case[] = [
  // Automation: conditions
  withCase('conditions: throws', 500, 'internal_error', throws(rules.listNamedConditions), 'get', `${A}/conditions`),
  withCase('condition: not found', 404, 'not_found', resolves(rules.getNamedCondition, null), 'get', `${A}/conditions/${ID}`),
  withCase('condition: throws', 500, 'internal_error', throws(rules.getNamedCondition), 'get', `${A}/conditions/${ID}`),
  withCase('new condition: missing fields', 400, 'validation_failed', none, 'post', `${A}/conditions`, { name: 'x' }),
  withCase('new condition: bad name', 400, 'validation_failed', none, 'post', `${A}/conditions`, { name: 'Bad Name', displayName: 'X', conditions: {} }),
  withCase('new condition: invalid conditions', 400, 'validation_failed', throws(rules.createNamedCondition, 'Invalid conditions: unknown fact'),
    'post', `${A}/conditions`, { name: 'x', displayName: 'X', conditions: {} }),
  withCase('new condition: name taken', 409, 'already_exists', throws(rules.createNamedCondition, 'duplicate key value violates unique constraint'),
    'post', `${A}/conditions`, { name: 'x', displayName: 'X', conditions: {} }),
  withCase('new condition: throws', 500, 'internal_error', throws(rules.createNamedCondition), 'post', `${A}/conditions`, { name: 'x', displayName: 'X', conditions: {} }),
  withCase('update condition: bad name', 400, 'validation_failed', none, 'put', `${A}/conditions/${ID}`, { name: 'Bad Name' }),
  withCase('update condition: not found', 404, 'not_found', resolves(rules.updateNamedCondition, null), 'put', `${A}/conditions/${ID}`, {}),
  withCase('update condition: invalid conditions', 400, 'validation_failed', throws(rules.updateNamedCondition, 'Invalid conditions: depth'), 'put', `${A}/conditions/${ID}`, {}),
  withCase('update condition: throws', 500, 'internal_error', throws(rules.updateNamedCondition), 'put', `${A}/conditions/${ID}`, {}),
  withCase('delete condition: not found', 404, 'not_found', resolves(rules.deleteNamedCondition, false), 'delete', `${A}/conditions/${ID}`),
  withCase('delete condition: in use', 409, 'in_use', throws(rules.deleteNamedCondition, 'Cannot delete condition that is in use by 2 rule(s)'), 'delete', `${A}/conditions/${ID}`),
  withCase('delete condition: throws', 500, 'internal_error', throws(rules.deleteNamedCondition), 'delete', `${A}/conditions/${ID}`),
  withCase('condition usage: throws', 500, 'internal_error', throws(rules.getConditionUsage), 'get', `${A}/conditions/${ID}/usage`),
  // Automation: rules
  withCase('rules: throws', 500, 'internal_error', throws(rules.listRules), 'get', `${A}/rules`),
  withCase('rule: not found', 404, 'not_found', resolves(rules.getRule, null), 'get', `${A}/rules/${ID}`),
  withCase('rule: throws', 500, 'internal_error', throws(rules.getRule), 'get', `${A}/rules/${ID}`),
  withCase('new rule: missing fields', 400, 'validation_failed', none, 'post', `${A}/rules`, { name: 'R' }),
  withCase('new rule: bad type', 400, 'validation_failed', none, 'post', `${A}/rules`, { name: 'R', ruleType: 'nope', conditions: {} }),
  withCase('new rule: invalid conditions', 400, 'validation_failed', throws(rules.createRule, 'Invalid conditions: x'), 'post', `${A}/rules`,
    { name: 'R', ruleType: 'workflow', conditions: {} }),
  withCase('new rule: throws', 500, 'internal_error', throws(rules.createRule), 'post', `${A}/rules`, { name: 'R', ruleType: 'workflow', conditions: {} }),
  withCase('update rule: not found', 404, 'not_found', resolves(rules.updateRule, null), 'put', `${A}/rules/${ID}`, {}),
  withCase('update rule: invalid conditions', 400, 'validation_failed', throws(rules.updateRule, 'Invalid conditions: x'), 'put', `${A}/rules/${ID}`, {}),
  withCase('update rule: throws', 500, 'internal_error', throws(rules.updateRule), 'put', `${A}/rules/${ID}`, {}),
  withCase('delete rule: not found', 404, 'not_found', resolves(rules.deleteRule, false), 'delete', `${A}/rules/${ID}`),
  withCase('delete rule: throws', 500, 'internal_error', throws(rules.deleteRule), 'delete', `${A}/rules/${ID}`),
  withCase('test rule: no facts', 400, 'validation_failed', none, 'post', `${A}/rules/${ID}/test`, {}),
  withCase('test rule: gone', 404, 'not_found', throws(rules.evaluateRule, `Rule not found: ${ID}`), 'post', `${A}/rules/${ID}/test`, { facts: {} }),
  withCase('test rule: throws', 500, 'internal_error', throws(rules.evaluateRule), 'post', `${A}/rules/${ID}/test`, { facts: {} }),
  withCase('evaluate: missing fields', 400, 'validation_failed', none, 'post', `${A}/rules/evaluate`, { ruleType: 'workflow' }),
  withCase('evaluate: throws', 500, 'internal_error', throws(rules.evaluateRulesByType), 'post', `${A}/rules/evaluate`, { ruleType: 'workflow', facts: {} }),
  withCase('validate: no conditions', 400, 'validation_failed', none, 'post', `${A}/validate`, {}),
  withCase('validate: throws', 500, 'internal_error', throws(rules.validateConditions), 'post', `${A}/validate`, { conditions: {} }),
  withCase('test conditions: missing', 400, 'validation_failed', none, 'post', `${A}/test`, { conditions: {} }),
  withCase('test conditions: throws', 500, 'internal_error', throws(rules.testRule), 'post', `${A}/test`, { conditions: {}, facts: {} }),
  withCase('facts: throws', 500, 'internal_error', throwsSync(rules.getAvailableFacts), 'get', `${A}/facts`),
  withCase('user facts: not found', 404, 'not_found', throws(rules.buildUserFacts, `User not found: ${ID}`), 'post', `${A}/user-facts/${ID}`),
  withCase('user facts: throws', 500, 'internal_error', throws(rules.buildUserFacts), 'post', `${A}/user-facts/${ID}`),
  // Bulk operations
  withCase('upload: no file', 400, 'validation_failed', none, 'post', `${B}/upload`, { operation_type: 'user_update' }),
  withCase('upload: no type', 400, 'validation_failed', none, 'post', `${B}/upload`, {}, CSV_FILE),
  withCase('upload: unreadable', 400, 'csv_invalid', returns(csv.parseCSV, { success: false, errors: [{ row: 1, message: 'Bad quote' }] }),
    'post', `${B}/upload`, { operation_type: 'user_update' }, CSV_FILE),
  withCase('upload: rows fail validation (still 200)', 200, '', returns(csv.validateData, { success: false, data: [], errors: [{ row: 2, message: 'email is required' }], meta: { total_rows: 1, valid_rows: 0, error_rows: 1 } }),
    'post', `${B}/upload`, { operation_type: 'user_update' }, CSV_FILE),
  withCase('upload: throws', 500, 'internal_error', throwsSync(csv.parseCSV), 'post', `${B}/upload`, { operation_type: 'user_update' }, CSV_FILE),
  withCase('upload: an old job title column', 400, 'validation_failed', returns(csv.parseCSV, { success: true, data: [], headers: ['email', 'jobTitle'] }), // vocabulary-allow: the old column, refused
    'post', `${B}/upload`, { operation_type: 'user_create' }, CSV_FILE),
  withCase('preview: bad body', 400, 'validation_failed', none, 'post', `${B}/preview`, { operation_type: 'user_update' }),
  withCase('preview: unknown type', 400, 'validation_failed', none, 'post', `${B}/preview`, { operation_type: 'nope', items: [] }),
  withCase('execute: bad body', 400, 'validation_failed', none, 'post', `${B}/execute`, { operation_type: 'user_update', items: [] }),
  withCase('execute: unknown type', 400, 'validation_failed', none, 'post', `${B}/execute`, { operation_type: 'nope', items: [{}] }),
  withCase('execute: throws', 500, 'internal_error', throws(bulk.createBulkOperation), 'post', `${B}/execute`, { operation_type: 'user_update', items: [{}] }),
  withCase('status: not found', 404, 'not_found', resolves(bulk.getBulkOperation, null), 'get', `${B}/status/${ID}`),
  withCase('status: throws', 500, 'internal_error', throws(bulk.getBulkOperation), 'get', `${B}/status/${ID}`),
  withCase('history: throws', 500, 'internal_error', throws(bulk.getBulkOperations), 'get', `${B}/history`),
  withCase('csv template: none', 404, 'not_found', returns(csv.generateTemplate, ''), 'get', `${B}/template/nope`),
  withCase('csv template: throws', 500, 'internal_error', throwsSync(csv.generateTemplate), 'get', `${B}/template/user_update`),
  withCase('export: bad data', 400, 'validation_failed', none, 'post', `${B}/export`, { data: 'x' }),
  withCase('export: throws', 500, 'internal_error', throwsSync(csv.exportToCSV), 'post', `${B}/export`, { data: [] }),
  withCase('new template: missing', 400, 'validation_failed', none, 'post', `${B}/templates`, { name: 'T' }),
  withCase('new template: throws', 500, 'internal_error', throws(bulk.createTemplate), 'post', `${B}/templates`, { name: 'T', operation_type: 'user_update', template_data: [{}] }),
  withCase('templates: throws', 500, 'internal_error', throws(bulk.getTemplates), 'get', `${B}/templates`),
  withCase('template: not found', 404, 'not_found', resolves(bulk.getTemplate, null), 'get', `${B}/templates/${ID}`),
  withCase('template: throws', 500, 'internal_error', throws(bulk.getTemplate), 'get', `${B}/templates/${ID}`),
  // The service throws "Template not found" for a missing template: it was and is a 500.
  withCase('update template: missing (500, as before)', 500, 'internal_error', throws(bulk.updateTemplate, 'Template not found'), 'put', `${B}/templates/${ID}`, {}),
  withCase('delete template: missing (500, as before)', 500, 'internal_error', throws(bulk.deleteTemplate, 'Template not found'), 'delete', `${B}/templates/${ID}`),
  withCase('sync users: no items', 400, 'validation_failed', none, 'post', `${B}/sync/users`, { items: [] }),
  withCase('sync users: some failed (still 200)', 200, '', resolves(bulk.processBulkUserUpdatesWithSync, { failureCount: 1, localResults: [{ success: false }], gwResults: [] }),
    'post', `${B}/sync/users`, { items: [{}] }),
  withCase('sync users: throws', 500, 'internal_error', throws(bulk.processBulkUserUpdatesWithSync, GOOGLE_TEXT), 'post', `${B}/sync/users`, { items: [{}] }),
  withCase('sync suspend: no emails', 400, 'validation_failed', none, 'post', `${B}/sync/suspend`, {}),
  withCase('sync suspend: throws', 500, 'internal_error', throws(bulk.processBulkSuspendWithSync, GOOGLE_TEXT), 'post', `${B}/sync/suspend`, { person_emails: ['a@example.com'] }),
  withCase('sync move: no emails', 400, 'validation_failed', none, 'post', `${B}/sync/move-ou`, { target_organizational_unit: '/x' }),
  withCase('sync move: no OU', 400, 'validation_failed', none, 'post', `${B}/sync/move-ou`, { person_emails: ['a@example.com'] }),
  withCase('sync move: throws', 500, 'internal_error', throws(bulk.processBulkMoveOUWithSync, GOOGLE_TEXT), 'post', `${B}/sync/move-ou`, { person_emails: ['a@example.com'], target_organizational_unit: '/x' }),
  withCase('sync members: none', 400, 'validation_failed', none, 'post', `${B}/sync/group-members`, { operations: [] }),
  withCase('sync members: bad one', 400, 'validation_failed', none, 'post', `${B}/sync/group-members`, { operations: [{ person_email: 'a@example.com' }] }),
  withCase('sync members: throws', 500, 'internal_error', throws(bulk.processBulkGroupMembershipWithSync, GOOGLE_TEXT), 'post', `${B}/sync/group-members`,
    { operations: [{ person_email: 'a@example.com', group_id: 'g', operation: 'remove' }] }),
  withCase('estimate: no count', 400, 'validation_failed', none, 'get', `${B}/sync/estimate`),
  withCase('estimate: throws', 500, 'internal_error', throwsSync(bulk.estimateBulkOperationTime), 'get', `${B}/sync/estimate?item_count=3`),
  // Group scenarios
  withCase('scenarios: flag off', 404, 'not_found', resolves(flags.isEnabled, false), 'get', G),
  withCase('scenarios: throws', 500, 'internal_error', throws(scenarios.list), 'get', G),
  withCase('scenario status: throws', 500, 'internal_error', throws(scenarios.settingsScopeStatus, GOOGLE_TEXT), 'get', `${G}/status`),
  withCase('scenario: not found', 404, 'not_found', scenarioThrows(scenarios.get, 404, 'NOT_FOUND', 'Scenario nope not found'), 'get', `${G}/nope`),
  withCase('new scenario: invalid', 400, 'validation_failed', scenarioThrows(scenarios.createCustom, 400, 'VALIDATION_ERROR', 'Invalid scenario',
    [{ field: 'key', message: 'key must be a lowercase slug' }]), 'post', G, { key: 'Bad Key' }),
  withCase('new scenario: exists', 409, 'already_exists', scenarioThrows(scenarios.createCustom, 409, 'ALREADY_EXISTS', 'Scenario exists'), 'post', G, { key: 'x' }),
  withCase('new scenario: throws', 500, 'internal_error', throws(scenarios.createCustom), 'post', G, { key: 'x' }),
  withCase('update scenario: throws', 500, 'internal_error', throws(scenarios.update), 'patch', `${G}/custom-one`, {}),
  withCase('delete built-in: refused', 409, 'builtin_not_deletable', scenarioThrows(scenarios.deleteCustom, 409, 'BUILTIN_NOT_DELETABLE', 'Disable it instead'),
    'delete', `${G}/announcement-list`),
  withCase('create group: disabled', 409, 'scenario_disabled', scenarioThrows(scenarios.createFromScenario, 409, 'SCENARIO_DISABLED', 'Scenario is disabled'),
    'post', `${G}/custom-one/groups`, {}),
  withCase('create group: scope', 409, 'settings_scope_not_authorised', scenarioThrows(scenarios.createFromScenario, 409, 'SETTINGS_SCOPE_NOT_AUTHORISED', 'Not authorised'),
    'post', `${G}/custom-one/groups`, {}),
  withCase('create group: Google failed', 502, 'google_workspace_error', scenarioThrows(scenarios.createFromScenario, 502, 'GOOGLE_WORKSPACE_ERROR', 'Google could not create the group'),
    'post', `${G}/custom-one/groups`, {}),
  withCase('create group: mismatch (207)', 207, '', resolves(scenarios.createFromScenario, { ...CREATED, outcome: 'mismatch', mismatches: [{ area: 'settings', field: 'f', expected: 'A', actual: null }] }),
    'post', `${G}/custom-one/groups`, {}),
  withCase('create group: throws', 500, 'internal_error', throws(scenarios.createFromScenario), 'post', `${G}/custom-one/groups`, {}),
  // Data quality
  withCase('orphans: throws', 500, 'internal_error', throws(quality.getLocationQuality), 'get', `${Q}/orphans`),
  withCase('report: throws', 500, 'internal_error', throws(quality.getDataQualityReport), 'get', `${Q}/report`),
  withCase('departments: throws', 500, 'internal_error', throws(quality.getDepartmentQuality), 'get', `${Q}/departments`),
  withCase('locations: throws', 500, 'internal_error', throws(quality.getLocationQuality), 'get', `${Q}/locations`),
  withCase('cost centres: throws', 500, 'internal_error', throws(quality.getCostCenterQuality), 'get', `${Q}/cost-centers`),
  withCase('managers: throws', 500, 'internal_error', throws(quality.getManagerQuality), 'get', `${Q}/managers`),
  withCase('resolve: invalid', 400, 'validation_failed', none, 'post', `${Q}/resolve-orphan`, { entity_type: 'nope', orphaned_value: '', resolution: 'map' }),
  withCase('resolve: map without target', 400, 'validation_failed', none, 'post', `${Q}/resolve-orphan`, { entity_type: 'location', orphaned_value: 'HQ', resolution: 'map' }),
  withCase('resolve: location', 200, '', none, 'post', `${Q}/resolve-orphan`, { entity_type: 'location', orphaned_value: 'HQ', resolution: 'map', target_id: ID }),
  withCase('resolve: cost centre', 501, 'not_implemented', none, 'post', `${Q}/resolve-orphan`, { entity_type: 'cost_center', orphaned_value: 'CC1', resolution: 'create' }),
  withCase('resolve: throws', 500, 'internal_error', throws(quality.resolveOrphanedDepartment), 'post', `${Q}/resolve-orphan`,
    { entity_type: 'department', orphaned_value: 'Sales', resolution: 'create' }),
  withCase('auto-import: invalid', 400, 'validation_failed', none, 'post', `${Q}/auto-import`, { entity_type: 'people' }),
  withCase('auto-import: throws', 500, 'internal_error', throws(quality.autoImportMasterData), 'post', `${Q}/auto-import`, { entity_type: 'locations' }),
];

/**
 * The one status this move changes: an id in the path that is not a UUID.
 * Before, it reached Postgres, which refused it, and the route answered 500;
 * now it is 400 `invalid_id` before any query. `main` is the status before.
 */
const NOT_UUID: Array<Case & { main: number }> = [
  ['get', `${A}/conditions/nope`], ['put', `${A}/conditions/nope`, {}], ['delete', `${A}/conditions/nope`],
  ['get', `${A}/conditions/nope/usage`], ['get', `${A}/rules/nope`], ['put', `${A}/rules/nope`, {}], ['delete', `${A}/rules/nope`],
  ['post', `${A}/rules/nope/test`, { facts: {} }], ['post', `${A}/user-facts/nope`],
  ['get', `${B}/status/nope`], ['get', `${B}/templates/nope`], ['put', `${B}/templates/nope`, {}], ['delete', `${B}/templates/nope`],
].map(([verb, path, body]) => ({
  name: `${verb} ${path}`, status: 400, code: 'invalid_id', main: 500,
  call: () => send(verb as string, path as string, 'admin', body as object | undefined),
}));

/** Every list, for the paging cases: a `limit` outside 1 to 500 or a cursor this server did not issue is 400. */
const LISTS = [`${A}/conditions`, `${A}/conditions/${ID}/usage`, `${A}/rules`, `${B}/history`, `${B}/templates`, G, `${Q}/orphans`];

/** New with the move (list paging): before, these were ignored (200). Kept out of the status table. */
const PAGING: Case[] = LISTS.flatMap((path) => [
  withCase(`${path}: bad limit`, 400, 'invalid_request', none, 'get', `${path}?limit=0`),
  withCase(`${path}: bad cursor`, 400, 'invalid_request', none, 'get', `${path}?cursor=nope`),
]);

const ALL = [...REFUSALS, ...SUCCESSES, ...OUTCOMES];

describe('automation, bulk, group scenario and data quality routes: statuses (the same before and after the move)', () => {
  it('covers every handler of the four routers', () => {
    expect(new Set(ROUTES.map(([verb, path]) => `${verb} ${path}`)).size).toBe(50);
  });

  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('automation, bulk, group scenario and data quality routes: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it.each(ALL.filter((c) => c.status < 400 && c.status !== 204 && !c.name.includes('/template/') && !c.name.includes('/export'))
    .map((c) => [c.name, c] as const))('%s: `{ data }` body', async (_n, c) => {
    const res = await c.call();
    expect(res.body).toHaveProperty('data');
    expect(res.body.success).toBeUndefined();
    expect(res.body.message).toBeUndefined();
    expect(res.body.error).toBeUndefined();
  });

  it.each(NOT_UUID.map((c) => [c.name, c] as const))('an id that is not a UUID: %s is 400 invalid_id, before any query (was 500)', async (_n, c) => {
    const res = await c.call();
    expect([res.status, res.body.error?.code]).toEqual([400, 'invalid_id']);
    for (const f of [...Object.values(rules), ...Object.values(bulk)]) expect(f).not.toHaveBeenCalled();
  });

  it.each(PAGING.map((c) => [c.name, c] as const))('paging: %s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
    expect(res.body.error.code).toBe(c.code);
  });

  it('a member is refused with the route\'s own permission named', async () => {
    for (const [verb, path, perm, body, file] of ROUTES) {
      const res = await send(verb, path, 'member', body, file);
      expect({ path, permission: res.body.error?.details?.permission }).toEqual({ path, permission: perm });
    }
  });

  it('a server error sends fixed text and logs the organization only, never what was caught', async () => {
    const serverErrors = OUTCOMES.filter((o) => o.status === 500);
    expect(serverErrors.length).toBeGreaterThan(40);
    for (const c of serverErrors) {
      for (const f of Object.values(logged)) f.mockClear();
      const res = await c.call();
      const text = JSON.stringify(res.body);
      for (const caught of [...CAUGHT, 'Template not found']) expect(text).not.toContain(caught);
      expect({ name: c.name, logged: logged.error.mock.calls.length > 0 }).toEqual({ name: c.name, logged: true });
      for (const call of logged.error.mock.calls) {
        expect(typeof call[0]).toBe('string');
        expect(call.slice(1)).toEqual([{ organizationId: 'org-1' }]);
      }
      const everyLine = JSON.stringify(Object.values(logged).flatMap((f) => f.mock.calls));
      for (const caught of CAUGHT) expect(everyLine).not.toContain(caught);
    }
  });

  it('a validation refusal names the field and the rule, never the value', async () => {
    const bad = await send('post', `${A}/conditions`, 'admin', { name: 'Bad Name', displayName: 'X', conditions: {} });
    expect(bad.body).toEqual({ error: { code: 'validation_failed', message: expect.stringMatching(/^Name must start with a letter/),
      details: { fields: [{ field: 'name', message: expect.stringMatching(/^Name must start/) }] } } });
    const resolve = await send('post', `${Q}/resolve-orphan`, 'admin', { entity_type: 'secret-value', orphaned_value: 'Sales', resolution: 'map', target_id: 'also-secret' });
    expect(resolve.body.error.code).toBe('validation_failed');
    expect(resolve.body.error.details.fields).toEqual(expect.arrayContaining([
      { field: 'entity_type', message: 'Invalid entity type' }, { field: 'target_id', message: 'Target ID must be a valid UUID' }]));
    expect(JSON.stringify(resolve.body)).not.toContain('secret');
  });

  it('automation: lists are paged in the query and answer `{ data, next_cursor }`', async () => {
    const res = await send('get', `${A}/conditions?limit=2`, 'admin');
    expect(res.body).toEqual({ data: [CONDITION, { ...CONDITION, id: ID2 }], next_cursor: expect.any(String) });
    expect(rules.listNamedConditions).toHaveBeenCalledWith('org-1', { limit: 3, offset: 0 });
    await send('get', `${A}/conditions?limit=2&cursor=${res.body.next_cursor}`, 'admin');
    expect(rules.listNamedConditions).toHaveBeenLastCalledWith('org-1', { limit: 3, offset: 2 });

    expect((await send('get', `${A}/rules?ruleType=workflow&isEnabled=false`, 'admin')).body).toEqual({ data: [RULE, { ...RULE, id: ID2 }], next_cursor: null });
    expect(rules.listRules).toHaveBeenCalledWith('org-1', { ruleType: 'workflow', isEnabled: false }, { limit: 101, offset: 0 });
    expect((await send('get', `${A}/conditions/${ID}/usage`, 'admin')).body).toEqual({ data: [RULE], next_cursor: null });
    expect(rules.getConditionUsage).toHaveBeenCalledWith('org-1', ID, { limit: 101, offset: 0 });
  });

  it('automation: one condition or rule, a save, a delete and the catalogue answer `{ data }`', async () => {
    expect((await send('get', `${A}/conditions/${ID}`, 'admin')).body).toEqual({ data: CONDITION });
    expect((await send('get', `${A}/rules/${ID}`, 'admin')).body).toEqual({ data: RULE });
    expect((await send('put', `${A}/rules/${ID}`, 'admin', { isEnabled: false })).body).toEqual({ data: { rule: RULE, validation: VALIDATION } });
    expect((await send('delete', `${A}/rules/${ID}`, 'admin')).body).toEqual({ data: { deleted: true, id: ID } });
    expect((await send('post', `${A}/validate`, 'admin', { conditions: {} })).body).toEqual({ data: VALIDATION });
    expect((await send('post', `${A}/rules/${ID}/test`, 'admin', { facts: {} })).body).toEqual({ data: { matched: true, evaluationTimeMs: 2, events: [] } });
    const facts = await send('get', `${A}/facts`, 'admin');
    expect(facts.body.data).toEqual({ facts: [expect.objectContaining({ fact: 'department' })], grouped: { Work: [expect.any(Object)] }, categories: ['Work'] });
    const inUse = await send('delete', `${A}/conditions/${ID}`, 'admin');
    expect(inUse.body).toEqual({ data: { deleted: true, id: ID } });
    rules.deleteNamedCondition.mockRejectedValue(new Error('Cannot delete condition that is in use by 2 rule(s)'));
    expect((await send('delete', `${A}/conditions/${ID}`, 'admin')).body).toEqual({ error: { code: 'in_use', message: 'Cannot delete condition that is in use by 2 rule(s)' } });
  });

  it('bulk: upload answers what it read; a failed row is reported in `data`, an unreadable file as `csv_invalid`', async () => {
    const res = await send('post', `${B}/upload`, 'admin', { operation_type: 'user_update' }, CSV_FILE);
    expect(res.body).toEqual({ data: { valid: true, rows: [{ email: 'a@example.com' }], errors: [], meta: { total_rows: 1, valid_rows: 1, error_rows: 0 }, headers: ['email'] } });
    csv.validateData.mockReturnValue({ success: false, data: [], errors: [{ row: 2, message: 'email is required' }], meta: { total_rows: 1, valid_rows: 0, error_rows: 1 } });
    const failed = await send('post', `${B}/upload`, 'admin', { operation_type: 'user_update' }, CSV_FILE);
    expect([failed.status, failed.body.data.valid, failed.body.data.errors]).toEqual([200, false, [{ row: 2, message: 'email is required' }]]);
    csv.parseCSV.mockReturnValue({ success: false, errors: [{ row: 1, message: 'Bad quote' }] });
    const unreadable = await send('post', `${B}/upload`, 'admin', { operation_type: 'user_update' }, CSV_FILE);
    expect(unreadable.body).toEqual({ error: { code: 'csv_invalid', message: 'Failed to parse CSV', details: { errors: [{ row: 1, message: 'Bad quote' }] } } });
  });

  it('bulk: history and templates are paged in the query; a status and a delete answer `{ data }`', async () => {
    expect((await send('get', `${B}/history?limit=10`, 'admin')).body).toEqual({ data: [OPERATION], next_cursor: null });
    expect(bulk.getBulkOperations).toHaveBeenCalledWith('org-1', { limit: 11, offset: 0 });
    await send('get', `${B}/history`, 'admin');
    expect(bulk.getBulkOperations).toHaveBeenLastCalledWith('org-1', { limit: 51, offset: 0 });
    const page = await send('get', `${B}/templates?limit=1`, 'admin');
    expect(page.body).toEqual({ data: [TEMPLATE], next_cursor: expect.any(String) });
    expect(bulk.getTemplates).toHaveBeenCalledWith('org-1', { limit: 2, offset: 0 });
    expect((await send('get', `${B}/status/${ID}`, 'admin')).body).toEqual({ data: { ...OPERATION, progress: 25 } });
    expect((await send('delete', `${B}/templates/${ID}`, 'admin')).body).toEqual({ data: { deleted: true, id: ID } });
    expect((await send('post', `${B}/execute`, 'admin', { operation_type: 'user_update', items: [{}] })).body)
      .toEqual({ data: { bulk_operation_id: ID, status: 'pending', total_items: 4 } });
  });

  it('bulk: a sync with failures still answers 200, with failure_count in `data`', async () => {
    bulk.processBulkSuspendWithSync.mockResolvedValue({ failureCount: 1, localResults: [{ success: false }], gwResults: [{ success: true }] });
    const res = await send('post', `${B}/sync/suspend`, 'admin', { person_emails: ['a@example.com'] });
    expect([res.status, res.body]).toEqual([200, { data: {
      total_items: 1, failure_count: 1, local_results: { success_count: 0, failure_count: 1 },
      google_workspace_results: { success_count: 1, failure_count: 0, synced: true },
    } }]);
  });

  it('bulk: the CSV template and export are still the file itself', async () => {
    const template = await send('get', `${B}/template/user_update`, 'admin');
    expect([template.status, template.headers['content-type'], template.text]).toEqual([200, 'text/csv; charset=utf-8', 'email\n']);
    const exported = await send('post', `${B}/export`, 'admin', { data: [{ email: 'a@example.com' }], filename: 'out.csv' });
    expect([exported.headers['content-disposition'], exported.text]).toEqual(['attachment; filename="out.csv"', 'email\na@example.com\n']);
  });

  it('group scenarios: the list is paged; a 207 answers `{ data }` with its outcome; a refusal has a snake_case code and its fields', async () => {
    const page = await send('get', `${G}?limit=2`, 'reader');
    expect(page.body).toEqual({ data: [SCENARIO, { ...SCENARIO, key: 'custom-two' }], next_cursor: expect.any(String) });
    expect((await send('get', `${G}?cursor=${page.body.next_cursor}`, 'reader')).body).toEqual({ data: [{ ...SCENARIO, key: 'custom-three' }], next_cursor: null });

    scenarios.createFromScenario.mockResolvedValue({ ...CREATED, outcome: 'partial', warnings: [] });
    const partial = await send('post', `${G}/custom-one/groups`, 'admin', { email: 'team@example.com', name: 'Team' });
    expect([partial.status, partial.body.data.outcome, Object.keys(partial.body)]).toEqual([207, 'partial', ['data']]);

    scenarios.createCustom.mockRejectedValue(new ScenarioError(400, 'VALIDATION_ERROR', 'Invalid scenario', [{ field: 'key', message: 'key must be a slug' }]));
    expect((await send('post', G, 'admin', { key: 'Bad' })).body).toEqual({ error: { code: 'validation_failed', message: 'Invalid scenario',
      details: { fields: [{ field: 'key', message: 'key must be a slug' }] } } });
    expect((await send('delete', `${G}/custom-one`, 'admin')).status).toBe(204);
  });

  it('group scenarios: a group made but not listed yet is a warning, logged without what Google said', async () => {
    workspace.syncGroups.mockResolvedValue({ success: false, error: GOOGLE_TEXT });
    const res = await send('post', `${G}/custom-one/groups`, 'admin', { email: 'team@example.com', name: 'Team' });
    expect(res.status).toBe(201);
    expect(res.body.data.warnings).toEqual([expect.stringMatching(/could not be refreshed/)]);
    expect(logged.warn.mock.calls).toEqual([[expect.any(String), { organizationId: 'org-1' }]]);
  });

  it('data quality: orphans are a list across the three fields; reports and resolutions answer `{ data }`', async () => {
    const res = await send('get', `${Q}/orphans?limit=2`, 'reader');
    expect(res.body).toEqual({ data: [{ ...QUALITY.orphaned[0], field: 'department' }, { ...QUALITY.orphaned[0], field: 'location' }], next_cursor: expect.any(String) });
    expect((await send('get', `${Q}/managers`, 'reader')).body).toEqual({ data: { valid: 3, orphaned: 0, circular: 0 } });
    expect((await send('post', `${Q}/resolve-orphan`, 'admin', { entity_type: 'department', orphaned_value: 'Sales', resolution: 'create' })).body).toEqual({ data: { affected: 2 } });
    expect((await send('post', `${Q}/auto-import`, 'admin', { entity_type: 'departments' })).body).toEqual({ data: { imported: 2 } });
  });
});

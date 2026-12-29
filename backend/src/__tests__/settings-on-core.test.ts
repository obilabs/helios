/**
 * Labels (/api/v1/organization/labels), custom fields
 * (/api/v1/organization/custom-fields), the dashboard (/api/v1/dashboard),
 * training (/api/v1/training) and the assistant (/api/v1/ai) answer core's
 * reply shapes (7c-7a): `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message, details? } }`, with the statuses they had.
 *
 * The services, the database, the cache, the session check and the logger are
 * mocked; the routers, `requirePermission`, the inline permission checks and
 * the reply helpers are real. The status table pins every status the old
 * bodies had, so it passes before and after the move; the body assertions are
 * the move. The one status that changes is an id in the path that is not a
 * UUID: it reached Postgres and was a 500, it is now 400 `invalid_id` (kept
 * out of the status table, in its own block).
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

const fields: Record<string, any> = {};
for (const m of ['getFieldDefinitions', 'getFieldsByCategory', 'getSignatureFields', 'getAvailableDefaultFields', 'upsertFieldDefinition',
  'deleteFieldDefinition', 'getUserFieldValues', 'updateUserFieldValues', 'initializeDefaultFields']) fields[m] = fn();
const labels: Record<string, any> = {};
for (const m of ['getLabels', 'updateLabels', 'resetLabelsToDefaults', 'getLabelsWithAvailability']) labels[m] = fn();
const entities: Record<string, any> = { getAvailableEntities: fn(), getAvailableEntitiesDetailed: fn() };
const training: Record<string, any> = {};
for (const m of ['listContent', 'getContent', 'createContent', 'updateContent', 'deleteContent', 'addQuizQuestion', 'getQuizQuestions',
  'updateQuizQuestion', 'deleteQuizQuestion', 'getUserAllProgress', 'getUserSummary', 'assignToUser', 'startProgress', 'updateProgress',
  'completeProgress', 'recordAcknowledgment', 'submitQuiz', 'getContentStats']) training[m] = fn();
const llm: Record<string, any> = {};
for (const m of ['getConfig', 'saveConfig', 'testConnection', 'listModels', 'testToolSupport', 'getChatHistory', 'saveChatMessage',
  'complete', 'getUsageStats']) llm[m] = fn();
const cache = { remember: fn(), del: fn() };
const activity = { getRecentActivity: fn() };
const oauth = { getUnified2FAStatus: fn(), getConnectedApps: fn() };
const query = fn();
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };

const ME = '44444444-4444-4444-8444-444444444444';
const SESSIONS: Record<string, any> = {
  admin: { userId: '55555555-5555-4555-8555-555555555555', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'] },
  reader: { userId: '66666666-6666-4666-8666-666666666666', email: 'reader@example.com', organizationId: 'org-1',
    permissions: ['people:read', 'settings:read', 'training:read', 'signatures:read', 'audit:read', 'security:read', 'ai:write'] },
  member: { userId: ME, email: 'member@example.com', organizationId: 'org-1', permissions: [] },
};

const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query, inTransaction: async (f: () => Promise<unknown>) => f() },
}));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/custom-fields.service.js', () => ({ customFieldsService: fields }));
jest.unstable_mockModule('../services/label.service.js', () => labels);
jest.unstable_mockModule('../services/entity-availability.service.js', () => entities);
jest.unstable_mockModule('../services/training.service.js', () => ({ trainingService: training }));
jest.unstable_mockModule('../services/llm-gateway.service.js', () => ({ llmGatewayService: llm }));
jest.unstable_mockModule('../services/cache.service.js', () => ({
  cacheService: { ...cache, keys: { dashboardStats: (o: string) => `s:${o}`, dashboardWidgets: (u: string) => `w:${u}` } },
}));
jest.unstable_mockModule('../services/activity-tracker.service.js', () => ({ activityTracker: activity }));
jest.unstable_mockModule('../services/oauth-token-sync.service.js', () => ({ oauthTokenSyncService: oauth }));
jest.unstable_mockModule('../knowledge/tools/index.js', () => ({
  searchKnowledgeToolDefinition: { name: 'search_knowledge' },
  getCommandToolDefinition: { name: 'get_command' },
  listCommandsToolDefinition: { name: 'list_commands' },
  executeKnowledgeTool: async () => 'knowledge',
  dataQueryTools: [] as any[],
  executeDataQueryTool: async () => 'data',
}));

const { default: labelsRoutes } = await import('../routes/labels.routes.js');
const { default: fieldsRoutes } = await import('../routes/custom-fields.routes.js');
const { default: dashboardRoutes } = await import('../routes/dashboard.routes.js');
const { default: trainingRoutes } = await import('../routes/training.routes.js');
const { default: aiRoutes } = await import('../routes/ai.routes.js');
const { LlmEndpointError } = await import('../lib/llm-endpoint.js');
const { ModelServerError } = await import('../lib/model-server.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  // As api-mount: the session check before every /api/v1 router.
  a.use('/api/v1', authenticate);
  a.use('/api/v1/dashboard', dashboardRoutes);
  a.use('/api/v1/organization/labels', labelsRoutes);
  a.use('/api/v1/organization/custom-fields', fieldsRoutes);
  a.use('/api/v1/training', trainingRoutes);
  a.use('/api/v1/ai', aiRoutes);
  return a;
}

// Built at run time so no fixture looks like real data.
const DB_TEXT = ['relation', '"training_content"', 'does not exist'].join(' ');
const UUID_TEXT = ['invalid input syntax for type uuid:', '"nope"'].join(' ');
const MODEL_TEXT = ['model', 'llama-secret', 'not found, try pulling it first'].join(' ');
const CAUGHT = [DB_TEXT, UUID_TEXT, MODEL_TEXT];

const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const ID3 = '33333333-3333-4333-8333-333333333333';
const isUuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
/** Postgres refuses a non-UUID for a uuid column: the services threw, as here. */
const uuidColumn = (id: unknown) => { if (!isUuid(id)) throw new Error(UUID_TEXT); };
const unreachable = () => new ModelServerError('unreachable', 'Helios could not reach the model server.');
const notAllowed = () => new LlmEndpointError('This address is not allowed.');

const LABELS = { user: { singular: 'Person', plural: 'People' } };
const FIELD = { id: ID, field_key: 'pronouns', field_label: 'Pronouns', field_type: 'text', display_order: 1 };
const CONTENT = { id: ID, title: 'Security basics', content_type: 'document', is_active: true };
const QUESTION = { id: ID, content_id: ID, question_text: 'Q?', question_type: 'text', points: 1, sequence_order: 1 };
const PROGRESS = { id: ID, content_id: ID, status: 'not_started', title: 'Security basics' };
const SUMMARY = { total: 1, completed: 0, in_progress: 0, overdue: 0 };
const CONFIG = { isEnabled: true, primaryEndpointUrl: 'http://10.0.0.5:11434/v1', primaryModel: 'm', primaryApiKey: 'k', aiRole: 'viewer', mcpEnabled: false };
const MODEL = { name: 'm', size: 1 };
const ENDPOINT = 'http://10.0.0.5:11434/v1';

beforeEach(() => {
  for (const f of [...Object.values(fields), ...Object.values(labels), ...Object.values(entities), ...Object.values(training),
    ...Object.values(llm), cache.remember, cache.del, activity.getRecentActivity, oauth.getUnified2FAStatus, oauth.getConnectedApps,
    query, ...Object.values(logged)]) f.mockReset();

  fields.getFieldDefinitions.mockResolvedValue([FIELD, { ...FIELD, id: ID2 }]);
  fields.getFieldsByCategory.mockResolvedValue([FIELD]);
  fields.getSignatureFields.mockResolvedValue([FIELD]);
  fields.getAvailableDefaultFields.mockResolvedValue([FIELD]);
  fields.upsertFieldDefinition.mockResolvedValue(FIELD);
  fields.deleteFieldDefinition.mockResolvedValue(true);
  fields.getUserFieldValues.mockImplementation(async (id: string) => { uuidColumn(id); return { pronouns: 'they' }; });
  fields.updateUserFieldValues.mockImplementation(async (id: string) => { uuidColumn(id); });
  fields.initializeDefaultFields.mockResolvedValue(undefined);

  labels.getLabels.mockResolvedValue(LABELS);
  labels.updateLabels.mockResolvedValue(LABELS);
  labels.resetLabelsToDefaults.mockResolvedValue(LABELS);
  labels.getLabelsWithAvailability.mockResolvedValue({ labels: LABELS, availability: { user: { available: true, provided_by: ['core'] } } });
  entities.getAvailableEntities.mockResolvedValue(['user', 'access_group', 'workspace']);
  entities.getAvailableEntitiesDetailed.mockResolvedValue({ entities: {}, modules: [] });

  training.listContent.mockResolvedValue([CONTENT, { ...CONTENT, id: ID2 }]);
  training.getContent.mockImplementation(async (id: string) => { uuidColumn(id); return CONTENT; });
  training.createContent.mockResolvedValue(CONTENT);
  training.updateContent.mockImplementation(async (id: string) => { uuidColumn(id); return CONTENT; });
  training.deleteContent.mockImplementation(async (id: string) => { uuidColumn(id); return true; });
  training.addQuizQuestion.mockImplementation(async (id: string) => { uuidColumn(id); return QUESTION; });
  training.getQuizQuestions.mockImplementation(async (id: string) => { uuidColumn(id); return [QUESTION]; });
  training.updateQuizQuestion.mockImplementation(async (id: string) => { uuidColumn(id); return QUESTION; });
  training.deleteQuizQuestion.mockImplementation(async (id: string) => { uuidColumn(id); return true; });
  training.getUserAllProgress.mockResolvedValue([PROGRESS]);
  training.getUserSummary.mockImplementation(async (_o: string, id: string) => { uuidColumn(id); return SUMMARY; });
  training.assignToUser.mockResolvedValue(PROGRESS);
  for (const m of ['startProgress', 'updateProgress', 'completeProgress', 'recordAcknowledgment']) {
    training[m].mockImplementation(async (_u: string, id: string) => { uuidColumn(id); return PROGRESS; });
  }
  training.submitQuiz.mockImplementation(async (_u: string, id: string) => { uuidColumn(id); return { passed: true, score: 100, progress: PROGRESS }; });
  training.getContentStats.mockImplementation(async (id: string) => { uuidColumn(id); return { total_assigned: 2, completed: 1 }; });

  llm.getConfig.mockResolvedValue(CONFIG);
  llm.saveConfig.mockResolvedValue(undefined);
  llm.testConnection.mockResolvedValue({ success: true, message: 'Connection successful', model_info: { model: 'm', response_time: 3 } });
  llm.listModels.mockResolvedValue([MODEL, { ...MODEL, name: 'n' }, { ...MODEL, name: 'o' }]);
  llm.testToolSupport.mockResolvedValue({ supports_tools: true, test_result: 'success', details: 'ok' });
  llm.getChatHistory.mockResolvedValue([]);
  llm.saveChatMessage.mockResolvedValue(undefined);
  llm.complete.mockResolvedValue({ message: { role: 'assistant', content: 'Hello' }, model: 'm', usage: { total_tokens: 3 }, endpointUsed: 'primary' });
  llm.getUsageStats.mockResolvedValue({ total_requests: 1, total_tokens: 3, avg_latency_ms: 10, error_rate: 0, by_day: [], by_model: [] });

  cache.remember.mockImplementation(async (_k: string, f: () => Promise<unknown>) => f());
  cache.del.mockResolvedValue(undefined);
  activity.getRecentActivity.mockResolvedValue([{ id: ID, title: 'Signed in' }]);
  oauth.getUnified2FAStatus.mockResolvedValue({ summary: { total: 1, enrolled: 1, notEnrolled: 0, percentage: 100, bySource: {} } });
  oauth.getConnectedApps.mockResolvedValue({ total: 0, totalGrants: 0, apps: [] });
  query.mockResolvedValue({ rows: [{ count: '2', synced_users: '2' }], rowCount: 1 });
});

const send = (verb: string, path: string, as?: string, body?: object) => {
  let r = (request(app()) as any)[verb](path);
  if (as) r = r.set('x-as', as);
  if (body) r = r.send(body);
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; call: () => request.Test }

const L = '/api/v1/organization/labels';
const C = '/api/v1/organization/custom-fields';
const D = '/api/v1/dashboard';
const T = '/api/v1/training';
const A = '/api/v1/ai';

/**
 * [verb, path, permission, body, status for a good admin call] for every moved
 * route. The permission is '' when any signed-in person may call the route; a
 * permission checked in the handler (someone else's fields or summary) is
 * named the same way as one in the guard.
 */
type Route = [string, string, string, object?, number?];
const ROUTES: Route[] = [
  // labels (6)
  ['get', L, ''],
  ['get', `${L}/with-availability`, ''],
  ['patch', L, 'settings:write', { labels: LABELS }],
  ['post', `${L}/reset`, 'settings:write'],
  ['get', `${L}/available-entities`, ''],
  ['get', `${L}/available-entities/detailed`, ''],
  // custom fields (9)
  ['get', `${C}/definitions`, ''],
  ['get', `${C}/definitions/category/general`, ''],
  ['get', `${C}/signature-fields`, 'signatures:read'],
  ['get', `${C}/available-defaults`, 'settings:read'],
  ['post', `${C}/definitions`, 'settings:write', { field_key: 'pronouns', field_label: 'Pronouns' }],
  ['delete', `${C}/definitions/pronouns`, 'settings:write'],
  ['get', `${C}/user/${ID}`, 'people:read'],
  ['put', `${C}/user/${ID}`, 'people:write', { pronouns: 'they' }],
  ['post', `${C}/initialize-defaults`, 'settings:write'],
  // dashboard (5)
  ['get', `${D}/stats`, 'people:read'],
  ['get', `${D}/activity`, 'audit:read'],
  ['get', `${D}/alerts`, 'security:read'],
  ['get', `${D}/widgets`, ''],
  ['put', `${D}/widgets`, '', { widgets: [{ widget_id: 'users' }] }],
  // training (18)
  ['get', `${T}/content`, ''],
  ['get', `${T}/content/${ID}`, ''],
  ['post', `${T}/content`, 'admin:full', { title: 'T', content_type: 'document' }, 201],
  ['put', `${T}/content/${ID}`, 'admin:full', { title: 'T2' }],
  ['delete', `${T}/content/${ID}`, 'admin:full'],
  ['post', `${T}/content/${ID}/questions`, 'admin:full', { question_text: 'Q?' }, 201],
  ['get', `${T}/content/${ID}/questions`, 'admin:full'],
  ['put', `${T}/questions/${ID}`, 'admin:full', { points: 2 }],
  ['delete', `${T}/questions/${ID}`, 'admin:full'],
  ['get', `${T}/my-progress`, ''],
  ['post', `${T}/assign`, 'admin:full', { person_id: ID, content_id: ID }, 201],
  ['post', `${T}/progress/${ID}/start`, ''],
  ['post', `${T}/progress/${ID}/update`, '', { progress_percent: 50 }],
  ['post', `${T}/progress/${ID}/complete`, ''],
  ['post', `${T}/progress/${ID}/acknowledge`, '', { signature_data: 'x' }],
  ['post', `${T}/progress/${ID}/submit-quiz`, '', { answers: {} }],
  ['get', `${T}/content/${ID}/stats`, 'training:read'],
  ['get', `${T}/users/${ID}/summary`, 'training:read'],
  // assistant (9)
  ['get', `${A}/config`, 'settings:read'],
  ['put', `${A}/config`, 'admin:full', { primary_endpoint_url: ENDPOINT, primary_model: 'm' }],
  ['get', `${A}/default-prompt`, 'settings:read'],
  ['post', `${A}/test-connection`, 'admin:full', { endpoint: ENDPOINT, model: 'm' }],
  ['get', `${A}/models`, 'settings:read'],
  ['post', `${A}/test-tools`, 'admin:full', { endpoint: ENDPOINT, model: 'm' }],
  ['post', `${A}/chat`, 'ai:write', { message: 'Hello' }],
  ['get', `${A}/usage`, 'settings:read'],
  ['get', `${A}/status`, 'ai:write'],
];

const READS = new Set(SESSIONS['reader'].permissions as string[]);

/** No session: 401. A member holds no permission: 403. A reader holds the reads only. */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, perm, body]) => [
  { name: `${verb} ${path}: no session`, status: 401, code: 'unauthorized', call: () => send(verb, path, undefined, body) },
  ...(perm ? [{ name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body) }] : []),
  ...(perm && !READS.has(perm)
    ? [{ name: `${verb} ${path}: reader`, status: 403, code: 'forbidden', call: () => send(verb, path, 'reader', body) }]
    : []),
]);

const SUCCESSES: Case[] = [
  ...ROUTES.map(([verb, path, _p, body, status]) => ({
    name: `${verb} ${path}: admin`, status: status ?? 200, call: () => send(verb, path, 'admin', body),
  })),
  ...ROUTES.filter(([, , perm]) => !perm || READS.has(perm)).map(([verb, path, , body, status]) => ({
    name: `${verb} ${path}: reader`, status: status ?? 200, call: () => send(verb, path, 'reader', body),
  })),
  ...ROUTES.filter(([, , perm]) => !perm).map(([verb, path, , body, status]) => ({
    name: `${verb} ${path}: member`, status: status ?? 200, call: () => send(verb, path, 'member', body),
  })),
];

const none = (): void => undefined;
const resolves = (f: any, value: any) => (): void => { f.mockResolvedValue(value); };
const throws = (f: any, text = DB_TEXT) => (): void => { f.mockRejectedValue(new Error(text)); };
const rejects = (f: any, error: () => Error) => (): void => { f.mockRejectedValue(error()); };
const withCase = (name: string, status: number, code: string, setup: () => void, verb: string, path: string, body?: object, as = 'admin'): Case =>
  ({ name, status, code, call: () => { setup(); return send(verb, path, as, body); } });

const OUTCOMES: Case[] = [
  // Labels
  withCase('labels: throws', 500, 'internal_error', throws(labels.getLabels), 'get', L),
  withCase('labels with availability: throws', 500, 'internal_error', throws(labels.getLabelsWithAvailability), 'get', `${L}/with-availability`),
  withCase('update labels: no labels', 400, 'validation_failed', none, 'patch', L, {}),
  withCase('update labels: refused label (500, as before)', 500, 'internal_error', throws(labels.updateLabels, 'Invalid singular label for user: too long'), 'patch', L, { labels: LABELS }),
  withCase('reset labels: throws', 500, 'internal_error', throws(labels.resetLabelsToDefaults), 'post', `${L}/reset`),
  withCase('entities: throws', 500, 'internal_error', throws(entities.getAvailableEntities), 'get', `${L}/available-entities`),
  withCase('entities detailed: throws', 500, 'internal_error', throws(entities.getAvailableEntitiesDetailed), 'get', `${L}/available-entities/detailed`),
  // Custom fields
  withCase('definitions: throws', 500, 'internal_error', throws(fields.getFieldDefinitions), 'get', `${C}/definitions`),
  withCase('category: throws', 500, 'internal_error', throws(fields.getFieldsByCategory), 'get', `${C}/definitions/category/general`),
  withCase('signature fields: throws', 500, 'internal_error', throws(fields.getSignatureFields), 'get', `${C}/signature-fields`),
  withCase('defaults: throws', 500, 'internal_error', throws(fields.getAvailableDefaultFields), 'get', `${C}/available-defaults`),
  withCase('new definition: missing', 400, 'validation_failed', none, 'post', `${C}/definitions`, { field_key: 'k' }),
  withCase('new definition: throws', 500, 'internal_error', throws(fields.upsertFieldDefinition), 'post', `${C}/definitions`, { field_key: 'k', field_label: 'K' }),
  withCase('delete definition: not found', 404, 'not_found', resolves(fields.deleteFieldDefinition, false), 'delete', `${C}/definitions/nope`),
  withCase('delete definition: throws', 500, 'internal_error', throws(fields.deleteFieldDefinition), 'delete', `${C}/definitions/k`),
  withCase('own fields: a member', 200, '', none, 'get', `${C}/user/${ME}`, undefined, 'member'),
  withCase('own fields: update as a member', 200, '', none, 'put', `${C}/user/${ME}`, { a: 'b' }, 'member'),
  withCase('fields: throws', 500, 'internal_error', throws(fields.getUserFieldValues), 'get', `${C}/user/${ID}`),
  withCase('update fields: throws', 500, 'internal_error', throws(fields.updateUserFieldValues), 'put', `${C}/user/${ID}`, {}),
  withCase('initialize: throws', 500, 'internal_error', throws(fields.initializeDefaultFields), 'post', `${C}/initialize-defaults`),
  // Dashboard
  withCase('stats: throws', 500, 'internal_error', throws(cache.remember), 'get', `${D}/stats`),
  withCase('activity: throws', 500, 'internal_error', throws(activity.getRecentActivity), 'get', `${D}/activity`),
  withCase('alerts: throws', 500, 'internal_error', throws(query), 'get', `${D}/alerts`),
  withCase('widgets: throws', 500, 'internal_error', throws(cache.remember), 'get', `${D}/widgets`),
  withCase('save widgets: not a list', 400, 'validation_failed', none, 'put', `${D}/widgets`, { widgets: 'x' }),
  withCase('save widgets: throws', 500, 'internal_error', throws(query), 'put', `${D}/widgets`, { widgets: [] }),
  // Training
  withCase('content: throws', 500, 'internal_error', throws(training.listContent), 'get', `${T}/content`),
  withCase('one content: not found', 404, 'not_found', resolves(training.getContent, null), 'get', `${T}/content/${ID}`),
  withCase('one content: throws', 500, 'internal_error', throws(training.getContent), 'get', `${T}/content/${ID}`),
  withCase('new content: throws', 500, 'internal_error', throws(training.createContent), 'post', `${T}/content`, {}),
  withCase('update content: not found', 404, 'not_found', resolves(training.updateContent, null), 'put', `${T}/content/${ID}`, {}),
  withCase('update content: throws', 500, 'internal_error', throws(training.updateContent), 'put', `${T}/content/${ID}`, {}),
  withCase('delete content: not found', 404, 'not_found', resolves(training.deleteContent, false), 'delete', `${T}/content/${ID}`),
  withCase('delete content: throws', 500, 'internal_error', throws(training.deleteContent), 'delete', `${T}/content/${ID}`),
  withCase('new question: throws', 500, 'internal_error', throws(training.addQuizQuestion), 'post', `${T}/content/${ID}/questions`, {}),
  withCase('questions: throws', 500, 'internal_error', throws(training.getQuizQuestions), 'get', `${T}/content/${ID}/questions`),
  withCase('update question: not found', 404, 'not_found', resolves(training.updateQuizQuestion, null), 'put', `${T}/questions/${ID}`, {}),
  withCase('update question: throws', 500, 'internal_error', throws(training.updateQuizQuestion), 'put', `${T}/questions/${ID}`, {}),
  withCase('delete question: not found', 404, 'not_found', resolves(training.deleteQuizQuestion, false), 'delete', `${T}/questions/${ID}`),
  withCase('delete question: throws', 500, 'internal_error', throws(training.deleteQuizQuestion), 'delete', `${T}/questions/${ID}`),
  withCase('my progress: throws', 500, 'internal_error', throws(training.getUserAllProgress), 'get', `${T}/my-progress`),
  withCase('assign: throws', 500, 'internal_error', throws(training.assignToUser), 'post', `${T}/assign`, { person_id: ID, content_id: ID }),
  withCase('start: no assignment', 404, 'not_found', resolves(training.startProgress, null), 'post', `${T}/progress/${ID}/start`),
  withCase('start: throws', 500, 'internal_error', throws(training.startProgress), 'post', `${T}/progress/${ID}/start`),
  withCase('update progress: no assignment', 404, 'not_found', resolves(training.updateProgress, null), 'post', `${T}/progress/${ID}/update`, {}),
  withCase('update progress: throws', 500, 'internal_error', throws(training.updateProgress), 'post', `${T}/progress/${ID}/update`, {}),
  withCase('complete: no assignment', 404, 'not_found', resolves(training.completeProgress, null), 'post', `${T}/progress/${ID}/complete`),
  withCase('complete: throws', 500, 'internal_error', throws(training.completeProgress), 'post', `${T}/progress/${ID}/complete`),
  withCase('acknowledge: no assignment', 404, 'not_found', resolves(training.recordAcknowledgment, null), 'post', `${T}/progress/${ID}/acknowledge`, {}),
  withCase('acknowledge: throws', 500, 'internal_error', throws(training.recordAcknowledgment), 'post', `${T}/progress/${ID}/acknowledge`, {}),
  withCase('quiz: throws', 500, 'internal_error', throws(training.submitQuiz), 'post', `${T}/progress/${ID}/submit-quiz`, {}),
  withCase('stats: throws', 500, 'internal_error', throws(training.getContentStats), 'get', `${T}/content/${ID}/stats`),
  withCase('own summary: a member', 200, '', none, 'get', `${T}/users/${ME}/summary`, undefined, 'member'),
  withCase('summary: throws', 500, 'internal_error', throws(training.getUserSummary), 'get', `${T}/users/${ID}/summary`),
  // Assistant
  withCase('config: none yet', 200, '', resolves(llm.getConfig, null), 'get', `${A}/config`),
  withCase('config: throws', 500, 'internal_error', throws(llm.getConfig), 'get', `${A}/config`),
  withCase('save config: first, missing fields', 400, 'validation_failed', resolves(llm.getConfig, null), 'put', `${A}/config`, {}),
  withCase('save config: address refused', 400, 'validation_failed', none, 'put', `${A}/config`, { primary_endpoint_url: 'ftp://models.example.com' }),
  withCase('save config: throws', 500, 'internal_error', throws(llm.saveConfig), 'put', `${A}/config`, { primary_model: 'm' }),
  withCase('default prompt: throws', 500, 'internal_error', throws(llm.getConfig), 'get', `${A}/default-prompt`),
  withCase('test connection: missing', 400, 'validation_failed', none, 'post', `${A}/test-connection`, { endpoint: ENDPOINT }),
  withCase('test connection: address refused', 400, 'validation_failed', none, 'post', `${A}/test-connection`, { endpoint: 'ftp://x', model: 'm' }),
  withCase('test connection: failed (a result, 200)', 200, '', resolves(llm.testConnection, { success: false, message: 'Connection failed', error: 'HTTP 401' }),
    'post', `${A}/test-connection`, { endpoint: ENDPOINT, model: 'm' }),
  withCase('test connection: throws', 500, 'internal_error', throws(llm.testConnection, MODEL_TEXT), 'post', `${A}/test-connection`, { endpoint: ENDPOINT, model: 'm' }),
  withCase('models: address refused', 400, 'validation_failed', none, 'get', `${A}/models?endpoint=ftp%3A%2F%2Fx`),
  withCase('test connection: address refused when connecting', 400, 'validation_failed', rejects(llm.testConnection, notAllowed), 'post', `${A}/test-connection`, { endpoint: ENDPOINT, model: 'm' }),
  withCase('test tools: address refused when connecting', 400, 'validation_failed', rejects(llm.testToolSupport, notAllowed), 'post', `${A}/test-tools`, { endpoint: ENDPOINT, model: 'm' }),
  withCase('models: the saved address is refused', 400, 'validation_failed', rejects(llm.listModels, notAllowed), 'get', `${A}/models`),
  withCase('models: unreachable', 502, 'upstream_unreachable', rejects(llm.listModels, unreachable), 'get', `${A}/models`),
  withCase('models: not a list', 502, 'upstream_error', throws(llm.listModels, MODEL_TEXT), 'get', `${A}/models`),
  withCase('test tools: missing', 400, 'validation_failed', none, 'post', `${A}/test-tools`, {}),
  withCase('test tools: throws', 500, 'internal_error', throws(llm.testToolSupport, MODEL_TEXT), 'post', `${A}/test-tools`, { endpoint: ENDPOINT, model: 'm' }),
  withCase('chat: no message', 400, 'validation_failed', none, 'post', `${A}/chat`, {}),
  withCase('chat: not configured', 500, 'not_configured', throws(llm.complete, 'AI Assistant not configured'), 'post', `${A}/chat`, { message: 'hi' }),
  withCase('chat: turned off', 500, 'not_configured', throws(llm.complete, 'AI Assistant is disabled'), 'post', `${A}/chat`, { message: 'hi' }),
  withCase('chat: rate limit', 429, 'rate_limited', throws(llm.complete, 'Rate limit exceeded. Please wait a moment.'), 'post', `${A}/chat`, { message: 'hi' }),
  withCase('chat: daily tokens', 429, 'rate_limited', throws(llm.complete, 'Daily token limit exceeded. Please try again tomorrow.'), 'post', `${A}/chat`, { message: 'hi' }),
  withCase('chat: unreachable', 502, 'upstream_unreachable', rejects(llm.complete, unreachable), 'post', `${A}/chat`, { message: 'hi' }),
  withCase('chat: address refused', 502, 'upstream_unreachable', rejects(llm.complete, notAllowed), 'post', `${A}/chat`, { message: 'hi' }),
  withCase('chat: model failed', 500, 'internal_error', throws(llm.complete, MODEL_TEXT), 'post', `${A}/chat`, { message: 'hi' }),
  withCase('usage: throws', 500, 'internal_error', throws(llm.getUsageStats), 'get', `${A}/usage`),
  withCase('status: throws (unavailable, 200)', 200, '', throws(llm.getConfig), 'get', `${A}/status`),
];

/**
 * The one status this move changes: an id in the path that is not a UUID.
 * Before, it reached Postgres, which refused it, and the route answered 500;
 * now it is 400 `invalid_id` before any query, after the permission check.
 * `main` is the status before.
 */
const NOT_UUID: Array<Case & { main: number }> = [
  ['get', `${C}/user/nope`], ['put', `${C}/user/nope`, {}],
  ['get', `${T}/content/nope`], ['put', `${T}/content/nope`, {}], ['delete', `${T}/content/nope`],
  ['post', `${T}/content/nope/questions`, {}], ['get', `${T}/content/nope/questions`],
  ['put', `${T}/questions/nope`, {}], ['delete', `${T}/questions/nope`],
  ['post', `${T}/progress/nope/start`], ['post', `${T}/progress/nope/update`, {}], ['post', `${T}/progress/nope/complete`],
  ['post', `${T}/progress/nope/acknowledge`, {}], ['post', `${T}/progress/nope/submit-quiz`, {}],
  ['get', `${T}/content/nope/stats`], ['get', `${T}/users/nope/summary`],
].map(([verb, path, body]) => ({
  name: `${verb} ${path}`, status: 400, code: 'invalid_id', main: 500,
  call: () => send(verb as string, path as string, 'admin', body as object | undefined),
}));

/** Every list, for the paging cases: a `limit` outside 1 to 500 or a cursor this server did not issue is 400. */
const LISTS = [`${L}/available-entities`, `${C}/definitions`, `${C}/definitions/category/general`, `${C}/signature-fields`,
  `${C}/available-defaults`, `${D}/activity`, `${D}/alerts`, `${T}/content`, `${T}/content/${ID}/questions`, `${T}/my-progress`, `${A}/models`];

/** New with the move (list paging): before, these were ignored (200). Kept out of the status table. */
const PAGING: Case[] = LISTS.flatMap((path) => [
  withCase(`${path}: bad limit`, 400, 'invalid_request', none, 'get', `${path}?limit=0`),
  withCase(`${path}: bad cursor`, 400, 'invalid_request', none, 'get', `${path}?cursor=nope`),
]);

const ALL = [...REFUSALS, ...SUCCESSES, ...OUTCOMES];

describe('labels, custom fields, dashboard, training and assistant routes: statuses (the same before and after the move)', () => {
  it('covers every handler of the five routers', () => {
    expect(new Set(ROUTES.map(([verb, path]) => `${verb} ${path}`)).size).toBe(47);
  });

  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('labels, custom fields, dashboard, training and assistant routes: core reply shapes', () => {
  it.each(ALL.filter((c) => c.status >= 400).map((c) => [c.name, c] as const))('%s: core error body', async (_n, c) => {
    const res = await c.call();
    expect(errorReply.safeParse(res.body).success).toBe(true);
    expect(res.body.success).toBeUndefined();
    if (c.code) expect(res.body.error.code).toBe(c.code);
  });

  it.each(ALL.filter((c) => c.status < 400).map((c) => [c.name, c] as const))('%s: `{ data }` body', async (_n, c) => {
    const res = await c.call();
    expect(res.body).toHaveProperty('data');
    expect(res.body.success).toBeUndefined();
    expect(res.body.message).toBeUndefined();
    expect(res.body.meta).toBeUndefined();
    expect(res.body.error).toBeUndefined();
  });

  it.each(NOT_UUID.map((c) => [c.name, c] as const))('an id that is not a UUID: %s is 400 invalid_id, before any query (was 500)', async (_n, c) => {
    const res = await c.call();
    expect([res.status, res.body.error?.code]).toEqual([400, 'invalid_id']);
    for (const f of [...Object.values(fields), ...Object.values(training)]) expect(f).not.toHaveBeenCalled();
  });

  it('an id that is not a UUID is checked after the permission: a member asking for someone else is still 403', async () => {
    for (const path of [`${C}/user/nope`, `${T}/users/nope/summary`]) {
      const res = await send('get', path, 'member');
      expect([res.status, res.body.error.code]).toEqual([403, 'forbidden']);
    }
    const put = await send('put', `${C}/user/nope`, 'member', {});
    expect([put.status, put.body.error.details]).toEqual([403, { permission: 'people:write' }]);
  });

  it.each(PAGING.map((c) => [c.name, c] as const))('paging: %s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
    expect(res.body.error.code).toBe(c.code);
  });

  it('a member is refused with the route\'s own permission named', async () => {
    for (const [verb, path, perm, body] of ROUTES.filter(([, , p]) => p)) {
      const res = await send(verb, path, 'member', body);
      expect({ path, permission: res.body.error?.details?.permission }).toEqual({ path, permission: perm });
    }
  });

  it('a server error sends fixed text and logs the organization only, never what was caught', async () => {
    const serverErrors = OUTCOMES.filter((o) => o.status >= 500);
    expect(serverErrors.length).toBeGreaterThan(40);
    for (const c of serverErrors) {
      for (const f of Object.values(logged)) f.mockClear();
      const res = await c.call();
      const text = JSON.stringify(res.body);
      for (const caught of CAUGHT) expect(text).not.toContain(caught);
      expect({ name: c.name, logged: logged.error.mock.calls.length + logged.warn.mock.calls.length > 0 }).toEqual({ name: c.name, logged: true });
      for (const call of [...logged.error.mock.calls, ...logged.warn.mock.calls]) {
        expect(typeof call[0]).toBe('string');
        expect(call.slice(1)).toEqual([{ organizationId: 'org-1' }]);
      }
      const everyLine = JSON.stringify(Object.values(logged).flatMap((f) => f.mock.calls));
      for (const caught of CAUGHT) expect(everyLine).not.toContain(caught);
    }
  });

  it('a validation refusal names the field in details.fields', async () => {
    expect((await send('post', `${C}/definitions`, 'admin', { field_key: 'k' })).body).toEqual({ error: {
      code: 'validation_failed', message: 'Field key and label are required',
      details: { fields: [{ field: 'field_label', message: 'Field label is required' }] } } });
    expect((await send('post', `${A}/chat`, 'reader', {})).body).toEqual({ error: {
      code: 'validation_failed', message: 'Validation failed', details: { fields: [{ field: 'message', message: 'Message is required' }] } } });
  });

  it('labels: reads and writes answer `{ data }`; the entity names are a list', async () => {
    expect((await send('get', L, 'member')).body).toEqual({ data: LABELS });
    expect((await send('patch', L, 'admin', { labels: LABELS })).body).toEqual({ data: LABELS });
    expect((await send('get', `${L}/available-entities?limit=2`, 'member')).body)
      .toEqual({ data: ['user', 'access_group'], next_cursor: expect.any(String) });
  });

  it('custom fields: lists are paged in the query; a delete and a save answer `{ data }`', async () => {
    const res = await send('get', `${C}/definitions?limit=1`, 'member');
    expect(res.body).toEqual({ data: [FIELD], next_cursor: expect.any(String) });
    expect(fields.getFieldDefinitions).toHaveBeenCalledWith('org-1', { limit: 2, offset: 0 });
    await send('get', `${C}/definitions?limit=1&cursor=${res.body.next_cursor}`, 'member');
    expect(fields.getFieldDefinitions).toHaveBeenLastCalledWith('org-1', { limit: 2, offset: 1 });
    await send('get', `${C}/available-defaults`, 'reader');
    expect(fields.getAvailableDefaultFields).toHaveBeenCalledWith({ limit: 101, offset: 0 });
    expect((await send('delete', `${C}/definitions/pronouns`, 'admin')).body).toEqual({ data: { deleted: true, field_key: 'pronouns' } });
    expect((await send('put', `${C}/user/${ME}`, 'member', { a: 'b' })).body).toEqual({ data: { updated: true, person_id: ME } });
    expect((await send('get', `${C}/user/${ME}`, 'member')).body).toEqual({ data: { pronouns: 'they' } });
  });

  it('dashboard: stats and the widget layout are one reply; activity and alerts are lists', async () => {
    const stats = await send('get', `${D}/stats`, 'reader');
    expect(Object.keys(stats.body)).toEqual(['data']);
    expect(stats.body.data.helios).toEqual({ person_count: 2, guest_count: 2, orphaned_count: 2 });
    expect((await send('get', `${D}/activity`, 'reader')).body).toEqual({ data: [{ id: ID, title: 'Signed in' }], next_cursor: null });
    expect(activity.getRecentActivity).toHaveBeenCalledWith('org-1', 11, 0);
    expect((await send('get', `${D}/alerts`, 'reader')).body.next_cursor).toBeNull();
    query.mockResolvedValue({ rows: [{ widget_id: 'users', position: 0, is_visible: true, config: {} }], rowCount: 1 });
    expect((await send('get', `${D}/widgets`, 'member')).body).toEqual({ data: [{ widget_id: 'users', position: 0, is_visible: true, config: {} }] });
    expect((await send('put', `${D}/widgets`, 'member', { widgets: [] })).body).toEqual({ data: { updated: true } });
  });

  it('training: the content, question and own-progress lists are paged in the query', async () => {
    const res = await send('get', `${T}/content?limit=1&content_type=quiz`, 'member');
    expect(res.body).toEqual({ data: [CONTENT], next_cursor: expect.any(String) });
    expect(training.listContent).toHaveBeenCalledWith('org-1', expect.objectContaining({ content_type: 'quiz', limit: 2, offset: 0 }));
    await send('get', `${T}/content`, 'member');
    expect(training.listContent).toHaveBeenLastCalledWith('org-1', expect.objectContaining({ limit: 51, offset: 0 }));
    expect((await send('get', `${T}/content/${ID}/questions`, 'admin')).body).toEqual({ data: [QUESTION], next_cursor: null });
    expect(training.getQuizQuestions).toHaveBeenCalledWith(ID, { limit: 101, offset: 0 });
    expect((await send('get', `${T}/my-progress`, 'member')).body).toEqual({ data: [PROGRESS], next_cursor: null });
    expect(training.getUserAllProgress).toHaveBeenCalledWith('org-1', ME, { status: undefined, requestId: undefined }, { limit: 101, offset: 0 });
  });

  it('training: one item, a write, a delete and a quiz answer `{ data }`', async () => {
    expect((await send('get', `${T}/content/${ID}`, 'member')).body).toEqual({ data: CONTENT });
    expect((await send('post', `${T}/content`, 'admin', { title: 'T' })).body).toEqual({ data: CONTENT });
    expect((await send('delete', `${T}/content/${ID}`, 'admin')).body).toEqual({ data: { deleted: true, id: ID } });
    expect((await send('post', `${T}/progress/${ID}/submit-quiz`, 'member', { answers: {} })).body)
      .toEqual({ data: { passed: true, score: 100, progress: PROGRESS } });
    expect((await send('get', `${T}/users/${ME}/summary`, 'member')).body).toEqual({ data: SUMMARY });
  });

  it('assistant: config, chat and status answer `{ data }`; the model list is paged', async () => {
    const config = await send('get', `${A}/config`, 'reader');
    expect(config.body.data).toEqual(expect.objectContaining({ is_configured: true, has_primary_api_key: true }));
    expect(JSON.stringify(config.body)).not.toContain('"k"');
    expect((await send('put', `${A}/config`, 'admin', { primary_model: 'm' })).body).toEqual({ data: { updated: true } });
    expect((await send('post', `${A}/chat`, 'reader', { message: 'hi' })).body.data).toEqual(expect.objectContaining({ message: 'Hello', model: 'm' }));
    expect((await send('get', `${A}/status`, 'reader')).body).toEqual({ data: { available: true } });
    llm.getConfig.mockResolvedValue(null);
    expect((await send('get', `${A}/status`, 'reader')).body).toEqual({ data: { available: false } });
    const models = await send('get', `${A}/models?limit=2`, 'reader');
    expect(models.body).toEqual({ data: [MODEL, { ...MODEL, name: 'n' }], next_cursor: expect.any(String) });
    expect((await send('get', `${A}/models?cursor=${models.body.next_cursor}`, 'reader')).body).toEqual({ data: [{ ...MODEL, name: 'o' }], next_cursor: null });
  });

  it('assistant: the models of another address take admin:full; the saved one\'s, settings:read', async () => {
    const other = `${A}/models?endpoint=${encodeURIComponent(ENDPOINT)}`;
    for (const path of [other, `${A}/models?endpoint=a&endpoint=b`]) {
      const refused = await send('get', path, 'reader');
      expect([refused.status, refused.body.error.details]).toEqual([403, { permission: 'admin:full' }]);
    }
    expect(llm.listModels).not.toHaveBeenCalled();
    for (const [who, path] of [['admin', other], ['reader', `${A}/models`], ['reader', `${A}/models?endpoint=`]] as const) {
      expect((await send('get', path, who)).status).toBe(200);
    }
    expect((await send('get', `${A}/models?endpoint=a&endpoint=b`, 'admin')).status).toBe(400);
  });

  it('assistant: a failed chat says what to do in fixed words, never what the model server said', async () => {
    llm.complete.mockRejectedValue(new Error(`${MODEL_TEXT} disabled`));
    const res = await send('post', `${A}/chat`, 'reader', { message: 'hi' });
    expect([res.status, res.body.error.code]).toEqual([500, 'not_configured']);
    expect(JSON.stringify(res.body)).not.toContain('llama-secret');
  });
});

/**
 * The signature routes answer core's reply shapes (7c-5a): templates, merge
 * fields, the first template assignments, the assignment rules
 * (/signatures/v2/assignments), deployment (/signatures/sync) and campaigns.
 * `{ data }`, `{ data, next_cursor }` and `{ error: { code, message, details? } }`,
 * with the statuses they had.
 *
 * The database, the session check, the target rule and the services are
 * mocked; the routers, `requirePermission` and the reply helpers are real.
 * The status table pins every status the old bodies had, so it passes before
 * and after the move; the body assertions are the move.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express, { Express } from 'express';
import request from 'supertest';
import { errorReply } from '@obilabs/core';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

const fn = () => jest.fn<(...a: any[]) => any>();

// Path ids are UUIDs: a non-UUID id is refused (400 invalid_id) before any lookup.
const T1 = '00000000-0000-4000-8000-0000000000a1';
const A1 = '00000000-0000-4000-8000-0000000000a2';
const P1 = '00000000-0000-4000-8000-0000000000a3';
const C1 = '00000000-0000-4000-8000-0000000000a4';
const X1 = '00000000-0000-4000-8000-0000000000a5';

const query = fn();
const tpl: Record<string, any> = {};
for (const m of ['getAvailableMergeFields', 'extractMergeFields', 'validateMergeFields', 'previewTemplate', 'isUserTrackingEnabled']) tpl[m] = fn();
const asg: Record<string, any> = {};
for (const m of ['getAssignments', 'getAssignment', 'createAssignment', 'updateAssignment', 'deleteAssignment', 'getEffectiveSignature',
  'getAllEffectiveSignatures', 'previewAffectedUsers', 'getAvailableTargets']) asg[m] = fn();
const sync: Record<string, any> = {};
for (const m of ['getOrganizationSyncSummary', 'getUserSyncStatuses', 'getUserSyncStatus', 'syncOrganizationSignatures', 'forceSyncAllUsers',
  'syncUserSignature', 'markUsersPending', 'markFailedPending']) sync[m] = fn();
const camp: Record<string, any> = {};
for (const m of ['getCampaigns', 'getCampaign', 'createCampaign', 'updateCampaign', 'deleteCampaign', 'launchCampaign', 'pauseCampaign',
  'resumeCampaign', 'cancelCampaign', 'getCampaignAssignments', 'addCampaignAssignment', 'removeCampaignAssignment',
  'getCampaignAffectedUsers', 'getCampaignStats', 'getCampaignOpensByDay', 'getCampaignGeoDistribution']) camp[m] = fn();
const logged = { debug: fn(), info: fn(), warn: fn(), error: fn() };

const SESSIONS: Record<string, any> = {
  admin: { userId: 'u-admin', email: 'admin@example.com', organizationId: 'org-1', permissions: ['admin:full'] },
  member: { userId: 'u-member', email: 'member@example.com', organizationId: 'org-1', permissions: [] },
  noorg: { userId: 'u-noorg', email: 'noorg@example.com', organizationId: undefined, permissions: ['admin:full'] },
};

const authenticate = (req: any, res: any, next: any) => {
  const who = req.headers['x-as'];
  if (!who) return res.status(401).json({ error: { code: 'unauthorized', message: 'Authentication required.' } });
  req.user = { ...SESSIONS[who as string], role: 'user' };
  next();
};

jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../middleware/auth.js', () => ({ authenticateToken: authenticate, requireAuth: authenticate }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../services/signature-template.service.js', () => ({ signatureTemplateService: tpl }));
jest.unstable_mockModule('../services/signature-assignment.service.js', () => ({ signatureAssignmentService: asg }));
jest.unstable_mockModule('../services/signature-sync.service.js', () => ({ signatureSyncService: sync }));
jest.unstable_mockModule('../services/signature-campaign.service.js', () => ({ signatureCampaignService: camp }));

const { CampaignRefusal } = await import('../lib/campaign-refusal.js');
const { default: signaturesRoutes } = await import('../routes/signatures.routes.js');
const { default: assignmentRoutes } = await import('../routes/signature-assignments.routes.js');
const { default: syncRoutes } = await import('../routes/signature-sync.routes.js');
const { default: campaignRoutes } = await import('../routes/signature-campaigns.routes.js');

function app(): Express {
  const a = express();
  a.use(express.json());
  // As api-mount: the session check runs before every /api/v1 router.
  a.use('/api/v1', authenticate);
  a.use('/api/v1/signatures/v2/assignments', assignmentRoutes);
  a.use('/api/v1/signatures/sync', syncRoutes);
  a.use('/api/v1/signatures/campaigns', campaignRoutes);
  a.use('/api/v1/signatures', signaturesRoutes);
  return a;
}

// Built at run time so no fixture looks like real data.
const DB_TEXT = ['relation', '"signature_templates"', 'does not exist'].join(' ');
const GOOGLE_TEXT = ['Mail service not enabled', 'for this user'].join(' ');

const TEMPLATE = { id: T1, name: 'Standard', html_content: '<p>{{first_name}}</p>' };
const LEGACY = { id: A1, template_id: T1, target_type: 'user' };
const PERSON_STATUS = { user_id: P1, current_template_id: T1, template_name: 'Standard', sync_status: 'synced' };
const ASSIGNMENT = { id: A1, organization_id: 'org-1', template_id: T1, assignment_type: 'user' };
const CAMPAIGN = { id: C1, organization_id: 'org-1', name: 'Launch', status: 'draft' };
const DEPLOY = { organizationId: 'org-1', totalUsers: 3, successCount: 2, failureCount: 1, skippedCount: 0, results: [] as unknown[] };

function answer(sql: string): { rows: any[]; rowCount?: number } {
  if (sql.includes('INSERT INTO signature_templates')) return { rows: [TEMPLATE] };
  if (sql.includes('SELECT id, template_type FROM signature_templates')) return { rows: [{ id: T1, template_type: 'standard' }] };
  if (sql.includes('AND name = $2')) return { rows: [] };
  if (sql.includes('SELECT id FROM signature_templates WHERE id = $1')) return { rows: [{ id: T1 }] };
  if (sql.includes('WHERE st.id = $1')) return { rows: [TEMPLATE] };
  if (sql.includes('COUNT(*) FROM (')) return { rows: [{ count: '3' }] };
  if (sql.includes('FROM signature_templates st')) return { rows: [{ id: T1 }, { id: 't2' }, { id: 't3' }] };
  if (/UPDATE signature_templates\s+SET \w+ = \$1/.test(sql)) return { rows: [{ ...TEMPLATE, name: 'Renamed' }] };
  if (sql.includes('FROM user_signature_status WHERE current_template_id')) return { rows: [{ count: '0' }] };
  if (sql.includes('FROM signature_campaigns')) return { rows: [{ count: '0' }] };
  if (sql.includes('INSERT INTO template_assignments')) return { rows: [LEGACY] };
  if (sql.includes('FROM template_assignments ta')) return { rows: [LEGACY, { ...LEGACY, id: 'a2' }] };
  if (sql.includes('DELETE FROM template_assignments')) return { rows: [{ id: A1 }] };
  if (sql.includes('FROM user_signature_status us')) return { rows: [PERSON_STATUS] };
  return { rows: [], rowCount: 1 };
}

beforeEach(() => {
  for (const f of [query, ...Object.values(tpl), ...Object.values(asg), ...Object.values(sync), ...Object.values(camp),
    ...Object.values(logged)]) f.mockReset();
  query.mockImplementation(async (sql: string) => answer(sql));
  tpl.getAvailableMergeFields.mockReturnValue({ Personal: [{ key: 'first_name', label: 'First name' }] });
  tpl.extractMergeFields.mockReturnValue(['first_name', 'shoe_size']);
  tpl.validateMergeFields.mockReturnValue(['shoe_size']);
  tpl.previewTemplate.mockResolvedValue({ html: '<p>Pat</p>', plain_text: 'Pat' });
  tpl.isUserTrackingEnabled.mockResolvedValue(false);
  asg.getAssignments.mockResolvedValue([ASSIGNMENT, { ...ASSIGNMENT, id: 'a2' }]);
  asg.getAssignment.mockResolvedValue(ASSIGNMENT);
  asg.createAssignment.mockResolvedValue(ASSIGNMENT);
  asg.updateAssignment.mockResolvedValue({ ...ASSIGNMENT, is_active: false });
  asg.deleteAssignment.mockResolvedValue(true);
  asg.getEffectiveSignature.mockResolvedValue({ person_id: P1, organization_id: 'org-1', template_id: T1, source: 'user' });
  asg.getAllEffectiveSignatures.mockResolvedValue([{ person_id: P1 }, { person_id: 'p2' }]);
  asg.previewAffectedUsers.mockResolvedValue([{ person_id: P1 }, { person_id: 'p2' }]);
  asg.getAvailableTargets.mockResolvedValue([{ id: X1, name: 'One' }, { id: 'x2', name: 'Two' }, { id: 'x3', name: 'Three' }]);
  sync.getOrganizationSyncSummary.mockResolvedValue({ person_count: 3, synced: 2, failed: 1 });
  sync.getUserSyncStatuses.mockResolvedValue({ users: [{ id: P1 }, { id: 'p2' }], total: 2, page: 1, limit: 50 });
  sync.getUserSyncStatus.mockResolvedValue({ person_id: P1, organization_id: 'org-1', sync_status: 'synced' });
  sync.syncOrganizationSignatures.mockResolvedValue(DEPLOY);
  sync.forceSyncAllUsers.mockResolvedValue(DEPLOY);
  sync.syncUserSignature.mockResolvedValue({ success: true, person_id: P1, person_email: 'pat@example.com', status: 'synced' });
  sync.markUsersPending.mockResolvedValue(undefined);
  sync.markFailedPending.mockResolvedValue(2);
  camp.getCampaigns.mockResolvedValue([CAMPAIGN, { ...CAMPAIGN, id: 'c2' }]);
  camp.getCampaign.mockResolvedValue(CAMPAIGN);
  camp.createCampaign.mockResolvedValue(CAMPAIGN);
  camp.updateCampaign.mockResolvedValue({ ...CAMPAIGN, name: 'Renamed' });
  camp.deleteCampaign.mockResolvedValue(true);
  camp.launchCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'active' });
  camp.pauseCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'paused' });
  camp.resumeCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'active' });
  camp.cancelCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'cancelled' });
  camp.getCampaignAssignments.mockResolvedValue([{ id: X1, assignment_type: 'user' }]);
  camp.addCampaignAssignment.mockResolvedValue({ id: X1, assignment_type: 'user' });
  camp.removeCampaignAssignment.mockResolvedValue(true);
  camp.getCampaignAffectedUsers.mockResolvedValue([{ person_id: P1 }, { person_id: 'p2' }, { person_id: 'p3' }]);
  camp.getCampaignStats.mockResolvedValue({ total_opens: 4, unique_opens: 2 });
  camp.getCampaignOpensByDay.mockResolvedValue([{ day: '2026-12-01', total_opens: 4, unique_opens: 2 }]);
  camp.getCampaignGeoDistribution.mockResolvedValue([{ country_code: 'CA', opens: 4, percentage: 100 }]);
});

const send = (verb: string, path: string, as?: string, body?: object) => {
  const r = (request(app()) as any)[verb](path);
  if (as) r.set('x-as', as);
  if (body) r.send(body);
  return r as request.Test;
};

interface Case { name: string; status: number; code?: string; call: () => request.Test }

const S = '/api/v1/signatures';
const A = `${S}/v2/assignments`;
const Y = `${S}/sync`;
const C = `${S}/campaigns`;

const NEW_TEMPLATE = { name: 'Standard', html_content: '<p>{{first_name}}</p>' };
const NEW_CAMPAIGN = { name: 'Launch', template_id: T1, start_date: '2026-12-01', end_date: '2026-12-31' };

/** [verb, path, permission, body] for every moved route. */
const ROUTES: Array<[string, string, string, object?]> = [
  ['get', `${S}/merge-fields`, 'signatures:read'],
  ['get', `${S}/merge-fields/list`, 'signatures:read'],
  ['post', `${S}/templates/validate`, 'signatures:write', { html_content: '<p>{{first_name}}</p>' }],
  ['post', `${S}/templates/preview`, 'signatures:read', { html_content: '<p>{{first_name}}</p>' }],
  ['post', `${S}/templates`, 'signatures:write', NEW_TEMPLATE],
  ['get', `${S}/templates`, 'signatures:read'],
  ['get', `${S}/templates/${T1}`, 'signatures:read'],
  ['put', `${S}/templates/${T1}`, 'signatures:write', { name: 'Renamed' }],
  ['delete', `${S}/templates/${T1}`, 'signatures:delete'],
  ['post', `${S}/assignments`, 'signatures:write', { template_id: T1, target_type: 'user' }],
  ['get', `${S}/assignments`, 'signatures:read'],
  ['delete', `${S}/assignments/${A1}`, 'signatures:write'],
  ['get', `${S}/users/${P1}`, 'signatures:read'],
  ['get', A, 'signatures:read'],
  ['get', `${A}/${A1}`, 'signatures:read'],
  ['post', A, 'signatures:write', { template_id: T1, assignment_type: 'user', target_id: P1 }],
  ['put', `${A}/${A1}`, 'signatures:write', { is_active: false }],
  ['delete', `${A}/${A1}`, 'signatures:delete'],
  ['get', `${A}/user/${P1}/effective`, 'signatures:read'],
  ['get', `${A}/effective/all`, 'signatures:read'],
  ['post', `${A}/preview`, 'signatures:read', { assignment_type: 'user', target_id: P1 }],
  ['get', `${A}/targets/user`, 'signatures:read'],
  ['get', `${Y}/status`, 'signatures:read'],
  ['get', `${Y}/users`, 'signatures:read'],
  ['get', `${Y}/users/${P1}`, 'signatures:read'],
  ['post', `${Y}/deploy`, 'signatures:write'],
  ['post', `${Y}/deploy/all`, 'signatures:write'],
  ['post', `${Y}/users/${P1}`, 'signatures:write'],
  ['post', `${Y}/retry`, 'signatures:write'],
  ['get', C, 'signatures:read'],
  ['get', `${C}/${C1}`, 'signatures:read'],
  ['post', C, 'signatures:write', NEW_CAMPAIGN],
  ['put', `${C}/${C1}`, 'signatures:write', { name: 'Renamed' }],
  ['delete', `${C}/${C1}`, 'signatures:delete'],
  ['post', `${C}/${C1}/launch`, 'signatures:write'],
  ['post', `${C}/${C1}/pause`, 'signatures:write'],
  ['post', `${C}/${C1}/resume`, 'signatures:write'],
  ['post', `${C}/${C1}/cancel`, 'signatures:write'],
  ['get', `${C}/${C1}/assignments`, 'signatures:read'],
  ['post', `${C}/${C1}/assignments`, 'signatures:write', { assignment_type: 'user', target_id: P1 }],
  ['delete', `${C}/${C1}/assignments/${X1}`, 'signatures:write'],
  ['get', `${C}/${C1}/affected-users`, 'signatures:read'],
  ['get', `${C}/${C1}/stats`, 'signatures:read'],
  ['get', `${C}/${C1}/opens-by-day`, 'signatures:read'],
  ['get', `${C}/${C1}/geo-distribution`, 'signatures:read'],
];

/** No session: 401. A member holds no permission: 403 `forbidden` naming the route's permission. An admin: the route's success status. */
const REFUSALS: Case[] = ROUTES.flatMap(([verb, path, _perm, body]) => [
  { name: `${verb} ${path}: no session`, status: 401, code: 'unauthorized', call: () => send(verb, path, undefined, body) },
  { name: `${verb} ${path}: member`, status: 403, code: 'forbidden', call: () => send(verb, path, 'member', body) },
]);

const created201 = new Set([`post ${S}/templates`, `post ${S}/assignments`, `post ${A}`, `post ${C}`, `post ${C}/${C1}/assignments`]);
const SUCCESSES: Case[] = ROUTES.map(([verb, path, _p, body]) => ({
  name: `${verb} ${path}: admin`, status: created201.has(`${verb} ${path}`) ? 201 : 200, call: () => send(verb, path, 'admin', body),
}));

const fails = (f: any, value: any) => (): void => { f.mockResolvedValue(value); };
const throws = (f: any, text = DB_TEXT) => (): void => { f.mockRejectedValue(new Error(text)); };
const dbThrows = (): void => { query.mockRejectedValue(new Error(DB_TEXT)); };
const sqlAnswers = (match: string, rows: any[]) => (): void => {
  query.mockImplementation(async (sql: string) => (sql.includes(match) ? { rows } : answer(sql)));
};
const withCase = (name: string, status: number, code: string, setup: () => void, verb: string, path: string, body?: object, as = 'admin'): Case =>
  ({ name, status, code, call: () => { setup(); return send(verb, path, as, body); } });
const none = (): void => undefined;
const OTHER_ORG = { organization_id: 'org-2' };

/** The routes that read the session's organization first. */
const NEEDS_ORGANIZATION: Array<[string, string, object?]> = [
  ['get', A], ['post', A, { template_id: T1, assignment_type: 'user' }], ['get', `${A}/user/${P1}/effective`], ['get', `${A}/effective/all`],
  ['post', `${A}/preview`, { assignment_type: 'user' }], ['get', `${A}/targets/user`],
  ['get', `${Y}/status`], ['get', `${Y}/users`], ['post', `${Y}/deploy`], ['post', `${Y}/deploy/all`], ['post', `${Y}/retry`],
  ['get', C], ['post', C, NEW_CAMPAIGN],
];

const OUTCOMES: Case[] = [
  ...NEEDS_ORGANIZATION.map(([verb, path, body]) => withCase(`${verb} ${path}: no organization`, 401, 'unauthorized', none, verb, path, body, 'noorg')),
  // Merge fields and preview
  withCase('merge fields: throws', 500, 'internal_error', () => tpl.getAvailableMergeFields.mockImplementation(() => { throw new Error(DB_TEXT); }), 'get', `${S}/merge-fields`),
  withCase('validate: no html', 400, 'validation_failed', none, 'post', `${S}/templates/validate`, {}),
  withCase('validate: throws', 500, 'internal_error', () => tpl.extractMergeFields.mockImplementation(() => { throw new Error(DB_TEXT); }), 'post', `${S}/templates/validate`, { html_content: '<p/>' }),
  withCase('preview: no html', 400, 'validation_failed', none, 'post', `${S}/templates/preview`, {}),
  withCase('preview: throws', 500, 'internal_error', throws(tpl.previewTemplate), 'post', `${S}/templates/preview`, { html_content: '<p/>' }),
  // Templates
  withCase('create template: no name', 400, 'validation_failed', none, 'post', `${S}/templates`, { html_content: '<p/>' }),
  withCase('create template: name taken', 400, 'name_taken', sqlAnswers('AND name = $2', [{ id: 't9' }]), 'post', `${S}/templates`, NEW_TEMPLATE),
  withCase('create template: throws', 500, 'internal_error', dbThrows, 'post', `${S}/templates`, NEW_TEMPLATE),
  withCase('templates: throws', 500, 'internal_error', dbThrows, 'get', `${S}/templates`),
  withCase('template: not found', 404, 'not_found', sqlAnswers('WHERE st.id = $1', []), 'get', `${S}/templates/${T1}`),
  withCase('template: throws', 500, 'internal_error', dbThrows, 'get', `${S}/templates/${T1}`),
  withCase('update template: not found', 404, 'not_found', sqlAnswers('SELECT id FROM signature_templates WHERE id = $1', []), 'put', `${S}/templates/${T1}`, { name: 'Renamed' }),
  withCase('update template: name taken', 400, 'name_taken', sqlAnswers('AND id != $3', [{ id: 't9' }]), 'put', `${S}/templates/${T1}`, { name: 'Renamed' }),
  withCase('update template: nothing to change', 400, 'validation_failed', none, 'put', `${S}/templates/${T1}`, { other: 1 }),
  withCase('update template: throws', 500, 'internal_error', dbThrows, 'put', `${S}/templates/${T1}`, { name: 'Renamed' }),
  withCase('delete template: not found', 404, 'not_found', sqlAnswers('SELECT id FROM signature_templates WHERE id = $1', []), 'delete', `${S}/templates/${T1}`),
  withCase('delete template: someone\'s signature', 400, 'template_in_use', sqlAnswers('FROM user_signature_status WHERE current_template_id', [{ count: '2' }]), 'delete', `${S}/templates/${T1}`),
  withCase('delete template: in a campaign', 400, 'template_in_campaign', sqlAnswers('FROM signature_campaigns', [{ count: '1' }]), 'delete', `${S}/templates/${T1}`),
  withCase('delete template: throws', 500, 'internal_error', dbThrows, 'delete', `${S}/templates/${T1}`),
  // First template assignments
  withCase('legacy assign: no target type', 400, 'validation_failed', none, 'post', `${S}/assignments`, { template_id: T1 }),
  withCase('legacy assign: no template', 404, 'not_found', sqlAnswers('SELECT id, template_type FROM signature_templates', []), 'post', `${S}/assignments`, { template_id: T1, target_type: 'user' }),
  withCase('legacy assign: bad target type', 400, 'validation_failed', none, 'post', `${S}/assignments`, { template_id: T1, target_type: 'planet' }),
  withCase('legacy assign: throws', 500, 'internal_error', dbThrows, 'post', `${S}/assignments`, { template_id: T1, target_type: 'user' }),
  withCase('legacy assignments: throws', 500, 'internal_error', dbThrows, 'get', `${S}/assignments`),
  withCase('legacy unassign: not found', 404, 'not_found', sqlAnswers('DELETE FROM template_assignments', []), 'delete', `${S}/assignments/${A1}`),
  withCase('legacy unassign: throws', 500, 'internal_error', dbThrows, 'delete', `${S}/assignments/${A1}`),
  withCase('person signature: none', 404, 'not_found', sqlAnswers('FROM user_signature_status us', []), 'get', `${S}/users/${P1}`),
  withCase('person signature: throws', 500, 'internal_error', dbThrows, 'get', `${S}/users/${P1}`),
  // Assignment rules
  withCase('assignments: throws', 500, 'internal_error', throws(asg.getAssignments), 'get', A),
  withCase('assignment: not found', 404, 'not_found', fails(asg.getAssignment, null), 'get', `${A}/${A1}`),
  withCase('assignment: other organization', 403, 'forbidden', fails(asg.getAssignment, { ...ASSIGNMENT, ...OTHER_ORG }), 'get', `${A}/${A1}`),
  withCase('assignment: throws', 500, 'internal_error', throws(asg.getAssignment), 'get', `${A}/${A1}`),
  withCase('assign: no type', 400, 'validation_failed', none, 'post', A, { template_id: T1 }),
  withCase('assign: bad type', 400, 'validation_failed', none, 'post', A, { template_id: T1, assignment_type: 'planet' }),
  withCase('assign: throws', 500, 'internal_error', throws(asg.createAssignment), 'post', A, { template_id: T1, assignment_type: 'user' }),
  withCase('update assignment: not found', 404, 'not_found', fails(asg.getAssignment, null), 'put', `${A}/${A1}`, { is_active: false }),
  withCase('update assignment: other organization', 403, 'forbidden', fails(asg.getAssignment, { ...ASSIGNMENT, ...OTHER_ORG }), 'put', `${A}/${A1}`, { is_active: false }),
  withCase('update assignment: throws', 500, 'internal_error', throws(asg.updateAssignment), 'put', `${A}/${A1}`, { is_active: false }),
  withCase('delete assignment: not found', 404, 'not_found', fails(asg.getAssignment, null), 'delete', `${A}/${A1}`),
  withCase('delete assignment: other organization', 403, 'forbidden', fails(asg.getAssignment, { ...ASSIGNMENT, ...OTHER_ORG }), 'delete', `${A}/${A1}`),
  withCase('delete assignment: not deleted', 500, 'internal_error', fails(asg.deleteAssignment, false), 'delete', `${A}/${A1}`),
  withCase('delete assignment: throws', 500, 'internal_error', throws(asg.deleteAssignment), 'delete', `${A}/${A1}`),
  withCase('effective: none', 200, '', fails(asg.getEffectiveSignature, null), 'get', `${A}/user/${P1}/effective`),
  withCase('effective: other organization', 403, 'forbidden', fails(asg.getEffectiveSignature, { person_id: P1, ...OTHER_ORG }), 'get', `${A}/user/${P1}/effective`),
  withCase('effective: throws', 500, 'internal_error', throws(asg.getEffectiveSignature), 'get', `${A}/user/${P1}/effective`),
  withCase('effective all: throws', 500, 'internal_error', throws(asg.getAllEffectiveSignatures), 'get', `${A}/effective/all`),
  withCase('preview assignment: no type', 400, 'validation_failed', none, 'post', `${A}/preview`, {}),
  withCase('preview assignment: throws', 500, 'internal_error', throws(asg.previewAffectedUsers), 'post', `${A}/preview`, { assignment_type: 'user' }),
  withCase('targets: bad type', 400, 'validation_failed', none, 'get', `${A}/targets/planet`),
  withCase('targets: throws', 500, 'internal_error', throws(asg.getAvailableTargets), 'get', `${A}/targets/user`),
  // Deployment
  withCase('sync status: throws', 500, 'internal_error', throws(sync.getOrganizationSyncSummary), 'get', `${Y}/status`),
  withCase('sync people: throws', 500, 'internal_error', throws(sync.getUserSyncStatuses), 'get', `${Y}/users`),
  withCase('sync person: never synced', 200, '', fails(sync.getUserSyncStatus, null), 'get', `${Y}/users/${P1}`),
  withCase('sync person: other organization', 403, 'forbidden', fails(sync.getUserSyncStatus, { person_id: P1, ...OTHER_ORG }), 'get', `${Y}/users/${P1}`),
  withCase('sync person: throws', 500, 'internal_error', throws(sync.getUserSyncStatus), 'get', `${Y}/users/${P1}`),
  withCase('deploy: throws', 500, 'internal_error', throws(sync.syncOrganizationSignatures), 'post', `${Y}/deploy`),
  withCase('deploy all: throws', 500, 'internal_error', throws(sync.forceSyncAllUsers), 'post', `${Y}/deploy/all`),
  withCase('resync person: not deployed', 400, 'sync_failed', fails(sync.syncUserSignature, { success: false, person_id: P1, person_email: 'pat@example.com', status: 'failed', error: GOOGLE_TEXT }), 'post', `${Y}/users/${P1}`),
  withCase('resync person: throws', 500, 'internal_error', throws(sync.syncUserSignature), 'post', `${Y}/users/${P1}`),
  withCase('retry: none failed', 200, '', fails(sync.markFailedPending, 0), 'post', `${Y}/retry`),
  withCase('retry: throws', 500, 'internal_error', throws(sync.syncOrganizationSignatures), 'post', `${Y}/retry`),
  // Campaigns
  withCase('campaigns: throws', 500, 'internal_error', throws(camp.getCampaigns), 'get', C),
  withCase('campaign: not found', 404, 'not_found', fails(camp.getCampaign, null), 'get', `${C}/${C1}`),
  withCase('campaign: other organization', 403, 'forbidden', fails(camp.getCampaign, { ...CAMPAIGN, ...OTHER_ORG }), 'get', `${C}/${C1}`),
  withCase('campaign: throws', 500, 'internal_error', throws(camp.getCampaign), 'get', `${C}/${C1}`),
  withCase('create campaign: no dates', 400, 'validation_failed', none, 'post', C, { name: 'Launch', template_id: T1 }),
  withCase('create campaign: refused', 500, 'internal_error', throws(camp.createCampaign, 'End date must be after start date'), 'post', C, NEW_CAMPAIGN),
  withCase('update campaign: not found', 404, 'not_found', fails(camp.getCampaign, null), 'put', `${C}/${C1}`, { name: 'Renamed' }),
  withCase('update campaign: other organization', 403, 'forbidden', fails(camp.getCampaign, { ...CAMPAIGN, ...OTHER_ORG }), 'put', `${C}/${C1}`, { name: 'Renamed' }),
  withCase('update campaign: refused', 500, 'internal_error', throws(camp.updateCampaign, 'Template not found'), 'put', `${C}/${C1}`, { name: 'Renamed' }),
  withCase('delete campaign: not found', 404, 'not_found', fails(camp.getCampaign, null), 'delete', `${C}/${C1}`),
  withCase('delete campaign: other organization', 403, 'forbidden', fails(camp.getCampaign, { ...CAMPAIGN, ...OTHER_ORG }), 'delete', `${C}/${C1}`),
  withCase('delete campaign: not deleted', 400, 'not_deleted', fails(camp.deleteCampaign, false), 'delete', `${C}/${C1}`),
  withCase('delete campaign: active', 500, 'internal_error', throws(camp.deleteCampaign, 'Cannot delete active campaign. Cancel it first.'), 'delete', `${C}/${C1}`),
  ...(['launch', 'pause', 'resume', 'cancel'] as const).flatMap((action) => [
    withCase(`${action}: not found`, 404, 'not_found', fails(camp.getCampaign, null), 'post', `${C}/${C1}/${action}`),
    withCase(`${action}: other organization`, 404, 'not_found', fails(camp.getCampaign, { ...CAMPAIGN, ...OTHER_ORG }), 'post', `${C}/${C1}/${action}`),
    withCase(`${action}: refused`, 500, 'internal_error', throws(camp[`${action}Campaign`], `Cannot ${action} campaign with status 'completed'`), 'post', `${C}/${C1}/${action}`),
  ]),
  withCase('launch: scheduled', 200, '', fails(camp.launchCampaign, { ...CAMPAIGN, status: 'scheduled' }), 'post', `${C}/${C1}/launch`),
  withCase('campaign assignments: other organization', 404, 'not_found', fails(camp.getCampaign, { ...CAMPAIGN, ...OTHER_ORG }), 'get', `${C}/${C1}/assignments`),
  withCase('campaign assignments: throws', 500, 'internal_error', throws(camp.getCampaignAssignments), 'get', `${C}/${C1}/assignments`),
  withCase('add campaign assignment: not found', 404, 'not_found', fails(camp.getCampaign, null), 'post', `${C}/${C1}/assignments`, { assignment_type: 'user' }),
  withCase('add campaign assignment: no type', 400, 'validation_failed', none, 'post', `${C}/${C1}/assignments`, {}),
  withCase('add campaign assignment: bad type', 400, 'validation_failed', none, 'post', `${C}/${C1}/assignments`, { assignment_type: 'planet' }),
  withCase('add campaign assignment: refused', 500, 'internal_error', throws(camp.addCampaignAssignment, 'Assignment already exists'), 'post', `${C}/${C1}/assignments`, { assignment_type: 'user' }),
  withCase('remove campaign assignment: campaign not found', 404, 'not_found', fails(camp.getCampaign, null), 'delete', `${C}/${C1}/assignments/${X1}`),
  withCase('remove campaign assignment: not found', 404, 'not_found', fails(camp.removeCampaignAssignment, false), 'delete', `${C}/${C1}/assignments/${X1}`),
  withCase('remove campaign assignment: throws', 500, 'internal_error', throws(camp.removeCampaignAssignment), 'delete', `${C}/${C1}/assignments/${X1}`),
  withCase('affected people: not found', 404, 'not_found', fails(camp.getCampaign, null), 'get', `${C}/${C1}/affected-users`),
  withCase('affected people: throws', 500, 'internal_error', throws(camp.getCampaignAffectedUsers), 'get', `${C}/${C1}/affected-users`),
  withCase('stats: not found', 404, 'not_found', fails(camp.getCampaign, null), 'get', `${C}/${C1}/stats`),
  withCase('stats: throws', 500, 'internal_error', throws(camp.getCampaignStats), 'get', `${C}/${C1}/stats`),
  withCase('opens by day: not found', 404, 'not_found', fails(camp.getCampaign, null), 'get', `${C}/${C1}/opens-by-day`),
  withCase('opens by day: throws', 500, 'internal_error', throws(camp.getCampaignOpensByDay), 'get', `${C}/${C1}/opens-by-day`),
  withCase('geo: not found', 404, 'not_found', fails(camp.getCampaign, null), 'get', `${C}/${C1}/geo-distribution`),
  withCase('geo: throws', 500, 'internal_error', throws(camp.getCampaignGeoDistribution), 'get', `${C}/${C1}/geo-distribution`),
];

/** Every list, for the paging cases: a `limit` outside 1 to 500 or a cursor this server did not issue is 400. */
const LISTS = [
  `${S}/merge-fields/list`, `${S}/templates`, `${S}/assignments`, A, `${A}/effective/all`, `${A}/targets/user`,
  `${Y}/users`, C, `${C}/${C1}/assignments`, `${C}/${C1}/affected-users`, `${C}/${C1}/opens-by-day`, `${C}/${C1}/geo-distribution`,
];

/**
 * New with the move (list paging): before, these were ignored (200). Kept out
 * of the status table above, which is the same on main.
 */
const PAGING: Case[] = LISTS.flatMap((path) => [
  withCase(`${path}: bad limit`, 400, 'invalid_request', none, 'get', `${path}?limit=0`),
  withCase(`${path}: bad cursor`, 400, 'invalid_request', none, 'get', `${path}?cursor=nope`),
]);

const ALL = [...REFUSALS, ...SUCCESSES, ...OUTCOMES];

describe('signature routes: statuses (the same before and after the move)', () => {
  it.each(ALL.map((c) => [c.name, c] as const))('%s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
  });
});

describe('signature routes: core reply shapes', () => {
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
    expect(res.body.pagination).toBeUndefined();
  });

  it.each(PAGING.map((c) => [c.name, c] as const))('paging: %s', async (_n, c) => {
    const res = await c.call();
    expect(res.status).toBe(c.status);
    expect(res.body.error.code).toBe(c.code);
  });

  it('a member is refused with the route\'s own permission named', async () => {
    for (const [verb, path, perm, body] of ROUTES) {
      const res = await send(verb, path, 'member', body);
      expect({ path, permission: res.body.error?.details?.permission }).toEqual({ path, permission: perm });
    }
  });

  it('a server error sends fixed text and logs the organization only, never what was caught', async () => {
    const serverErrors = OUTCOMES.filter((o) => o.status === 500);
    expect(serverErrors.length).toBeGreaterThan(40);
    for (const c of serverErrors) {
      logged.error.mockClear();
      const res = await c.call();
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('does not exist');
      expect(text).not.toContain('Cannot ');
      expect(text).not.toContain('already exists');
      expect(logged.error).toHaveBeenCalled();
      for (const call of logged.error.mock.calls) {
        expect(typeof call[0]).toBe('string');
        expect(call.slice(1)).toEqual([{ organizationId: 'org-1' }]);
      }
    }
  });

  it('a validation refusal names the field and the rule, never the value', async () => {
    const res = await send('post', `${S}/templates`, 'admin', { html_content: '<p>secret-ish</p>' });
    expect(res.body).toEqual({ error: {
      code: 'validation_failed',
      message: 'Name and html_content are required',
      details: { fields: [{ field: 'name', message: 'Name and html_content are required' }] },
    } });
  });

  it('templates: the list is paged in the query (one more row than the page, ties broken by id); writes answer the row', async () => {
    const res = await send('get', `${S}/templates?limit=2`, 'admin');
    expect(res.body).toEqual({ data: [{ id: T1 }, { id: 't2' }], next_cursor: expect.any(String) });
    const call = query.mock.calls.find((c) => String(c[0]).includes('FROM signature_templates st'))!;
    expect(call[0]).toMatch(/ORDER BY st\.is_default DESC, st\.created_at DESC, st\.id LIMIT \$2 OFFSET \$3/);
    expect(call[1]).toEqual(['org-1', 3, 0]);
    expect(query.mock.calls.some((c) => String(c[0]).includes('COUNT(*) FROM ('))).toBe(false);

    expect((await send('post', `${S}/templates`, 'admin', NEW_TEMPLATE)).body).toEqual({ data: TEMPLATE });
    expect((await send('get', `${S}/templates/${T1}`, 'admin')).body).toEqual({ data: TEMPLATE });
    expect((await send('put', `${S}/templates/${T1}`, 'admin', { name: 'Renamed' })).body).toEqual({ data: { ...TEMPLATE, name: 'Renamed' } });
    expect((await send('delete', `${S}/templates/${T1}`, 'admin')).body).toEqual({ data: { deleted: true, id: T1 } });
  });

  it('templates: a template in use is refused with the count in details', async () => {
    sqlAnswers('FROM user_signature_status WHERE current_template_id', [{ count: '2' }])();
    const res = await send('delete', `${S}/templates/${T1}`, 'admin');
    expect(res.body.error).toMatchObject({ code: 'template_in_use', details: { usage_count: 2 } });
    expect(res.body.error.message).toMatch(/signature of 2 people/);
  });

  it('merge fields, validation and preview', async () => {
    expect((await send('get', `${S}/merge-fields`, 'admin')).body).toEqual({ data: { Personal: [{ key: 'first_name', label: 'First name' }] } });
    const list = await send('get', `${S}/merge-fields/list?limit=2`, 'admin');
    expect(list.body.data).toHaveLength(2);
    expect(list.body.next_cursor).toEqual(expect.any(String));
    expect((await send('post', `${S}/templates/validate`, 'admin', { html_content: 'x' })).body)
      .toEqual({ data: { merge_fields: ['first_name', 'shoe_size'], invalid_fields: ['shoe_size'], is_valid: false } });
    expect((await send('post', `${S}/templates/preview`, 'admin', { html_content: 'x' })).body)
      .toEqual({ data: { html: '<p>Pat</p>', plain_text: 'Pat', tracking_enabled: false, tracking_info: null } });
  });

  it('first template assignments: list paged in the query; delete and the person\'s signature', async () => {
    const res = await send('get', `${S}/assignments?limit=1`, 'admin');
    expect(res.body).toEqual({ data: [LEGACY], next_cursor: expect.any(String) });
    const call = query.mock.calls.find((c) => String(c[0]).includes('FROM template_assignments ta'))!;
    expect(call[0]).toMatch(/ORDER BY ta\.priority ASC, ta\.created_at DESC, ta\.id LIMIT \$2 OFFSET \$3/);
    expect(call[1]).toEqual(['org-1', 2, 0]);
    expect((await send('post', `${S}/assignments`, 'admin', { template_id: T1, target_type: 'user' })).body).toEqual({ data: LEGACY });
    expect((await send('delete', `${S}/assignments/${A1}`, 'admin')).body).toEqual({ data: { deleted: true, id: A1 } });
    expect((await send('get', `${S}/users/${P1}`, 'admin')).body).toEqual({ data: { person_id: P1, current_template_id: T1, template_name: 'Standard', sync_status: 'synced' } });
  });

  it('assignment rules: lists page in the query or in memory; writes answer the rule', async () => {
    const res = await send('get', `${A}?template_id=${T1}&include_details=true&limit=1`, 'admin');
    expect(res.body).toEqual({ data: [ASSIGNMENT], next_cursor: expect.any(String) });
    expect(asg.getAssignments).toHaveBeenCalledWith('org-1', expect.objectContaining({ templateId: T1, includeDetails: true, page: { limit: 2, offset: 0 } }));
    const all = await send('get', `${A}/effective/all?limit=1`, 'admin');
    expect(all.body.next_cursor).toEqual(expect.any(String));
    expect(asg.getAllEffectiveSignatures).toHaveBeenCalledWith('org-1', { limit: 2, offset: 0 });
    const targets = await send('get', `${A}/targets/user?limit=2`, 'admin');
    expect(targets.body.data).toEqual([{ id: X1, name: 'One' }, { id: 'x2', name: 'Two' }]);
    const second = await send('get', `${A}/targets/user?limit=2&cursor=${targets.body.next_cursor}`, 'admin');
    expect(second.body).toEqual({ data: [{ id: 'x3', name: 'Three' }], next_cursor: null });
    // GET /targets (the target kinds, unreachable behind GET /:id) is gone: `targets` is not an assignment id.
    const kinds = await send('get', `${A}/targets`, 'admin');
    expect([kinds.status, kinds.body.error.code]).toEqual([400, 'invalid_id']);
    expect(asg.getAssignment).not.toHaveBeenCalled();

    expect((await send('get', `${A}/${A1}`, 'admin')).body).toEqual({ data: ASSIGNMENT });
    expect((await send('post', A, 'admin', { template_id: T1, assignment_type: 'user' })).body).toEqual({ data: ASSIGNMENT });
    expect((await send('put', `${A}/${A1}`, 'admin', { is_active: false })).body).toEqual({ data: { ...ASSIGNMENT, is_active: false } });
    expect((await send('delete', `${A}/${A1}`, 'admin')).body).toEqual({ data: { deleted: true, id: A1 } });
    expect((await send('post', `${A}/preview`, 'admin', { assignment_type: 'user' })).body)
      .toEqual({ data: { people: [{ person_id: P1 }, { person_id: 'p2' }], count: 2 } });
    asg.getEffectiveSignature.mockResolvedValue(null);
    expect((await send('get', `${A}/user/${P1}/effective`, 'admin')).body).toEqual({ data: null });
  });

  it('deployment: the people list is paged in the query; results answer counts', async () => {
    const res = await send('get', `${Y}/users?status=failed&search=pat&limit=1`, 'admin');
    expect(res.body).toEqual({ data: [{ id: P1 }], next_cursor: expect.any(String) });
    expect(sync.getUserSyncStatuses).toHaveBeenCalledWith('org-1', { status: 'failed', search: 'pat', limit: 2, offset: 0 });
    expect((await send('get', `${Y}/status`, 'admin')).body).toEqual({ data: { person_count: 3, synced: 2, failed: 1 } });
    const counts = { person_count: 3, success_count: 2, failure_count: 1, skipped_count: 0 };
    expect((await send('post', `${Y}/deploy`, 'admin')).body).toEqual({ data: counts });
    expect((await send('post', `${Y}/deploy/all`, 'admin')).body).toEqual({ data: counts });
    expect((await send('post', `${Y}/retry`, 'admin')).body).toEqual({ data: { retried: 2, success_count: 2, failure_count: 1 } });
    expect(sync.markFailedPending).toHaveBeenCalledWith('org-1');
    sync.markFailedPending.mockResolvedValue(0);
    expect((await send('post', `${Y}/retry`, 'admin')).body).toEqual({ data: { retried: 0, success_count: 0, failure_count: 0 } });
    sync.getUserSyncStatus.mockResolvedValue(null);
    expect((await send('get', `${Y}/users/${P1}`, 'admin')).body).toEqual({ data: null });
  });

  it('deployment: one person\'s failed sync names the person; the reason is fixed text, never what Google said', async () => {
    sync.syncUserSignature.mockResolvedValue({ success: false, person_id: P1, person_email: 'pat@example.com', status: 'failed', error: GOOGLE_TEXT });
    const res = await send('post', `${Y}/users/${P1}`, 'admin');
    expect(res.body).toEqual({ error: {
      code: 'sync_failed', message: 'The signature could not be synced.', details: { person_id: P1, person_email: 'pat@example.com', status: 'failed' },
    } });
    sync.syncUserSignature.mockResolvedValue({ success: false, person_id: P1, person_email: 'pat@example.com', status: 'error', error: 'Template not found' });
    expect((await send('post', `${Y}/users/${P1}`, 'admin')).body.error.message).toBe('Template not found');
    sync.syncUserSignature.mockResolvedValue({ success: true, person_id: P1, person_email: 'pat@example.com', status: 'synced' });
    expect((await send('post', `${Y}/users/${P1}`, 'admin')).body).toEqual({ data: { success: true, person_id: P1, person_email: 'pat@example.com', status: 'synced' } });
  });

  it('campaigns: lists page in the query or in memory; actions answer the campaign', async () => {
    const res = await send('get', `${C}?include_details=true&limit=1`, 'admin');
    expect(res.body).toEqual({ data: [CAMPAIGN], next_cursor: expect.any(String) });
    expect(camp.getCampaigns).toHaveBeenCalledWith('org-1', expect.objectContaining({ includeDetails: true, page: { limit: 2, offset: 0 } }));
    expect((await send('get', `${C}/${C1}/assignments`, 'admin')).body).toEqual({ data: [{ id: X1, assignment_type: 'user' }], next_cursor: null });
    expect(camp.getCampaignAssignments).toHaveBeenCalledWith(C1, { limit: 101, offset: 0 });
    const people = await send('get', `${C}/${C1}/affected-users?limit=2`, 'admin');
    expect(people.body.data).toEqual([{ person_id: P1 }, { person_id: 'p2' }]);
    expect((await send('get', `${C}/${C1}/affected-users?limit=2&cursor=${people.body.next_cursor}`, 'admin')).body)
      .toEqual({ data: [{ person_id: 'p3' }], next_cursor: null });
    expect((await send('get', `${C}/${C1}/opens-by-day`, 'admin')).body).toEqual({ data: [{ day: '2026-12-01', total_opens: 4, unique_opens: 2 }], next_cursor: null });
    expect((await send('get', `${C}/${C1}/geo-distribution`, 'admin')).body).toEqual({ data: [{ country_code: 'CA', opens: 4, percentage: 100 }], next_cursor: null });
    expect((await send('get', `${C}/${C1}/stats`, 'admin')).body).toEqual({ data: { total_opens: 4, unique_opens: 2 } });

    expect((await send('post', C, 'admin', NEW_CAMPAIGN)).body).toEqual({ data: CAMPAIGN });
    expect((await send('get', `${C}/${C1}`, 'admin')).body).toEqual({ data: CAMPAIGN });
    expect((await send('put', `${C}/${C1}`, 'admin', { name: 'Renamed' })).body).toEqual({ data: { ...CAMPAIGN, name: 'Renamed' } });
    expect((await send('delete', `${C}/${C1}`, 'admin')).body).toEqual({ data: { deleted: true, id: C1 } });
    expect((await send('post', `${C}/${C1}/pause`, 'admin')).body).toEqual({ data: { ...CAMPAIGN, status: 'paused' } });
    expect((await send('post', `${C}/${C1}/resume`, 'admin')).body).toEqual({ data: { ...CAMPAIGN, status: 'active' } });
    expect((await send('post', `${C}/${C1}/cancel`, 'admin')).body).toEqual({ data: { ...CAMPAIGN, status: 'cancelled' } });
    expect((await send('post', `${C}/${C1}/assignments`, 'admin', { assignment_type: 'user' })).body).toEqual({ data: { id: X1, assignment_type: 'user' } });
    expect((await send('delete', `${C}/${C1}/assignments/${X1}`, 'admin')).body).toEqual({ data: { deleted: true, id: X1 } });
  });

  it('campaigns: launch answers the campaign and the people queued for the next sync', async () => {
    const live = await send('post', `${C}/${C1}/launch`, 'admin');
    expect(live.body).toEqual({ data: { campaign: { ...CAMPAIGN, status: 'active' }, queued_person_count: 3 } });
    expect(sync.markUsersPending).toHaveBeenCalledWith([P1, 'p2', 'p3']);
    sync.markUsersPending.mockClear();
    camp.launchCampaign.mockResolvedValue({ ...CAMPAIGN, status: 'scheduled' });
    expect((await send('post', `${C}/${C1}/launch`, 'admin')).body).toEqual({ data: { campaign: { ...CAMPAIGN, status: 'scheduled' }, queued_person_count: 0 } });
    expect(sync.markUsersPending).not.toHaveBeenCalled();
  });

  it('campaigns: a change the campaign\'s state does not allow is a 409 with a code, not logged as a failure', async () => {
    camp.launchCampaign.mockRejectedValue(new CampaignRefusal(409, 'invalid_status', 'Only a draft or scheduled campaign can be launched.'));
    const res = await send('post', `${C}/${C1}/launch`, 'admin');
    expect([res.status, res.body]).toEqual([409, { error: { code: 'invalid_status', message: 'Only a draft or scheduled campaign can be launched.' } }]);
    expect(logged.error).not.toHaveBeenCalled();
    // Anything else is a real failure: a 500 in fixed text.
    camp.launchCampaign.mockRejectedValue(new Error(DB_TEXT));
    const failed = await send('post', `${C}/${C1}/launch`, 'admin');
    expect([failed.status, failed.body.error]).toEqual([500, { code: 'internal_error', message: 'Failed to launch campaign' }]);
  });
});

/**
 * Bulk operations take and send snake_case fields only: the CSV files people
 * upload and download, the requests and replies of /api/v1/bulk, the rows and
 * jobs that are stored, and the Socket.IO messages.
 *
 * The real router, CSV parser, service, queue service, worker and gateway run;
 * the database, Bull, Google and socket.io's server are stand-ins that record what they
 * are given.
 */
import { jest, describe, it, expect, beforeEach, afterAll } from '@jest/globals';
import { EventEmitter } from 'node:events';
import express from 'express';
import request from 'supertest';
import { targetRuleAllowsAll } from './helpers/target-rule.js';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ID = '40000000-0000-4000-8000-000000000001';
const P = '40000000-0000-4000-8000-000000000003';
const G = '40000000-0000-4000-8000-000000000004';
const AT = new Date('2026-12-01T00:00:00Z');

/** One operation and one saved template, with every column of their tables. */
const OPERATION: Row = {
  id: ID, organization_id: ORG, operation_type: 'user_update', operation_name: 'Moves', status: 'processing', total_items: 4, processed_items: 2,
  success_count: 1, failure_count: 1, input_data: { items: [] }, results: [], error_message: 'Stopped', created_by: P, created_at: AT, started_at: AT, completed_at: AT,
};
const TEMPLATE: Row = {
  id: ID, organization_id: ORG, name: 'Starters', description: 'New people', operation_type: 'user_create', template_data: [{ email: 'a@example.test' }],
  created_by: P, created_at: AT, updated_at: AT,
};
const GROUP: Row = { id: G, name: 'Sales', external_id: 'g-ext', external_source: 'google_workspace', is_system: false };

let operation: Row;
const sent: Array<{ sql: string; params: any[] }> = [];
const query = async (text: string, params: any[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  const rows = /bulk_operation_templates/.test(sql) ? [TEMPLATE]
    : /bulk_operations/.test(sql) ? [operation]
      : /FROM person_directory/.test(sql) ? [{ id: P, email: 'pat@example.test', role: null, google_workspace_id: 'g-pat', account_id: null }]
        : /FROM groups/.test(sql) ? [GROUP]
          : /FROM group_members/.test(sql) ? [{ membership_source: 'synced' }]
            : /organization_modules/.test(sql) ? [{ is_enabled: true }] : [];
  return { rows, rowCount: 1 };
};
const fn = (value?: unknown) => jest.fn<(...a: any[]) => Promise<any>>(async () => value);
const createPerson = fn(P);
const updatePerson = fn();
const google = { updateUser: fn({ success: true }), suspendUser: fn({ success: true }), addUserToGroup: fn({ success: true }), removeUserFromGroup: fn({ success: true }) };
const batch = { successCount: 1, failureCount: 0, results: [{ id: 'pat@example.test', success: true }] };
const googleBatch = {
  bulkUpdateUsers: fn(batch), bulkSuspendUsers: fn(batch), bulkMoveToOU: fn(batch), estimateOperationTime: () => ({ estimatedSeconds: 9 }),
};
const queued = fn({ id: 1 });
let runJob: ((job: any) => Promise<any>) | undefined;
const audit = fn();

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query, inTransaction: async (work: () => Promise<unknown>) => work() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: google }));
jest.unstable_mockModule('../services/google-workspace-batch.service.js', () => ({ googleWorkspaceBatchService: googleBatch }));
jest.unstable_mockModule('../services/security-audit.service.js', () => ({ securityAudit: { log: audit } }));
jest.unstable_mockModule('bull', () => ({
  default: class {
    on(): void { /* the real queue logs a finished or failed job */ }
    add(...args: any[]) { return queued(...args); }
    process(run: any): void { runJob = run; }
  },
}));
jest.unstable_mockModule('../lib/person-store.js', () => ({ createPerson, updatePerson, setPlatformState: fn() }));
jest.unstable_mockModule('../lib/group-members.js', () => ({ addGroupMember: fn(), removeGroupMember: fn() }));
jest.unstable_mockModule('../lib/accounts.js', () => ({ suspendAccount: fn() }));
jest.unstable_mockModule('../lib/session-gate.js', () => ({ endSessions: fn(), accessEvents: new EventEmitter() }));
jest.unstable_mockModule('../lib/account-guard.js', () => targetRuleAllowsAll);
jest.unstable_mockModule('../middleware/socket-auth.js', () => ({
  authenticateSocketHandshake: async () => ({ id: P, email: 'ada@example.test', organizationId: ORG, role: 'admin' }),
}));
let permissions: string[];
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: P, email: 'ada@example.test', organizationId: ORG, permissions };
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: session, authenticateToken: session }));

/** Stands in for socket.io's Server: records what is sent to each room. */
const roomMessages: Array<{ room: string; event: string; data: any }> = [];
let onConnection: ((socket: any) => void) | undefined;
jest.unstable_mockModule('socket.io', () => ({
  Server: class {
    use(): void { /* the handshake is covered by socket-handshake-auth.test.ts */ }
    on(event: string, run: any): void { if (event === 'connection') onConnection = run; }
    to(room: string) { return { emit: (event: string, data: any) => { roomMessages.push({ room, event, data }); } }; }
  },
}));

const { default: router } = await import('../routes/bulk-operations.routes.js');
const { bulkOperationWorker } = await import('../workers/bulk-operation.worker.js');
const { BulkOperationsGateway } = await import('../websocket/bulk-operations.gateway.js');
const { bulkOperationsService } = await import('../services/bulk-operations.service.js');
const { csvParserService } = await import('../services/csv-parser.service.js');
const { bulkTemplate, bulkValidationRules } = await import('../lib/bulk-fields.js');

bulkOperationWorker.start();
const gateway = new BulkOperationsGateway({} as any);
afterAll(() => gateway.close());

const app = express();
app.use(express.json());
app.use(session);
app.use('/bulk', router);

type Verb = 'get' | 'post' | 'put' | 'delete';
const send = (verb: Verb, path: string, body?: object) => {
  const call = request(app)[verb](`/bulk${path}`);
  return body ? call.send(body) : call;
};
const upload = (operationType: string, csv: string) =>
  request(app).post('/bulk/upload').field('operation_type', operationType).attach('file', Buffer.from(csv), { filename: 'people.csv', contentType: 'text/csv' });
/** The names in a value, however deep, sorted. */
function namesOf(value: unknown): string {
  const all = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.flatMap(all);
    if (!v || typeof v !== 'object') return [];
    return Object.entries(v).flatMap(([key, inner]) => [key, ...all(inner)]);
  };
  return [...new Set(all(value))].sort().join(' ');
}

beforeEach(() => {
  jest.clearAllMocks();
  sent.length = 0;
  roomMessages.length = 0;
  operation = { ...OPERATION };
  permissions = ['admin:full'];
});

const TYPES = ['user_update', 'user_create', 'group_membership_add', 'group_membership_remove', 'user_suspend', 'user_delete'];
const HEADERS: Record<string, string> = {
  user_update: 'email,first_name,last_name,department,job_title_name,organizational_unit,action',
  user_create: 'email,first_name,last_name,password,department,job_title_name,organizational_unit',
  group_membership_add: 'group_email,person_email',
  group_membership_remove: 'group_email,person_email',
  user_suspend: 'email',
  user_delete: 'email,action',
};

describe('the CSV file', () => {
  it.each(TYPES)('%s: the downloaded template has the new headers, and uploading it as it is reads every column', async (type) => {
    const template = await send('get', `/template/${type}`);
    const [header, example] = template.text.split('\n');
    expect([template.status, header]).toEqual([200, HEADERS[type]]);

    // A file of one column has no delimiter to recognise, so it is sent with a second one.
    const alone = !header.includes(',');
    const res = await upload(type, alone ? `${header},note\n${example},x\n` : template.text);
    expect([res.status, res.body.data.valid, res.body.data.errors]).toEqual([200, true, []]);
    expect(res.body.data.meta).toEqual({ total_rows: 1, valid_rows: 1, error_rows: 0 });
    const names = header.split(',');
    expect(res.body.data.headers).toEqual(alone ? [...names, 'note'] : names);
    // No column of the template is dropped, and each keeps its own value.
    expect(res.body.data.rows[0]).toMatchObject(Object.fromEntries(names.map((name, i) => [name, example.split(',')[i]])));
    // The template, the checks and the parser agree on the columns.
    expect(bulkValidationRules(type).map((rule) => rule.field)).toEqual(names);
    expect(csvParserService.generateTemplate(type)).toBe(bulkTemplate(type));
  });

  it('has no template or checks for an unknown type', async () => {
    expect((await send('get', '/template/nope')).status).toBe(404);
    expect((await send('get', '/template/constructor')).status).toBe(404);
    expect(bulkValidationRules('nope')).toEqual([]);
  });

  it('a problem in a row names the column by its new name', async () => {
    const people = await upload('user_create', 'email,first_name,last_name\nnot-an-address,,\n');
    expect([people.status, people.body.data.valid, people.body.data.errors]).toEqual([200, false, [
      { row: 2, column: 'email', message: 'email must be a valid email address' },
      { row: 2, column: 'first_name', message: 'first_name is required' },
      { row: 2, column: 'last_name', message: 'last_name is required' },
    ]]);
    expect(people.body.data.meta).toEqual({ total_rows: 1, valid_rows: 0, error_rows: 3 });
    const groups = await upload('group_membership_add', 'group_email,person_email\n,nobody\n');
    expect(groups.body.data.errors).toEqual([
      { row: 2, column: 'group_email', message: 'group_email is required' },
      { row: 2, column: 'person_email', message: 'person_email must be a valid email address' },
    ]);
  });

  const OLD_HEADERS: Array<[string, string, string]> = [
    ['user_update', 'firstName', 'first_name'], ['user_update', 'lastName', 'last_name'], ['user_update', 'organizationalUnit', 'organizational_unit'],
    ['user_create', 'firstName', 'first_name'], ['user_create', 'lastName', 'last_name'], ['user_create', 'organizationalUnit', 'organizational_unit'],
    ['user_update', 'given_name', 'first_name'], ['user_update', 'family_name', 'last_name'],
    ['user_update', 'orgUnitPath', 'organizational_unit'], ['user_update', 'org_unit_path', 'organizational_unit'],
    ['user_update', 'First Name', 'first_name'], ['user_update', 'LAST_NAME', 'last_name'],
    ['user_update', 'title', 'job_title_name'], ['user_create', 'Title', 'job_title_name'],
    ['group_membership_add', 'groupEmail', 'group_email'], ['group_membership_add', 'userEmail', 'person_email'],
    ['group_membership_remove', 'groupEmail', 'group_email'], ['group_membership_remove', 'user_email', 'person_email'],
  ];
  it.each(OLD_HEADERS)('%s: a file with the column "%s" is refused and told to use %s', async (type, old, use) => {
    // Every other column is right and the old one stands beside the new one: it is still not read past.
    const columns = [...HEADERS[type].split(','), old];
    const res = await upload(type, `${columns.join(',')}\n${columns.map((c) => (/email/i.test(c) ? 'a@example.test' : 'x')).join(',')}\n`);
    const message = `${old} is no longer accepted; use ${use}.`;
    expect([res.status, res.body]).toEqual([400, { error: { code: 'validation_failed', message, details: { fields: [{ field: old, message }] } } }]);
  });

  it('names every old column of the file at once', async () => {
    const res = await upload('user_create', 'email,firstName,lastName,department\na@example.test,A,B,Ops\n');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('firstName is no longer accepted; use first_name. lastName is no longer accepted; use last_name.');
    expect(res.body.error.details.fields.map((f: Row) => f.field)).toEqual(['firstName', 'lastName']);
  });

  it('an old name that means nothing to the operation is ignored, like any other extra column', async () => {
    const res = await upload('user_suspend', 'email,firstName\na@example.test,A\n');
    expect([res.status, res.body.data.rows]).toEqual([200, [{ email: 'a@example.test', action: 'suspend' }]]);
  });

  it('reading a file counts its rows before they are checked', () => {
    expect(csvParserService.parseCSV('email,action\na@example.test,x\n').meta).toEqual({ total_rows: 1, valid_rows: 1, error_rows: 0 });
  });

  it('an export has the headers it was given', async () => {
    const res = await send('post', '/export', { data: [{ first_name: 'Pat', email: 'pat@example.test' }], headers: ['email', 'first_name'], filename: 'people.csv' });
    expect(res.text.split('\r\n')).toEqual(['email,first_name', 'pat@example.test,Pat']);
  });
});

const PERSON = { email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', organizational_unit: '/Ops', department: 'Ops', job_title_name: 'Lead' };
const OPERATION_NAMES = 'completed_at created_at created_by error_message failure_count id input_data items operation_name operation_type organization_id processed_items results started_at status success_count total_items';
const TEMPLATE_NAMES = 'created_at created_by description email id name operation_type organization_id template_data updated_at';
const SYNC_NAMES = 'failure_count google_workspace_results local_results success_count synced total_items';
const REPLIES: Array<[Verb, string, object | undefined, string]> = [
  ['post', '/preview', { operation_type: 'user_update', items: [{ first_name: 'Pat' }] }, 'estimated_time first_name operation_type sample_items total_items'],
  ['post', '/execute', { operation_type: 'user_update', items: [PERSON] }, 'bulk_operation_id status total_items'],
  ['get', `/status/${ID}`, undefined, OPERATION_NAMES.replace('processed_items', 'processed_items progress')],
  ['get', '/history', undefined, OPERATION_NAMES],
  ['post', '/templates', { name: 'Starters', operation_type: 'user_create', template_data: [PERSON] }, TEMPLATE_NAMES],
  ['get', '/templates', undefined, TEMPLATE_NAMES],
  ['get', `/templates/${ID}`, undefined, TEMPLATE_NAMES],
  ['put', `/templates/${ID}`, { template_data: [PERSON] }, TEMPLATE_NAMES],
  ['delete', `/templates/${ID}`, undefined, 'deleted id'],
  ['post', '/sync/users', { items: [PERSON] }, 'estimated_time failure_count google_workspace_results gw_estimate_seconds local_estimate_seconds local_results success_count synced total_estimate_minutes total_estimate_seconds total_items'],
  ['post', '/sync/suspend', { person_emails: [PERSON.email] }, SYNC_NAMES],
  ['post', '/sync/move-ou', { person_emails: [PERSON.email], target_organizational_unit: '/Ops' }, SYNC_NAMES.replace('synced', 'synced target_organizational_unit')],
  ['post', '/sync/group-members', { operations: [{ person_email: PERSON.email, group_id: G, operation: 'add' }] }, SYNC_NAMES.replace('total_items', 'total_operations')],
  ['get', '/sync/estimate?item_count=100', undefined, 'gw_estimate_seconds local_estimate_seconds total_estimate_minutes total_estimate_seconds'],
];

describe('every reply has the snake_case names', () => {
  it.each(REPLIES)('%s %s', async (verb, path, body, names) => {
    const res = await send(verb, path, body);
    expect([res.status, res.body.error]).toEqual([200, undefined]);
    expect(namesOf(res.body.data)).toBe(names);
  });
  // Each value stands under its own name, not only a name that exists.
  it('the values are the ones the names say', async () => {
    expect((await send('get', `/status/${ID}`)).body.data).toEqual({ ...JSON.parse(JSON.stringify(OPERATION)), progress: 50 });
    expect((await send('get', `/templates/${ID}`)).body.data).toEqual(JSON.parse(JSON.stringify(TEMPLATE)));
    expect((await send('get', '/sync/estimate?item_count=100&sync_to_google_workspace=true')).body.data)
      .toEqual({ local_estimate_seconds: 2, gw_estimate_seconds: 9, total_estimate_seconds: 11, total_estimate_minutes: 1 });
    expect((await send('post', '/sync/move-ou', { person_emails: [PERSON.email], target_organizational_unit: '/Ops' })).body.data).toEqual({
      total_items: 1, target_organizational_unit: '/Ops', failure_count: 0,
      local_results: { success_count: 1, failure_count: 0 }, google_workspace_results: { success_count: 1, failure_count: 0, synced: true },
    });
  });
  it.each([
    ['/preview', {}, 'operation_type', 'Invalid request body'],
    ['/preview', { operation_type: 'nope', items: [] }, 'operation_type', expect.stringMatching(/^Unknown operation type/)],
    ['/execute', {}, 'operation_type', 'Invalid request body'],
    ['/execute', { operation_type: 'nope', items: [{}] }, 'operation_type', expect.stringMatching(/^Unknown operation type/)],
    ['/templates', { name: 'T' }, 'operation_type', 'name, operation_type and template_data are required'],
    ['/templates', { name: 'T', operation_type: 'user_update' }, 'template_data', 'name, operation_type and template_data are required'],
    ['/sync/suspend', {}, 'person_emails', 'person_emails array is required and must not be empty'],
    ['/sync/move-ou', {}, 'person_emails', 'person_emails array is required and must not be empty'],
    ['/sync/move-ou', { person_emails: ['a@example.test'] }, 'target_organizational_unit', 'target_organizational_unit is required'],
  ])('%s %j: the refusal names %s', async (path, body, field, message) => {
    const res = await send('post', path, body);
    expect([res.status, res.body.error.code, res.body.error.details.fields]).toEqual([400, 'validation_failed', [{ field, message }]]);
  });
  it('an upload without a type, an estimate without a count and an incomplete membership say what is missing', async () => {
    const file = await request(app).post('/bulk/upload').attach('file', Buffer.from('email\n'), 'a.csv');
    expect(file.body.error.details.fields[0].field).toBe('operation_type');
    expect((await send('get', '/sync/estimate')).body.error.details.fields[0]).toEqual({ field: 'item_count', message: 'item_count must be a positive number' });
    for (const operation of [{ group_id: G, operation: 'add' }, { person_email: PERSON.email, operation: 'add' }]) {
      const res = await send('post', '/sync/group-members', { operations: [operation] });
      expect([res.status, res.body.error.message]).toEqual([400, 'Each operation must have person_email, group_id, and operation (add/remove)']);
    }
  });
});

describe('what is sent is read, stored and queued under the new names', () => {
  it('an operation: the row, and the job the worker takes', async () => {
    operation = { ...OPERATION, input_data: { items: [PERSON] } };
    expect((await send('post', '/execute', { operation_type: 'user_update', operation_name: 'Moves', items: [PERSON] })).status).toBe(200);
    const insert = sent.find((q) => /INSERT INTO bulk_operations/.test(q.sql))!;
    expect(insert.params).toEqual([ORG, 'user_update', 'Moves', 'pending', 1, JSON.stringify({ items: [PERSON] }), P]);
    // The operation's id is also the job's, so one operation is never queued twice.
    expect(queued.mock.calls[0]).toEqual([
      { bulk_operation_id: ID, organization_id: ORG, operation_type: 'user_update', items: [PERSON], options: {} },
      expect.objectContaining({ jobId: ID }),
    ]);
  });

  it('a template', async () => {
    await send('post', '/templates', { name: 'Starters', operation_type: 'user_create', template_data: [PERSON] });
    await send('put', `/templates/${ID}`, { template_data: [PERSON] });
    const [insert, update] = sent.filter((q) => /^(INSERT|UPDATE)/.test(q.sql));
    expect(insert.params).toEqual([ORG, 'Starters', null, 'user_create', JSON.stringify([PERSON]), P]);
    expect(update.params).toEqual([ID, JSON.stringify([PERSON])]);
  });

  it('a sync of people, a suspension, a move and a membership reach Helios and Google', async () => {
    await send('post', '/sync/users', { items: [{ ...PERSON, manager_email: 'boss@example.test', google_workspace_id: 'g-pat' }] });
    expect(updatePerson).toHaveBeenCalledWith(P, { first_name: 'Pat', last_name: 'Lee', department: 'Ops', job_title_name: 'Lead', organizational_unit: '/Ops' });
    expect(googleBatch.bulkUpdateUsers.mock.calls[0][1]).toEqual([{ email: PERSON.email, googleWorkspaceId: 'g-pat', updates: {
      firstName: 'Pat', lastName: 'Lee', job_title_name: 'Lead', department: 'Ops', managerEmail: 'boss@example.test', organizationalUnit: '/Ops',
    } }]);
    // Without Google the estimate leaves Google's time out.
    const local = await send('post', '/sync/users', { items: [PERSON], sync_to_google_workspace: false });
    expect(local.body.data.estimated_time.gw_estimate_seconds).toBe(0);
    await send('post', '/sync/suspend', { person_emails: [PERSON.email] });
    expect(googleBatch.bulkSuspendUsers.mock.calls[0].slice(0, 2)).toEqual([ORG, [PERSON.email]]);
    await send('post', '/sync/move-ou', { person_emails: [PERSON.email], target_organizational_unit: '/New' });
    expect(googleBatch.bulkMoveToOU.mock.calls[0].slice(0, 3)).toEqual([ORG, [PERSON.email], '/New']);
  });

  it.each(['add', 'remove'] as const)('a membership synced with "%s"', async (operation) => {
    // Only what each row is given: the change itself is covered by the worker's tests below.
    const change = jest.spyOn(bulkOperationsService as any, operation === 'add' ? 'addGroupMember' : 'removeGroupMember')
      .mockImplementation(async () => ({ google_workspace: 'added' }));
    const linked = await send('post', '/sync/group-members', { operations: [{ person_email: PERSON.email, group_id: G, operation }] });
    expect(change.mock.calls).toEqual([[{ person_email: PERSON.email, group_id: G }, ORG]]);
    expect(linked.body.data).toEqual({
      total_operations: 1, failure_count: 0, local_results: { success_count: 1, failure_count: 0 },
      google_workspace_results: { success_count: 1, failure_count: 0, synced: true },
    });
    const { gwResults } = await bulkOperationsService.processBulkGroupMembershipWithSync(ORG, [{ person_email: PERSON.email, group_id: G, operation }], P);
    expect(gwResults).toEqual([{ group_id: G, person_email: PERSON.email, operation, success: true }]);
    change.mockImplementation(async () => ({ google_workspace: 'not linked' }));
    const local = await send('post', '/sync/group-members', { operations: [{ person_email: PERSON.email, group_id: G, operation }] });
    expect(local.body.data.google_workspace_results.success_count).toBe(0);
    change.mockRestore();
  });
});

/** Every field of a row that changed its name. */
const OLD_ROW_FIELDS = {
  firstName: 'first_name', lastName: 'last_name', organizationalUnit: 'organizational_unit', managerEmail: 'manager_email',
  googleWorkspaceId: 'google_workspace_id', userId: 'person_id', userEmail: 'person_email', groupId: 'group_id',
  groupEmail: 'group_email', groupName: 'group_name', memberType: 'member_type',
};

/** Runs the worker on a stored operation and answers its result. */
const work = (operationType: string, items: Row[]) => {
  operation = { ...OPERATION, operation_type: operationType, input_data: { items }, total_items: items.length };
  return runJob!({ id: 1, progress: jest.fn(), data: { bulk_operation_id: ID, organization_id: ORG, operation_type: operationType, items } });
};
const storedResults = () => JSON.parse(sent.find((q) => /results = /.test(q.sql))!.params.find((p) => typeof p === 'string' && p.startsWith('[')));

describe('the worker', () => {
  it('updates, creates and suspends people from the new fields, and stores snake_case results', async () => {
    const result = await work('user_update', [PERSON]);
    expect(google.updateUser.mock.calls[0]).toEqual([ORG, 'g-pat', { firstName: 'Pat', lastName: 'Lee', job_title_name: 'Lead', department: 'Ops', organizationalUnit: '/Ops' }]);
    expect(updatePerson).toHaveBeenCalledWith(P, { first_name: 'Pat', last_name: 'Lee', department: 'Ops', job_title_name: 'Lead', organizational_unit: '/Ops' });
    const results = [{ item: PERSON, success: true, result: { id: P, email: 'pat@example.test', google_workspace: 'updated' } }];
    expect(result).toEqual({ success_count: 1, failure_count: 0, results });
    expect(storedResults()).toEqual(results);

    await work('user_create', [PERSON]);
    expect(createPerson.mock.calls[0][0]).toMatchObject({ first_name: 'Pat', last_name: 'Lee', organizational_unit: '/Ops', email: PERSON.email });
    expect((await work('user_suspend', [{ email: PERSON.email }])).results[0].result).toEqual({ id: P, email: PERSON.email, google_workspace: 'suspended' });
  });

  it.each([
    ['by address', { person_email: PERSON.email, group_email: 'sales@example.test' }, [PERSON.email, 'sales@example.test']],
    ['by id', { person_id: P, group_id: G }, [P, G]],
    ['by the name of the group', { person_id: P, group_name: 'Sales' }, [P, 'Sales']],
  ])('changes a membership named %s', async (_how, item, looked) => {
    const added = await work('group_membership_add', [{ ...item, member_type: 'manager' }]);
    expect(added.results[0].result).toEqual({ person_id: P, group_id: G, action: 'added', google_workspace: 'added' });
    expect(google.addUserToGroup.mock.calls[0][3]).toBe('MANAGER');
    expect(sent.filter((q) => /FROM (person_directory|groups)/.test(q.sql)).map((q) => q.params[0])).toEqual(looked);
    const removed = await work('group_membership_remove', [item]);
    expect(removed.results[0].result).toEqual({ person_id: P, group_id: G, action: 'removed', google_workspace: 'removed' });
  });

  it('a membership row without a person or a group says which fields name one, and its audit row names the group', async () => {
    const { results } = await work('group_membership_add', [{ group_email: 'sales@example.test' }, { person_email: PERSON.email }]);
    expect(results.map((r: Row) => r.error)).toEqual(['Either person_id or person_email is required', 'Either group_email, group_id or group_name is required']);
    expect(audit.mock.calls.map(([row]: any[]) => row.targetIdentifier).filter(Boolean)).toEqual(['sales@example.test']);
  });

  it('keeps its audit rows: who, which organization and how it went', async () => {
    const who = { actorType: 'account', actorId: P, organizationId: ORG };
    const rows = () => audit.mock.calls.map(([row]: any[]) => row);
    await work('user_update', [PERSON]);
    expect(rows()).toMatchObject([
      { ...who, action: 'bulk_operation.start', changesAfter: { operation_type: 'user_update' } },
      { ...who, action: 'bulk_operation.user_update', targetType: 'person', targetIdentifier: PERSON.email },
      { ...who, action: 'bulk_operation.complete', changesAfter: { operation_type: 'user_update', item_count: 1, success_count: 1, failure_count: 0 } },
    ]);
    audit.mockClear();
    await work('group_membership_add', [{ person_id: P, group_id: G }]);
    expect(rows()[1]).toMatchObject({ ...who, action: 'bulk_operation.group_membership_add', targetType: 'group' });
    audit.mockClear();
    audit.mockRejectedValueOnce(new Error('Stopped'));
    await expect(work('user_update', [PERSON])).rejects.toThrow('Stopped');
    expect(rows()[1]).toMatchObject({
      ...who, action: 'bulk_operation.fail', changesAfter: { operation_type: 'user_update', processed_count: 2, success_count: 1, failure_count: 1 },
    });
  });

  it.each(Object.entries(OLD_ROW_FIELDS))('a stored row with %s fails and says %s; nothing of it is applied', async (old, use) => {
    const { success_count, failure_count, results } = await work('user_update', [{ email: PERSON.email, department: 'Ops', [old]: 'x' }]);
    expect([success_count, failure_count, results[0].error]).toEqual([0, 1, `${old} is no longer accepted; use ${use}.`]);
    expect(updatePerson).not.toHaveBeenCalled();
    expect(google.updateUser).not.toHaveBeenCalled();
  });
});

describe('the Socket.IO messages', () => {
  const PROGRESS = { bulk_operation_id: ID, organization_id: ORG };
  const to = (room: string) => roomMessages.filter((m) => m.room === room).map(({ event, data }) => ({ event, data }));

  it('progress and completion, to the operation and to the organization', async () => {
    await work('user_update', [PERSON, { email: PERSON.email }]);
    const counts = (processed: number, ok: number, failed: number) => ({ total_items: 2, processed_items: processed, success_count: ok, failure_count: failed });
    expect(to(`bulk:${ID}`)).toEqual([
      { event: 'bulk:progress', data: { ...PROGRESS, status: 'processing', ...counts(1, 1, 0), progress: 50 } },
      { event: 'bulk:progress', data: { ...PROGRESS, status: 'processing', ...counts(2, 1, 1), progress: 100 } },
      { event: 'bulk:completed', data: { ...PROGRESS, status: 'completed', ...counts(2, 1, 1), progress: 100 } },
    ]);
    expect(to(`org:${ORG}`)).toEqual([
      { event: 'bulk:operation:progress', data: { operation_id: ID, progress: 50, status: 'processing' } },
      { event: 'bulk:operation:progress', data: { operation_id: ID, progress: 100, status: 'processing' } },
      { event: 'bulk:operation:completed', data: { operation_id: ID, success_count: 1, failure_count: 1 } },
    ]);
  });

  it('failure', async () => {
    operation = { ...OPERATION, input_data: { items: 5 } }; // not a list: the run itself stops
    audit.mockRejectedValueOnce(new Error('Stopped'));
    await expect(runJob!({ id: 1, progress: jest.fn(), data: { bulk_operation_id: ID, items: [] } })).rejects.toThrow('Stopped');
    expect(to(`bulk:${ID}`)).toEqual([{ event: 'bulk:failed', data: {
      ...PROGRESS, status: 'failed', total_items: 4, processed_items: 2, success_count: 1, failure_count: 1, progress: 50, error: 'Stopped',
    } }]);
    expect(to(`org:${ORG}`)).toEqual([{ event: 'bulk:operation:failed', data: { operation_id: ID, error: 'Stopped' } }]);
  });

  it('subscribe, status and unsubscribe take operation_id and answer the same fields', async () => {
    const handlers: Record<string, (data: any) => Promise<void>> = {};
    const socket = {
      id: 's-1', data: { user: { id: P, organizationId: ORG } }, handshake: {}, on: (event: string, run: any) => { handlers[event] = run; },
      join: jest.fn(), leave: jest.fn(), emit: jest.fn(), disconnect: jest.fn(),
    };
    onConnection!(socket);
    const current = { ...PROGRESS, status: 'processing', total_items: 4, processed_items: 2, success_count: 1, failure_count: 1, progress: 50 };
    await handlers['bulk:subscribe']({ operation_id: ID });
    expect(socket.join).toHaveBeenLastCalledWith(`bulk:${ID}`);
    expect(socket.emit).toHaveBeenLastCalledWith('bulk:progress', current);
    await handlers['bulk:status']({ operation_id: ID });
    expect(sent.at(-1)!.params).toEqual([ID]);
    expect(socket.emit).toHaveBeenLastCalledWith('bulk:status:response', current);
    await handlers['bulk:unsubscribe']({ operation_id: ID });
    expect(socket.leave).toHaveBeenLastCalledWith(`bulk:${ID}`);

    // Another organization's operation stays out of reach.
    operation = { ...OPERATION, organization_id: 'another' };
    for (const event of ['bulk:subscribe', 'bulk:status']) {
      await handlers[event]({ operation_id: ID });
      expect(socket.emit).toHaveBeenLastCalledWith('error', { message: 'Operation not found or access denied' });
    }
  });
});

describe('an old name is refused', () => {
  const BODY = { name: 'T', operation_type: 'user_update', items: [PERSON], template_data: [PERSON], person_emails: ['a@example.test'], target_organizational_unit: '/Ops' };
  const OLD: Array<[Verb, string, string, string]> = [
    ['post', '/preview', 'operationType', 'operation_type'],
    ['post', '/execute', 'operationType', 'operation_type'], ['post', '/execute', 'operationName', 'operation_name'],
    ['post', '/templates', 'operationType', 'operation_type'], ['post', '/templates', 'templateData', 'template_data'], ['put', `/templates/${ID}`, 'templateData', 'template_data'],
    ['post', '/sync/users', 'syncToGoogleWorkspace', 'sync_to_google_workspace'], ['post', '/sync/suspend', 'userEmails', 'person_emails'],
    ['post', '/sync/move-ou', 'userEmails', 'person_emails'], ['post', '/sync/move-ou', 'targetOU', 'target_organizational_unit'],
    ['post', '/sync/group-members', 'operationType', 'operation_type'],
    ['get', '/sync/estimate', 'itemCount', 'item_count'], ['get', '/sync/estimate', 'syncToGoogleWorkspace', 'sync_to_google_workspace'],
  ];
  const noNames = (res: { body: unknown }, ...names: string[]) => { for (const name of names) expect(JSON.stringify(res.body)).not.toContain(name); };

  it.each(OLD)('%s %s: %s', async (verb, path, oldName, newName) => {
    const call = () => (verb === 'get' ? send(verb, `${path}?item_count=3&${oldName}=1`) : send(verb, path, { ...BODY, [oldName]: 'x' }));
    const res = await call();
    expect([res.status, res.body.error.message]).toEqual([400, `${oldName} is no longer accepted; use ${newName}.`]);
    expect(sent).toEqual([]);
    // Someone who may not call the route is told that, and nothing about names.
    permissions = [];
    const refused = await call();
    expect(refused.status).toBe(403);
    noNames(refused, oldName, newName);
  });

  const ROWS: Array<[Verb, string, string]> = [
    ['post', '/preview', 'items'], ['post', '/execute', 'items'], ['post', '/sync/users', 'items'], ['post', '/sync/group-members', 'operations'],
    ['post', '/templates', 'template_data'], ['put', `/templates/${ID}`, 'template_data'],
  ];
  it.each(ROWS)('%s %s: in any row of %s', async (verb, path, list) => {
    for (const [oldName, newName] of Object.entries(OLD_ROW_FIELDS)) {
      const body = { ...BODY, [list]: [PERSON, { ...PERSON, [oldName]: 'x' }] };
      permissions = ['admin:full'];
      const res = await send(verb, path, body);
      expect([res.status, res.body.error.message]).toEqual([400, `${oldName} is no longer accepted; use ${newName}.`]);
      permissions = [];
      const refused = await send(verb, path, body);
      expect(refused.status).toBe(403);
      noNames(refused, oldName, newName);
    }
    expect(sent).toEqual([]);
  });

  it('the upload: the field, and a caller without the permission hears nothing about columns', async () => {
    const old = () => request(app).post('/bulk/upload').field('operationType', 'user_update').attach('file', Buffer.from('email,firstName\na@example.test,A\n'), 'a.csv');
    const res = await old();
    expect([res.status, res.body.error.message]).toEqual([400, 'operationType is no longer accepted; use operation_type.']);
    permissions = [];
    const refused = await old();
    expect(refused.status).toBe(403);
    noNames(refused, 'operationType', 'operation_type', 'firstName', 'first_name');
  });
});

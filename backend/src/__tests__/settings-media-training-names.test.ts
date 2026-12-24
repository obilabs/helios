/**
 * Media files, custom fields, API keys, the audit log, the email queue,
 * training and GET /health take and send snake_case fields only: a field sent
 * under its new name is used, one sent under its old name is refused with 400
 * and the new name, and no reply has a camelCase key.
 *
 * The real routers and services run; the database, the file storage and the
 * mail queue's engine are stand-ins that record what they are sent.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import express from 'express';
import request from 'supertest';

type Row = Record<string, any>;

const ORG = '00000000-0000-4000-8000-000000000001';
const ME = '00000000-0000-4000-8000-000000000002';
const ID = '40000000-0000-4000-8000-000000000001';
const PARENT = '40000000-0000-4000-8000-000000000002';
const NOW = new Date('2026-12-01T10:00:00Z');

const FIELD: Row = {
  id: ID, field_key: 'pronouns', field_label: 'Pronouns', field_type: 'text', field_category: 'general', is_required: true,
  is_visible_to_user: false, is_visible_in_directory: false, is_visible_in_profile: false, is_used_in_signatures: true,
  validation_rules: { min: 1 }, field_options: ['a'], placeholder: 'p', help_text: 'h', default_value: 'd', display_order: 4,
  icon_name: 'user', max_file_size: 9, allowed_file_types: ['image/png'], image_dimensions: { width: 1 }, is_active: true,
};
const ASSET: Row = {
  id: ID, organization_id: ORG, storage_type: 'minio', storage_path: 'a/logo.png', name: 'Logo', filename: 'logo.png', mime_type: 'image/png',
  size_bytes: '10', folder_id: null, category: null, access_token: 'tok', is_public: true, access_count: 0, last_accessed_at: null,
  created_by: ME, created_at: NOW, updated_at: NOW,
};
const FOLDER: Row = { id: PARENT, organization_id: ORG, name: 'Logos', path: '/logos', parent_id: null, drive_folder_id: 'd1', created_at: NOW, updated_at: NOW };
const KEY: Row = {
  id: ID, name: 'k', description: null, key_type: 'service', account_id: null, key_prefix: 'p', scopes: ['people:read'], allowed_ips: null,
  rate_limit_per_minute: null, expires_at: null, last_used_at: null, last_used_ip: null, pairing_window_expires_at: null, paired_at: null,
  created_at: NOW, updated_at: NOW, created_by: null, revoked_at: null, revoked_by: null, revoked_reason: null,
  type: 'service', permissions: ['people:read'], relay_patterns: [], is_active: true, organization_id: ORG,
  service_config: null, vendor_config: null, rate_limit_config: null,
};
const ENTRY: Row = {
  id: ID, actor_type: 'account', actor_id: ME, actor_name: 'Ada', action: 'person.update', outcome: 'success', created_at: NOW,
  chain_seq: '1', record_hash: 'h', ticket_reference: 'T-1',
};
const PROGRESS: Row = { id: ID, user_id: ME, content_id: ID, status: 'in_progress', progress_percent: 50 };
const QUESTION: Row = {
  id: ID, content_id: ID, question_text: 'Q', question_type: 'single_choice', options: [{ id: 'a', text: 'A', is_correct: true }], points: 1,
  correct_answer: null, explanation: 'Because', sequence_order: 0,
};

const sent: Array<{ sql: string; params: any[] }> = [];
const query = async (text: string, params: any[] = []): Promise<{ rows: Row[]; rowCount: number }> => {
  const sql = text.replace(/\s+/g, ' ').trim();
  sent.push({ sql, params });
  const rows = (): Row[] => {
    if (/custom_field_definitions|custom_field_defaults/.test(sql)) return [FIELD];
    if (/COUNT\(\*\) as count/.test(sql)) return [{ count: '3' }];
    if (/^SELECT id FROM media_asset_folders/.test(sql)) return [];
    if (/media_asset_folders/.test(sql)) return [FOLDER];
    if (/media_assets/.test(sql)) return [ASSET];
    if (/api_keys|helios_api_key_details/.test(sql)) return [KEY];
    if (/helios_audit_entries/.test(sql)) return [ENTRY];
    if (/verify_audit_logs_chain/.test(sql)) return [{ ok: true, checked_rows: '1' }];
    if (/COUNT\(\*\) as total_assigned/.test(sql)) {
      return [{ total_assigned: '4', not_started: '1', in_progress: '2', completed: '1', failed: '0', avg_score: '87.5', avg_time: '60' }];
    }
    if (/COUNT\(\*\) as total,/.test(sql)) return [{ total: '4', in_progress: '2', completed: '1', overdue: '1' }];
    if (/training_quiz_questions/.test(sql)) return [QUESTION];
    if (/user_training_progress/.test(sql)) return [PROGRESS];
    if (/training_content/.test(sql)) return [{ id: ID, title: 'T', content_type: 'quiz', passing_score: 70 }];
    if (/FROM email_attempts/.test(sql)) {
      return [{ id: ID, provider: 'smtp', purpose: 'test', to_address: 'a@example.test', subject: 's', status: 'failed', error_code: 'smtp', error_message: 'No', attempted_at: NOW }];
    }
    if (/UPDATE email_settings/.test(sql)) return [{ organization_id: ORG }];
    if (/FROM email_settings/.test(sql)) return [{ queue_paused: true, queue_paused_at: NOW, queue_rate_per_minute: 45 }];
    return [];
  };
  const found = rows();
  return { rows: found, rowCount: found.length };
};
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query, inTransaction: async (work: () => Promise<unknown>) => work(), healthCheck: async () => true },
}));
jest.unstable_mockModule('../database/init.js', () => ({ dbInitializer: { isPlatformSetupComplete: async () => true } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
let permissions = ['admin:full'];
const session = (req: any, _res: any, next: any) => {
  req.user = { userId: ME, email: 'ada@example.test', organizationId: ORG, permissions };
  req.auditActor = { actorType: 'account', actorId: ME, actorEmail: 'ada@example.test' };
  req.requestId = 'r-1';
  next();
};
jest.unstable_mockModule('../middleware/auth.js', () => ({ requireAuth: session, authenticateToken: session }));

const storageSettings = {
  id: ID, organizationId: ORG, storageBackend: 'google_drive', driveSharedDriveId: 'sd', driveRootFolderId: 'rf',
  cacheTtlSeconds: 60, maxFileSizeMb: 7, allowedMimeTypes: ['image/png'], isConfigured: true, createdAt: NOW, updatedAt: NOW,
};
const storage = {
  getSettings: async () => storageSettings,
  getStatus: async () => ({ isConfigured: true, backend: 'google_drive', sharedDriveId: 'sd', canUpload: true }),
  setupStorage: async () => ({ success: true }),
  autoConfigureMinio: async () => false,
  uploadFile: jest.fn(async (..._args: unknown[]) => ({ success: true, result: { storagePath: 'x' } })),
  deleteFile: jest.fn(async (..._args: unknown[]) => ({ success: true })),
  createFolder: async () => ({ success: true, folderId: 'd2' }),
};
jest.unstable_mockModule('../services/media-asset-storage.service.js', () => ({
  mediaAssetStorageService: storage, DEFAULT_ALLOWED_MIME_TYPES: ['image/png'],
}));
jest.unstable_mockModule('../services/media-asset-cache.service.js', () => ({
  mediaAssetCacheService: { getStats: async () => ({ connected: true, keyCount: 3 }), invalidate: async (): Promise<void> => undefined },
}));

const { securityAudit } = await import('../services/security-audit.service.js');
const audited: Row[] = [];
const record = async (entry: any): Promise<any> => {
  audited.push(entry);
  return ID;
};
jest.spyOn(securityAudit, 'logRequired').mockImplementation(record as any);
jest.spyOn(securityAudit, 'log').mockImplementation(record as any);

const { useEmailQueueEngineForTests } = await import('../services/email-queue.service.js');
const job = (state: string, output: object | null) => ({
  id: ID, state, name: 'email', data: { organizationId: ORG, purpose: 'test', to: 'pat@example.test' }, retryLimit: 7, retryCount: 1,
  startAfter: NOW, createdOn: NOW, output, singletonKey: null as string | null,
});
const none = async (): Promise<void> => undefined;
let jobs = [job('retry', { code: 'smtp', message: 'No' })];
useEmailQueueEngineForTests({
  send: none, fetch: async (): Promise<unknown[]> => [], complete: none, fail: none, cancel: none, resume: none, retry: none, find: async () => jobs,
} as any);

const V1 = '/api/v1';
const app = express();
app.use(express.json());
app.use(session);
for (const [path, file] of [
  [`${V1}/media-files`, 'media-files'], [`${V1}/organization/custom-fields`, 'custom-fields'], [`${V1}/organization/api-keys`, 'api-keys'],
  [`${V1}/organization/audit-logs`, 'audit-logs'], [`${V1}/settings/email`, 'email-settings'], [`${V1}/training`, 'training'],
  ['/a', 'asset-proxy'], ['/health', 'health'],
]) {
  app.use(path, (await import(`../routes/${file}.routes.js`)).default);
}

const MEDIA = `${V1}/media-files`;
const FIELDS = `${V1}/organization/custom-fields`;
const KEYS = `${V1}/organization/api-keys`;
const AUDIT = `${V1}/organization/audit-logs`;
const EMAIL = `${V1}/settings/email`;
const TRAINING = `${V1}/training`;

type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';
const send = (verb: Verb, path: string, body?: object) => {
  const call = request(app)[verb](path);
  return body ? call.send(body) : call;
};
/** The parameters of the one statement that matches. */
function paramsOf(sql: RegExp): any[] {
  const hits = sent.filter((q) => sql.test(q.sql));
  expect(hits).toHaveLength(1);
  return hits[0].params;
}
/** Every key in a reply, however deep. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)]);
}
const camel = (body: unknown) => keysOf(body).filter((k) => /[a-z][A-Z]/.test(k));
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

beforeEach(() => {
  sent.length = 0;
  audited.length = 0;
  permissions = ['admin:full'];
  Object.assign(QUESTION, { question_type: 'single_choice', options: [{ id: 'a', text: 'A', is_correct: true }], correct_answer: null });
  jobs = [job('retry', { code: 'smtp', message: 'No' })];
  storage.deleteFile.mockClear();
});

describe('a field under its new name is used', () => {
  it('media files: the folder, the parent and deleting the stored file', async () => {
    expect((await send('get', `${MEDIA}?folder_id=${PARENT}`)).status).toBe(200);
    expect(paramsOf(/FROM media_assets/)).toEqual([ORG, PARENT, 101, 0]);

    sent.length = 0;
    const uploaded = await request(app).post(`${MEDIA}/upload`).field('folder_id', PARENT).attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' });
    expect(uploaded.status).toBe(201);
    expect(paramsOf(/INSERT INTO media_assets/)[7]).toBe(PARENT);

    sent.length = 0;
    expect((await send('post', `${MEDIA}/folders`, { name: 'Small', parent_path: '/logos' })).status).toBe(201);
    expect(paramsOf(/INSERT INTO media_asset_folders/)).toEqual([ORG, 'Small', '/logos/small', PARENT, 'd2']);

    expect((await send('delete', `${MEDIA}/${ID}`)).status).toBe(200);
    expect(storage.deleteFile).not.toHaveBeenCalled();
    expect((await send('delete', `${MEDIA}/${ID}?delete_file=true`)).status).toBe(200);
    expect(storage.deleteFile).toHaveBeenCalledWith(ORG, 'a/logo.png', 'minio');
  });

  it('custom fields: every field of a definition is stored', async () => {
    const { id: _id, is_active: _active, ...definition } = FIELD;
    const res = await send('post', `${FIELDS}/definitions`, definition);
    expect(res.status).toBe(200);
    expect(paramsOf(/INSERT INTO custom_field_definitions/)).toEqual([
      ORG, 'pronouns', 'Pronouns', 'text', 'general', true, false, false, false, true, '{"min":1}', '["a"]', 'p', 'h', 'd', 4, 'user', 9,
      '["image/png"]', '{"width":1}', ME,
    ]);
    expect(res.body.data).toMatchObject(definition);
  });

  it('API keys: the expiry, the addresses and the limits of a change', async () => {
    const limits = { requests_per_minute: 60, requests_per_hour: 600 };
    const res = await send('patch', `${KEYS}/${ID}`, { expires_at: '2027-01-01', allowed_ips: ['10.0.0.0/8'], rate_limit_config: limits });
    expect(res.status).toBe(200);
    expect(paramsOf(/^UPDATE api_keys/).slice(0, 2)).toEqual(['2027-01-01', ['10.0.0.0/8']]);
    expect(paramsOf(/INSERT INTO helios_api_key_details/)[3]).toBe(JSON.stringify(limits));

    sent.length = 0;
    expect((await send('post', KEYS, { name: 'k', key_type: 'service', scopes: ['people:read'], allowed_ips: ['10.0.0.0/8'], rate_limit_config: limits })).status).toBe(201);
    expect(paramsOf(/INSERT INTO api_keys/)[9]).toEqual(['10.0.0.0/8']);
    expect(paramsOf(/INSERT INTO helios_api_key_details/)[3]).toBe(JSON.stringify(limits));

    sent.length = 0;
    expect((await send('post', `${KEYS}/${ID}/renew`, { expires_in_days: 30 })).status).toBe(201);
    const days = (new Date(paramsOf(/INSERT INTO api_keys/).find((p) => p instanceof Date)).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(30);
  });

  it('audit log: every filter, and what a console command did', async () => {
    const filters = `actor_id=${ME}&actor_type=provider&start_date=2026-12-01&end_date=2026-12-02&provider_name=Desk&ticket_reference=T-1`;
    for (const path of [`${AUDIT}?${filters}`, `${AUDIT}/export?${filters}`]) {
      sent.length = 0;
      expect((await send('get', path)).status).toBe(200);
      expect(paramsOf(/helios_audit_entries/).slice(0, 7)).toEqual([ORG, ME, '2026-12-01', '2026-12-02', 'provider', '%Desk%', '%T-1%']);
    }
    for (const field of ['start_date', 'end_date']) {
      const res = await send('get', `${AUDIT}?${field}=soon`);
      expect([res.status, res.body.error.message]).toEqual([400, `${field} is not a date`]);
    }

    audited.length = 0;
    const did = { duration_ms: 12, result_status: 'error', result_count: 3, error_message: 'Refused' };
    expect((await send('post', `${AUDIT}/console`, { command: 'list users', ...did })).status).toBe(201);
    expect(audited[0]).toMatchObject({ outcome: 'failure', changesAfter: { command: 'list users', ...did } });
  });

  it('email queue: the limit, and the refusal of one out of range', async () => {
    expect((await send('put', `${EMAIL}/queue`, { rate_per_minute: 12 })).status).toBe(200);
    expect(paramsOf(/UPDATE email_settings/)[2]).toBe(12);
    expect(audited.at(-1)!.changesAfter).toMatchObject({ rate_per_minute: 12 });
    const refused = await send('put', `${EMAIL}/queue`, { rate_per_minute: 0 });
    expect([refused.status, JSON.stringify(refused.body.error.details)]).toEqual([400, expect.stringContaining('"rate_per_minute"')]);
  });

  it('training: assigning, progress, an acknowledgement and a quiz', async () => {
    expect((await send('post', `${TRAINING}/assign`, { person_id: PARENT, content_id: ID, due_date: '2027-01-01', request_id: ME })).status).toBe(201);
    expect(paramsOf(/INSERT INTO user_training_progress/)).toEqual([ORG, PARENT, ID, ME, '2027-01-01', ME]);

    sent.length = 0;
    expect((await send('post', `${TRAINING}/progress/${ID}/update`, { progress_percent: 40, time_spent_seconds: 90 })).status).toBe(200);
    expect(paramsOf(/UPDATE user_training_progress/)).toEqual([ME, ID, 40, 90]);

    sent.length = 0;
    expect((await send('post', `${TRAINING}/progress/${ID}/acknowledge`, { signature_data: 'Ada' })).status).toBe(200);
    expect(paramsOf(/UPDATE user_training_progress/)[2]).toBe('Ada');

    for (const [type, right, wrong] of [['single_choice', 'a', 'b'], ['multiple_choice', ['a'], []]] as Array<[string, any, any]>) {
      QUESTION.question_type = type;
      const answer = (value: any) => send('post', `${TRAINING}/progress/${ID}/submit-quiz`, { answers: { [ID]: value } });
      expect((await answer(right)).body.data).toMatchObject({ passed: true, score: 100 });
      expect((await answer(wrong)).body.data).toMatchObject({ passed: false, score: 0 });
    }
  });

  it('training: a quiz question with no correct option is not answered correctly by anything', async () => {
    for (const options of [[{ id: 'a', text: 'A' }], [], null]) {
      for (const question_type of ['single_choice', 'true_false', 'multiple_choice']) {
        Object.assign(QUESTION, { question_type, options });
        for (const answers of [{}, { [ID]: 'a' }, { [ID]: ['a'] }, { [ID]: [] }]) {
          const res = await send('post', `${TRAINING}/progress/${ID}/submit-quiz`, { answers });
          expect([question_type, options, answers, res.body.data]).toEqual([question_type, options, answers, expect.objectContaining({ passed: false, score: 0 })]);
        }
      }
    }
  });

  it('training: an assignment needs a person', async () => {
    for (const person of [{}, { person_id: '' }, { person_id: 'ada' }, { person_id: null }, { person_id: [PARENT] }]) {
      const res = await send('post', `${TRAINING}/assign`, { ...person, content_id: ID });
      const message = 'person_id must be the ID of the person to assign the training to.';
      expect([res.status, res.body.error]).toEqual([400, { code: 'validation_failed', message, details: { fields: [{ field: 'person_id', message }] } }]);
    }
    expect((await send('post', `${TRAINING}/assign`)).status).toBe(400);
    expect(sent).toEqual([]);
  });
});

describe('the API key wizard is accepted as the screen sends it', () => {
  // The same bodies as in the front end's ApiKeyWizard.test.tsx.
  it.each<[string, object, (string | null)[], number]>([
    ['service', {
      name: 'Nightly sync', description: '', key_type: 'service', scopes: ['people:read'], expires_in_days: 30,
      service_config: { system_name: 'Payroll', purpose: 'Sync people' },
    }, ['{"system_name":"Payroll","purpose":"Sync people"}', null], 30],
    ['vendor', {
      name: 'Support desk', description: '', key_type: 'vendor', scopes: ['people:read'], expires_in_days: 90,
      vendor_config: { vendor_name: 'Example Support', vendor_contact: 'desk@example.com', requires_actor: true, requires_client_reference: true },
    }, [null, '{"vendor_name":"Example Support","vendor_contact":"desk@example.com","requires_actor":true,"requires_client_reference":true}'], 90],
  ])('a %s key', async (_type, body, configs, days) => {
    expect((await send('post', KEYS, body)).status).toBe(201);
    expect(paramsOf(/INSERT INTO helios_api_key_details/).slice(1, 3)).toEqual(configs);
    const expires = paramsOf(/INSERT INTO api_keys/)[7] as Date;
    expect(Math.round((expires.getTime() - Date.now()) / 86_400_000)).toBe(days);
    expect(audited[0].changesBefore).toMatchObject({ expires_in_days: days });
  });

  it('a key that does not expire', async () => {
    expect((await send('post', KEYS, { name: 'k', key_type: 'service', scopes: ['people:read'], expires_in_days: null, service_config: {} })).status).toBe(201);
    expect(paramsOf(/INSERT INTO api_keys/)[7]).toBeNull();
  });
});

/** Every route that refuses an old name: the old names, the new ones. */
const definitionNames = Object.fromEntries(Object.keys(FIELD)
  .filter((name) => !['id', 'placeholder', 'is_active'].includes(name))
  .map((name) => [name.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase()), name]));
const keyNames = {
  expiresInDays: 'expires_in_days', expiresAt: 'expires_at', ipWhitelist: 'allowed_ips', serviceConfig: 'service_config',
  vendorConfig: 'vendor_config', rateLimitConfig: 'rate_limit_config', type: 'key_type', permissions: 'scopes',
};
const filterNames = {
  actorId: 'actor_id', actorType: 'actor_type', startDate: 'start_date', endDate: 'end_date', providerName: 'provider_name', ticketReference: 'ticket_reference',
};
const BODY_ROUTES: Array<[Verb, string, Record<string, string>]> = [
  ['post', `${MEDIA}/folders`, { parentPath: 'parent_path' }],
  ['post', `${FIELDS}/definitions`, definitionNames],
  ['post', KEYS, keyNames],
  ['patch', `${KEYS}/${ID}`, keyNames],
  ['post', `${KEYS}/${ID}/renew`, { expiresInDays: 'expires_in_days' }],
  ['post', `${AUDIT}/console`, { durationMs: 'duration_ms', resultStatus: 'result_status', resultCount: 'result_count', errorMessage: 'error_message' }],
  ['put', `${EMAIL}/queue`, { ratePerMinute: 'rate_per_minute' }],
  ['post', `${TRAINING}/assign`, { userId: 'person_id', user_id: 'person_id', contentId: 'content_id', dueDate: 'due_date', requestId: 'request_id' }],
  ['post', `${TRAINING}/progress/${ID}/update`, { progressPercent: 'progress_percent', timeSpentSeconds: 'time_spent_seconds' }],
  ['post', `${TRAINING}/progress/${ID}/acknowledge`, { signatureData: 'signature_data' }],
];
const QUERY_ROUTES: Array<[Verb, string, Record<string, string>]> = [
  ['get', MEDIA, { folderId: 'folder_id' }],
  ['delete', `${MEDIA}/${ID}`, { deleteFile: 'delete_file' }],
  ['get', KEYS, { type: 'key_type' }],
  ['get', AUDIT, filterNames],
  ['get', `${AUDIT}/export`, filterNames],
];
/** The routes any signed-in person may call for themselves. */
const OWN = /\/progress\//;

describe('an old name is refused with 400 and the new one', () => {
  const cases = [
    ...BODY_ROUTES.flatMap(([verb, path, names]) => Object.entries(names).map(([old, name]) => [verb, path, old, name, 'body'] as const)),
    ...QUERY_ROUTES.flatMap(([verb, path, names]) => Object.entries(names).map(([old, name]) => [verb, path, old, name, 'query'] as const)),
  ];

  it.each(cases)('%s %s %s', async (verb, path, old, name, where) => {
    const call = () => (where === 'body' ? send(verb, path, { [old]: 'x' }) : send(verb, `${path}?${old}=x`));
    const res = await call();
    expect([res.status, res.body.error]).toEqual([400, { code: 'invalid_request', message: `${old} is no longer accepted; use ${name}.` }]);
    expect(sent).toEqual([]);

    // Someone who may not call the route learns nothing about its fields.
    if (OWN.test(path)) return;
    permissions = [];
    const refused = await call();
    expect(refused.status).toBe(403);
    expect(refused.text).not.toMatch(new RegExp(`${old}|${name}`));
  });

  it('the upload form', async () => {
    const res = await request(app).post(`${MEDIA}/upload`).field('folderId', PARENT).attach('file', PNG, { filename: 'logo.png', contentType: 'image/png' });
    expect([res.status, res.body.error.message]).toEqual([400, 'folderId is no longer accepted; use folder_id.']);
  });

  it.each<[string, Record<string, string>]>([
    ['service_config', { serviceName: 'service_name', serviceEmail: 'service_email', serviceOwner: 'service_owner', systemName: 'system_name' }],
    ['vendor_config', {
      vendorName: 'vendor_name', vendorContact: 'vendor_contact', requiresActor: 'requires_actor', allowedActors: 'allowed_actors',
      requiresClientReference: 'requires_client_reference',
    }],
    ['rate_limit_config', { requestsPerMinute: 'requests_per_minute', requestsPerHour: 'requests_per_hour' }],
  ])('inside %s; and a configuration is an object', async (config, names) => {
    const calls = (value: unknown) => [
      send('post', KEYS, { name: 'k', key_type: 'vendor', scopes: ['people:read'], vendor_config: {}, [config]: value }),
      send('patch', `${KEYS}/${ID}`, { scopes: ['people:read'], [config]: value }),
    ];
    for (const [old, name] of Object.entries(names)) {
      for (const call of calls({ [old]: 'x' })) {
        const res = await call;
        expect([res.status, res.body.error.message]).toEqual([400, `${old} is no longer accepted; use ${name}.`]);
      }
    }
    for (const value of ['{"a":1}', ['a']]) {
      for (const call of calls(value)) {
        const res = await call;
        expect([res.status, res.body.error.message]).toEqual([400, `${config} must be an object`]);
      }
    }
    expect(sent).toEqual([]);
  });

  it.each<[string, unknown, string]>([
    ['vendor_config', { allowed_actors: 'a@example.test' }, 'vendor_config.allowed_actors must be a list of email addresses with at least one entry'],
    ['vendor_config', { allowed_actors: [] }, 'vendor_config.allowed_actors must be a list of email addresses with at least one entry'],
    ['vendor_config', { allowed_actors: ['a@example.test', 7] }, 'vendor_config.allowed_actors must be a list of email addresses with at least one entry'],
    ['vendor_config', { allowed_actors: ['a@example.test', ' '] }, 'vendor_config.allowed_actors must be a list of email addresses with at least one entry'],
    ['vendor_config', { Allowed_Actors: ['a@example.test'] }, 'vendor_config.Allowed_Actors is not a known field'],
    ['vendor_config', { requires_actor: 'false' }, 'vendor_config.requires_actor must be true or false'],
    ['service_config', { service_name: 7 }, 'service_config.service_name must be text'],
    ['service_config', { constructor: 'x' }, 'service_config.constructor is not a known field'],
    ['rate_limit_config', { requests_per_minute: 0 }, 'rate_limit_config.requests_per_minute must be a whole number above 0'],
  ])('a key configuration holds known fields with usable values: %s %j', async (config, value, message) => {
    for (const res of [
      await send('post', KEYS, { name: 'k', key_type: 'vendor', scopes: ['people:read'], vendor_config: {}, [config]: value }),
      await send('patch', `${KEYS}/${ID}`, { scopes: ['people:read'], [config]: value }),
    ]) {
      expect([res.status, res.body.error.message]).toEqual([400, message]);
      expect(res.body.error.details.fields).toEqual([{ field: message.split(' ')[0], message }]);
    }
    expect(sent).toEqual([]);
  });

  it('a vendor key with approved actors is stored as sent', async () => {
    const vendor_config = { vendor_name: 'Example', allowed_actors: ['a@example.test'], requires_actor: true };
    expect((await send('post', KEYS, { name: 'k', key_type: 'vendor', scopes: ['people:read'], vendor_config })).status).toBe(201);
    expect(paramsOf(/INSERT INTO helios_api_key_details/)[2]).toBe(JSON.stringify(vendor_config));
    expect(audited[0].changesBefore).toMatchObject({ key_type: 'vendor', scopes: ['people:read'] });
  });

  it('a quiz option', async () => {
    const options = [{ id: 'a', text: 'A', is_correct: true }, { id: 'b', text: 'B', isCorrect: false }];
    for (const [verb, path] of [['post', `${TRAINING}/content/${ID}/questions`], ['put', `${TRAINING}/questions/${ID}`]] as Array<[Verb, string]>) {
      const res = await send(verb, path, { question_text: 'Q', question_type: 'single_choice', options });
      expect([res.status, res.body.error.message]).toEqual([400, 'isCorrect is no longer accepted; use is_correct.']);
      expect((await send(verb, path, { question_text: 'Q', question_type: 'single_choice', options: options.slice(0, 1) })).status).toBeLessThan(300);
    }
  });
});

describe('replies', () => {
  it('media: an asset, a folder, the settings, the status and the setup', async () => {
    expect((await send('get', MEDIA)).body.data[0]).toEqual({
      ...ASSET, created_at: NOW.toISOString(), updated_at: NOW.toISOString(), public_url: expect.stringMatching(/\/a\/tok\/logo\.png$/),
    });
    expect((await send('get', `${MEDIA}/folders`)).body.data).toEqual([{ id: PARENT, name: 'Logos', path: '/logos', drive_folder_id: 'd1', children: [] }]);
    expect((await send('get', `${MEDIA}/settings`)).body.data).toEqual({
      organization_id: ORG, storage_backend: 'google_drive', drive_shared_drive_id: 'sd', drive_root_folder_id: 'rf', cache_ttl_seconds: 60,
      max_file_size_mb: 7, allowed_mime_types: ['image/png'], is_configured: true, created_at: NOW.toISOString(), updated_at: NOW.toISOString(),
    });
    expect((await send('get', `${MEDIA}/status`)).body.data).toEqual({
      is_configured: true, storage_backend: 'google_drive', has_google_workspace: false, has_drive_access: true, shared_drive_name: 'Helios Assets',
      folder_count: 3, asset_count: 3,
    });
    expect((await send('post', `${MEDIA}/setup`, {})).body.data).toEqual({ is_configured: true, backend: 'google_drive', shared_drive_id: 'sd', can_upload: true });
    expect((await send('get', '/a/_health')).body.data).toEqual({ service: 'asset-proxy', cache: { connected: true, key_count: 3 } });
  });

  it('custom fields: what was deleted and whose values were saved', async () => {
    expect((await send('delete', `${FIELDS}/definitions/pronouns`)).body.data).toEqual({ deleted: true, field_key: 'pronouns' });
    for (const path of ['definitions', 'definitions/category/general']) {
      expect((await send('get', `${FIELDS}/${path}`)).body.data[0]).toMatchObject({ field_key: 'pronouns', is_used_in_signatures: true, image_dimensions: { width: 1 } });
    }
  });

  it('email: the queue, a retry and the recent sends', async () => {
    expect((await send('get', `${EMAIL}/queue`)).body.data).toEqual({
      paused: true, paused_at: NOW.toISOString(), rate_per_minute: 45, counts: { pending: 1, sending: 0, sent: 0, failed: 0, cancelled: 0 },
      items: [{
        id: ID, purpose: 'test', to_email: 'pat@example.test', status: 'pending', attempts: expect.any(Number), max_attempts: 8,
        next_attempt_at: NOW.toISOString(), last_error_code: 'smtp', last_error: 'No', created_at: NOW.toISOString(),
      }],
    });
    expect((await send('get', `${EMAIL}/attempts`)).body.data[0]).toEqual({
      id: ID, provider: 'smtp', purpose: 'test', to_address: 'a@example.test', subject: 's', status: 'failed', error_code: 'smtp', error_message: 'No',
      attempted_at: NOW.toISOString(),
    });
    jobs = [job('failed', { code: 'smtp', message: 'No' })];
    const retried = await send('post', `${EMAIL}/queue/${ID}/retry`);
    expect([retried.status, retried.body.data.queue_id, camel(retried.body)]).toEqual([200, ID, []]);
  });

  it('training: the statistics of an item and a person\'s summary', async () => {
    expect((await send('get', `${TRAINING}/content/${ID}/stats`)).body.data).toEqual({
      total_assigned: 4, not_started: 1, in_progress: 2, completed: 1, failed: 0, avg_score: 87.5, avg_time_seconds: 60,
    });
    expect((await send('get', `${TRAINING}/users/${ME}/summary`)).body.data).toEqual({ total: 4, completed: 1, in_progress: 2, overdue: 1 });
  });

  it('training: a quiz has its answers for people who manage training, and its questions for everyone', async () => {
    const stored = [
      { question_type: 'single_choice', options: [{ id: 'a', text: 'A', is_correct: true }, { id: 'b', text: 'B', is_correct: false }], correct_answer: null as string | null },
      { question_type: 'text', options: null, correct_answer: 'Blue' },
    ];
    for (const question of stored) {
      Object.assign(QUESTION, question);
      for (const held of [[], ['training:read']]) {
        permissions = held;
        const taking = await send('get', `${TRAINING}/content/${ID}`);
        expect([taking.status, taking.body.data]).toEqual([200, {
          id: ID, title: 'T', content_type: 'quiz', passing_score: 70,
          questions: [{
            id: ID, content_id: ID, question_text: 'Q', question_type: question.question_type,
            options: question.options && question.options.map(({ id, text }) => ({ id, text })), points: 1, sequence_order: 0,
          }],
        }]);
        for (const path of ['/content', '/my-progress']) {
          const res = await send('get', TRAINING + path);
          expect([path, res.status, keysOf(res.body).filter((k) => /questions|correct|explanation/.test(k))]).toEqual([path, 200, []]);
        }
        expect((await send('get', `${TRAINING}/content/${ID}/questions`)).status).toBe(403);
      }

      permissions = ['admin:full'];
      expect((await send('get', `${TRAINING}/content/${ID}`)).body.data.questions).toEqual([QUESTION]);
      expect((await send('get', `${TRAINING}/content/${ID}/questions`)).body.data).toEqual([QUESTION]);
    }
  });

  it('training: a quiz is graded on the server from the stored answers', async () => {
    permissions = [];
    const { questions: [question] } = (await send('get', `${TRAINING}/content/${ID}`)).body.data;
    const answer = (value: string) => send('post', `${TRAINING}/progress/${ID}/submit-quiz`, { answers: { [question.id]: value } });
    expect((await answer(question.options[0].id)).body.data).toMatchObject({ passed: true, score: 100 });
    expect((await answer('b')).body.data).toMatchObject({ passed: false, score: 0 });
  });

  it('training: every progress record names the person', async () => {
    const { user_id: person_id, ...rest } = PROGRESS;
    const record = { person_id, ...rest };
    expect((await send('get', `${TRAINING}/my-progress`)).body.data).toEqual([record]);
    expect((await send('post', `${TRAINING}/assign`, { person_id: PARENT, content_id: ID })).body.data).toEqual(record);
    for (const [step, body] of [['start', {}], ['update', { progress_percent: 5 }], ['complete', {}], ['acknowledge', { signature_data: 's' }]] as const) {
      expect([step, (await send('post', `${TRAINING}/progress/${ID}/${step}`, body)).body.data]).toEqual([step, record]);
    }
    expect((await send('post', `${TRAINING}/progress/${ID}/submit-quiz`, { answers: {} })).body.data.progress).toEqual(record);
  });

  it('API keys: filtered by key_type, which the details leave to the item', async () => {
    expect((await send('get', `${KEYS}?key_type=vendor`)).status).toBe(200);
    expect(paramsOf(/key_type = \$2/)).toEqual([ORG, 'vendor', 101, 0]);
    expect((await send('get', `${KEYS}/details`)).body.data).toEqual([{
      id: ID, status: 'active', outdated_permissions: [], outdated_configuration: [], relay_patterns: [],
      vendor_config: null, service_config: null, rate_limit_config: null,
    }]);
  });

  it('GET /health, up and down', async () => {
    const { recordAuditWriteFailure, resetAuditWriteFailures } = await import('../lib/audit-write-failures.js');
    resetAuditWriteFailures();
    recordAuditWriteFailure({ action: 'person.update', source: 'audit.middleware', error: new Error('x') });
    const up = await send('get', '/health');
    expect([up.status, up.body]).toEqual([200, {
      status: 'healthy', database: 'connected', platform_setup: 'complete', audit_write_failures: 1, timestamp: expect.any(String),
      version: expect.any(String), request_id: 'r-1',
    }]);
    const { dbInitializer } = await import('../database/init.js');
    const check = jest.spyOn(dbInitializer, 'isPlatformSetupComplete').mockRejectedValueOnce(new Error('down'));
    const down = await send('get', '/health');
    expect([down.status, down.body]).toEqual([503, { status: 'unhealthy', error: 'Health check failed', timestamp: expect.any(String), request_id: 'r-1' }]);
    check.mockRestore();
  });

  it('no reply of a GET route has a camelCase key', async () => {
    for (const path of [
      ...['', '/folders', '/settings', '/status'].map((p) => MEDIA + p),
      ...['/definitions', '/definitions/category/general', '/signature-fields', '/available-defaults', `/user/${ID}`].map((p) => FIELDS + p),
      ...['', '/details', `/${ID}`].map((p) => KEYS + p),
      ...['', '/integrity', '/reviews'].map((p) => AUDIT + p),
      ...['/queue', '/attempts'].map((p) => EMAIL + p),
      ...['/content', `/content/${ID}`, `/content/${ID}/questions`, `/content/${ID}/stats`, '/my-progress', `/users/${ME}/summary`].map((p) => TRAINING + p),
      '/a/_health', '/health',
    ]) {
      const res = await send('get', path);
      expect([path, res.status, camel(res.body)]).toEqual([path, 200, []]);
    }
    // The stand-in database answers columns whatever the statement calls them: no statement may rename one.
    expect(sent.filter((q) => /"[a-z]+[A-Z]\w*"/.test(q.sql)).map((q) => q.sql)).toEqual([]);
  });
});

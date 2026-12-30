/**
 * Why a person's signature was not synced is stored, returned and logged as
 * fixed text: never what Google, the template renderer or the database said.
 * The stored reason is shown to roles that only read signatures, and the
 * `sync_failed` refusal hands it to the client.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
const logged = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: logged }));
/** The person's mailbox: their linked account's address now, not the one on file. */
const LIVE = 'pat.live@example.com';
const linkedMailbox = jest.fn<(...a: any[]) => Promise<any>>();
jest.unstable_mockModule('../lib/mailbox-account.js', () => ({ linkedMailbox }));
const setUserSignature = jest.fn<(org: string, email: string, html: string) => Promise<{ success: boolean; error?: string }>>();
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({
  googleWorkspaceService: { setUserSignature },
}));
const getEffectiveSignature = jest.fn<(userId: string) => Promise<any>>();
jest.unstable_mockModule('../services/signature-assignment.service.js', () => ({
  signatureAssignmentService: { getEffectiveSignature },
}));
const getTemplate = jest.fn<(id: string) => Promise<any>>();
const renderTemplateWithTracking = jest.fn<(...a: any[]) => Promise<any>>();
jest.unstable_mockModule('../services/signature-template.service.js', () => ({
  signatureTemplateService: { getTemplate, renderTemplateWithTracking },
}));

const { signatureSyncService } = await import('../services/signature-sync.service.js');

const ORG = 'org-1';
const PERSON = '00000000-0000-4000-8000-0000000000b1';
const EMAIL = 'pat@example.com';
// Built at run time so no fixture looks like a real message.
const RAW = ['Mail service not enabled', 'for', EMAIL].join(' ');

function lastUpsert(): Record<string, unknown> {
  const calls = query.mock.calls.filter(([t]) => String(t).includes('INSERT INTO user_signature_status'));
  const [text, params] = calls[calls.length - 1];
  const columns = String(text).match(/\(user_id, organization_id, ([^)]*)\)/)![1].split(',').map((c) => c.trim());
  return Object.fromEntries(columns.map((c, i) => [c, (params as unknown[])[i]]));
}

/** Everything the sync logged, as one string. */
const logText = () => JSON.stringify([logged.error.mock.calls, logged.warn.mock.calls, logged.info.mock.calls]);

beforeEach(() => {
  for (const f of Object.values(logged)) f.mockReset();
  query.mockReset().mockImplementation(async (text: string) => {
    if (text.includes('FROM person_directory ou')) return { rows: [{ id: PERSON, email: EMAIL, organization_id: ORG, first_name: 'Pat', last_name: 'Lee' }] };
    if (text.includes('SELECT organization_id FROM person_directory')) return { rows: [{ organization_id: ORG }] };
    return { rows: [] };
  });
  getEffectiveSignature.mockReset().mockResolvedValue({ template_id: 't-1', source: 'user', assignment_id: 'a-1' });
  getTemplate.mockReset().mockResolvedValue({ id: 't-1' });
  renderTemplateWithTracking.mockReset().mockResolvedValue({ html: '<p>Pat</p>', hasUserTracking: false });
  setUserSignature.mockReset().mockResolvedValue({ success: true });
  linkedMailbox.mockReset().mockResolvedValue({ ok: true, mailbox: { id: '1001', address: LIVE } });
});

describe('signature sync: the reason for a failure', () => {
  it('Gmail refuses: a fixed reason is stored and returned, and nothing Gmail said is logged', async () => {
    setUserSignature.mockResolvedValue({ success: false, error: RAW });
    const result = await signatureSyncService.syncUserSignature(PERSON);

    const reason = 'Gmail did not accept the signature. Check that Google Workspace is connected and that this person has a mailbox.';
    expect(result).toMatchObject({ success: false, error: reason });
    expect(lastUpsert()).toMatchObject({ sync_error: reason });
    expect(JSON.stringify([result, lastUpsert()])).not.toContain('Mail service');
    expect(logText()).not.toContain('Mail service');
  });

  it('is put in the mailbox of the linked account, at its address now', async () => {
    expect(await signatureSyncService.syncUserSignature(PERSON)).toMatchObject({ success: true, status: 'synced', person_email: EMAIL });
    expect(linkedMailbox.mock.calls).toEqual([[ORG, PERSON]]);
    expect(setUserSignature.mock.calls).toEqual([[ORG, LIVE, '<p>Pat</p>']]);
  });

  it('no linked account: nothing is sent and the reason says so; an account Google did not answer for is tried again', async () => {
    const none = 'This person is not linked to a Google Workspace account, so there is no mailbox for the signature.';
    linkedMailbox.mockResolvedValue({ ok: false, status: 409, code: 'not_linked', message: RAW });
    expect(await signatureSyncService.syncUserSignature(PERSON)).toMatchObject({ success: false, error: none });
    expect(lastUpsert()).toMatchObject({ sync_error: none, sync_attempts: 1 });
    linkedMailbox.mockResolvedValue({ ok: false, status: 502, code: 'upstream_error', message: RAW });
    const result = await signatureSyncService.syncUserSignature(PERSON);
    expect(result).toMatchObject({ success: false, status: 'pending' });
    expect(result.error).toMatch(/^Gmail did not accept the signature/);
    expect(setUserSignature).not.toHaveBeenCalled();
  });

  it('the template cannot be filled in: a fixed reason, not the renderer\'s message', async () => {
    renderTemplateWithTracking.mockRejectedValue(new Error(RAW));
    const result = await signatureSyncService.syncUserSignature(PERSON);

    expect(result).toMatchObject({ success: false, status: 'error', error: 'The template could not be filled in for this person.' });
    expect(lastUpsert()).toMatchObject({ sync_error: 'The template could not be filled in for this person.' });
  });

  it('anything thrown: a fixed reason, logged with the organization only', async () => {
    getEffectiveSignature.mockRejectedValue(new Error(RAW));
    const result = await signatureSyncService.syncUserSignature(PERSON);

    expect(result).toMatchObject({ success: false, status: 'error', error: 'The signature could not be synced.' });
    expect(lastUpsert()).toMatchObject({ sync_error: 'The signature could not be synced.' });
    expect(logged.error).toHaveBeenCalledWith('A signature sync failed', { organizationId: ORG });
    expect(logText()).not.toContain('Mail service');
    expect(logText()).not.toContain(EMAIL);
  });

  it('a stored reason from before is served as the general fixed text', async () => {
    query.mockImplementation(async (text: string) => {
      if (text.includes('SELECT * FROM user_signature_status')) {
        return { rows: [{ user_id: PERSON, organization_id: ORG, sync_status: 'failed', sync_error: RAW }] };
      }
      if (text.includes('FROM person_directory ou')) {
        return { rows: [{ id: PERSON, email: EMAIL, sync_status: 'failed', sync_error: RAW }, { id: 'p2', sync_status: 'failed', sync_error: 'Template not found' }] };
      }
      return { rows: [] };
    });
    expect((await signatureSyncService.getUserSyncStatus(PERSON))?.sync_error).toBe('The signature could not be synced.');
    const list = await signatureSyncService.getUserSyncStatuses(ORG, { status: 'failed' });
    expect(list.users.map((u) => u.sync_error)).toEqual(['The signature could not be synced.', 'Template not found']);
  });
});

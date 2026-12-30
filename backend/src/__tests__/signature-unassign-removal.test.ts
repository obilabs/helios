/**
 * A person whose signature assignment is gone.
 *
 * The sync marked them "skipped" and left the signature Helios had deployed
 * in Gmail, so an unassign followed by a sync changed nothing the person or
 * their correspondents could see. It now takes that signature out of Gmail,
 * once, and only when the record says Helios put it there.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const query = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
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
jest.unstable_mockModule('../services/signature-template.service.js', () => ({
  signatureTemplateService: { getTemplate: jest.fn(), renderTemplateWithTracking: jest.fn() },
}));

const { signatureSyncService } = await import('../services/signature-sync.service.js');

const ORG = 'org-1';
const PERSON = 'u-1';
const EMAIL = 'pat@example.com';

/** The status row the sync finds for the person, or none. */
let statusRow: Record<string, unknown> | null = null;

/** Column -> value of the last status upsert, read from the statement and its parameters. */
function lastUpsert(): Record<string, unknown> {
  const calls = query.mock.calls.filter(([t]) => String(t).includes('INSERT INTO user_signature_status'));
  const [text, params] = calls[calls.length - 1];
  const columns = String(text).match(/\(user_id, organization_id, ([^)]*)\)/)![1].split(',').map((c) => c.trim());
  return Object.fromEntries(columns.map((c, i) => [c, (params as unknown[])[i]]));
}

beforeEach(() => {
  query.mockReset().mockImplementation(async (text: string) => {
    if (text.includes('FROM person_directory ou')) return { rows: [{ id: PERSON, email: EMAIL, organization_id: ORG, first_name: 'Pat', last_name: 'Lee' }] };
    if (text.includes('SELECT * FROM user_signature_status')) return { rows: statusRow ? [statusRow] : [] };
    return { rows: [] };
  });
  setUserSignature.mockReset().mockResolvedValue({ success: true });
  linkedMailbox.mockReset().mockResolvedValue({ ok: true, mailbox: { id: '1001', address: LIVE } });
  getEffectiveSignature.mockReset().mockResolvedValue(null);
  statusRow = null;
});

const deployedRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 's-1',
  user_id: PERSON,
  organization_id: ORG,
  current_template_id: 't-1',
  assignment_source: 'user',
  rendered_html: '<p>Pat Lee</p>',
  last_synced_at: '2026-12-01T10:00:00.000Z',
  sync_status: 'pending',
  sync_error: null,
  sync_attempts: 0,
  google_signature_hash: 'abc123',
  ...over,
});

describe('sync of a person with no signature assigned', () => {
  it('takes the signature Helios deployed out of Gmail and clears the record', async () => {
    statusRow = deployedRow();
    const result = await signatureSyncService.syncUserSignature(PERSON);

    expect(setUserSignature).toHaveBeenCalledTimes(1);
    expect(setUserSignature).toHaveBeenCalledWith(ORG, LIVE, '');
    expect(result).toMatchObject({ success: true, status: 'skipped', person_email: EMAIL });
    expect(lastUpsert()).toMatchObject({
      sync_status: 'skipped',
      sync_error: 'No signature template assigned',
      current_template_id: null,
      rendered_html: null,
      google_signature_hash: null,
      sync_attempts: 0,
    });
    expect(lastUpsert().last_synced_at).toBeInstanceOf(Date);
  });

  it('leaves Gmail alone when Helios never deployed a signature', async () => {
    statusRow = null;
    const result = await signatureSyncService.syncUserSignature(PERSON);

    expect(setUserSignature).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, status: 'skipped' });
    expect(lastUpsert()).toMatchObject({ sync_status: 'skipped', current_template_id: null });
  });

  it('leaves Gmail alone when the record no longer names a deployed template', async () => {
    // What an earlier build left behind: the template cleared, the hash still there.
    statusRow = deployedRow({ current_template_id: null, sync_status: 'skipped' });
    await signatureSyncService.syncUserSignature(PERSON);
    expect(setUserSignature).not.toHaveBeenCalled();
  });

  it('keeps the record and says why when Gmail refuses, so the next sync tries again', async () => {
    statusRow = deployedRow();
    setUserSignature.mockResolvedValue({ success: false, error: 'Mail service not enabled' });
    const result = await signatureSyncService.syncUserSignature(PERSON);

    // The reason is fixed text: what Gmail said is neither returned nor stored.
    const reason = 'The signature could not be removed from Gmail. Check that Google Workspace is connected and that this person has a mailbox.';
    expect(result).toMatchObject({ success: false, status: 'pending', error: reason });
    const written = lastUpsert();
    expect(written).toMatchObject({
      sync_status: 'pending',
      sync_error: reason,
      sync_attempts: 1,
    });
    expect(JSON.stringify([result, written])).not.toContain('Mail service');
    // The template and the hash are not cleared.
    expect(written).not.toHaveProperty('current_template_id');
    expect(written).not.toHaveProperty('google_signature_hash');
  });

  it('says so when the person has no linked account any more', async () => {
    statusRow = deployedRow();
    linkedMailbox.mockResolvedValue({ ok: false, status: 409, code: 'not_linked', message: 'x' });
    const none = 'This person is not linked to a Google Workspace account, so there is no mailbox for the signature.';
    expect(await signatureSyncService.syncUserSignature(PERSON)).toMatchObject({ success: false, status: 'pending', error: none });
    expect(lastUpsert()).toMatchObject({ sync_error: none, sync_attempts: 1 });
    expect(setUserSignature).not.toHaveBeenCalled();
  });

  it('gives up as failed after the last retry', async () => {
    statusRow = deployedRow({ sync_attempts: 2 });
    setUserSignature.mockResolvedValue({ success: false, error: 'Mail service not enabled' });
    const result = await signatureSyncService.syncUserSignature(PERSON);
    expect(result.status).toBe('failed');
  });
});

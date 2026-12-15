/**
 * The send module (services/email-delivery.service.ts) with @obilabs/email
 * mocked: every attempt, success or failure, writes an email_attempts row that
 * holds the recipient, subject and outcome and never the body or a credential.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockSend = jest.fn<(input: any, config: any) => Promise<any>>();
const mockDecrypt = jest.fn<(envelope: string) => unknown>();
jest.unstable_mockModule('@obilabs/email', () => ({
  PROVIDER_IDS: ['gmail-relay', 'gmail-smtp', 'resend', 'ses', 'sendgrid', 'smtp'],
  getProvider: () => ({ id: 'smtp', configSchema: { safeParse: (v: unknown) => ({ success: true, data: v }) }, sendEmail: mockSend }),
  encryptConfig: () => 'v1.n.c.t',
  decryptConfig: (envelope: string) => mockDecrypt(envelope),
}));

const { sendEmail, sendTestEmail, resetLegacyImportForTests } = await import(
  '../services/email-delivery.service.js'
);

const ORG = 'org-1';
const SECRET = 'smtp-password-do-not-leak';
const BODY_MARKER = 'BODY-TEXT-NOT-FOR-THE-LOG';
let settingsRow: Record<string, unknown> | null;

function calls(fragment: string): unknown[][] {
  return mockQuery.mock.calls.filter(([text]) => text.includes(fragment)).map(([, params]) => params ?? []);
}

beforeEach(() => {
  resetLegacyImportForTests();
  mockSend.mockReset();
  mockDecrypt.mockReset();
  mockDecrypt.mockReturnValue({ host: 'mail.example.com', port: 587, secure: false, username: 'u', password: SECRET });
  settingsRow = {
    organization_id: ORG,
    provider: 'smtp',
    config_envelope: 'v1.n.c.t',
    from_address: 'helios@example.com',
    from_name: 'Helios',
    reply_to: null,
  };
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (text: string) => {
    if (text.includes('FROM email_settings')) return { rows: settingsRow ? [settingsRow] : [] };
    return { rows: [] };
  });
});

const MESSAGE = {
  organizationId: ORG,
  to: 'new.person@example.org',
  subject: 'Set up your account',
  html: `<p>${BODY_MARKER}</p>`,
  purpose: 'password_setup',
};

describe('sendEmail', () => {
  it('sends through the configured provider and records a success attempt', async () => {
    mockSend.mockResolvedValue({ success: true, providerMessageId: '<id@x>' });
    const result = await sendEmail(MESSAGE);

    expect(result.success).toBe(true);
    const [input, config] = mockSend.mock.calls[0];
    expect(input.from).toEqual({ address: 'helios@example.com', name: 'Helios' });
    expect(input.to).toBe('new.person@example.org');
    expect(input.text).toContain(BODY_MARKER); // plain-text part derived from the HTML
    expect(config.password).toBe(SECRET);

    const attempts = calls('INSERT INTO email_attempts');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toEqual([
      ORG, 'smtp', 'password_setup', 'new.person@example.org', 'Set up your account', 'success', null, null, '<id@x>', null,
    ]);
    expect(calls('SET last_send_at')[0]).toEqual([ORG, 'success', null]);
  });

  it('records the queue job an attempt belongs to', async () => {
    mockSend.mockResolvedValue({ success: true, providerMessageId: '<id@x>' });
    await sendEmail({ ...MESSAGE, queueItemId: 'job-7' });

    expect(calls('INSERT INTO email_attempts')[0][9]).toBe('job-7');
  });

  it('records a failure attempt when the provider refuses', async () => {
    mockSend.mockResolvedValue({ success: false, error: { code: 'send-failed', message: 'Invalid login' } });
    const result = await sendEmail(MESSAGE);

    expect(result.success).toBe(false);
    const attempts = calls('INSERT INTO email_attempts');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toEqual([
      ORG, 'smtp', 'password_setup', 'new.person@example.org', 'Set up your account', 'failed', 'send-failed', 'Invalid login', null, null,
    ]);
    expect(calls('SET last_send_at')[0]).toEqual([ORG, 'failure', 'Invalid login']);
  });

  it('records a failure when the provider throws, and does not throw itself', async () => {
    mockSend.mockRejectedValue(new Error('boom'));
    const result = await sendEmail(MESSAGE);
    expect(result).toEqual({ success: false, error: { code: 'provider-threw', message: 'boom' } });
    expect(calls('INSERT INTO email_attempts')[0][5]).toBe('failed');
  });

  it('says honestly when email is not configured, and records that too', async () => {
    settingsRow = null;
    const result = await sendEmail(MESSAGE);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('email-not-configured');
    expect(mockSend).not.toHaveBeenCalled();
    const attempts = calls('INSERT INTO email_attempts');
    expect(attempts).toHaveLength(1);
    expect(attempts[0][1]).toBe('none');
    expect(attempts[0][5]).toBe('failed');
    expect(attempts[0][6]).toBe('email-not-configured');
  });

  it('treats undecryptable settings as not configured', async () => {
    mockDecrypt.mockImplementation(() => {
      throw new Error('bad tag');
    });
    const result = await sendEmail(MESSAGE);
    expect(result.error?.code).toBe('email-not-configured');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('never writes the message body or a credential to the database', async () => {
    mockSend.mockResolvedValue({ success: true });
    await sendEmail(MESSAGE);
    mockSend.mockResolvedValue({ success: false, error: { code: 'x', message: 'y' } });
    await sendEmail(MESSAGE);
    const everyParam = JSON.stringify(mockQuery.mock.calls.map(([, params]) => params ?? []));
    expect(everyParam).not.toContain(BODY_MARKER);
    expect(everyParam).not.toContain(SECRET);
  });

  it('still returns the send result when the log write fails', async () => {
    mockSend.mockResolvedValue({ success: true });
    mockQuery.mockImplementation(async (text: string) => {
      if (text.includes('FROM email_settings')) return { rows: [settingsRow] };
      if (text.includes('INSERT INTO email_attempts')) throw new Error('db down');
      return { rows: [] };
    });
    await expect(sendEmail(MESSAGE)).resolves.toEqual({ success: true });
  });

  it('prunes attempts older than 90 days', async () => {
    mockSend.mockResolvedValue({ success: true });
    await sendEmail(MESSAGE);
    expect(calls('DELETE FROM email_attempts')[0]).toEqual([ORG, '90']);
  });
});

describe('sendTestEmail', () => {
  it('records the attempt as a test and updates last_test_*, not last_send_*', async () => {
    mockSend.mockResolvedValue({ success: true });
    const result = await sendTestEmail(ORG, 'admin@example.com');
    expect(result.success).toBe(true);
    const attempts = calls('INSERT INTO email_attempts');
    expect(attempts).toHaveLength(1);
    expect(attempts[0][2]).toBe('test');
    expect(attempts[0][3]).toBe('admin@example.com');
    expect(calls('SET last_send_at')).toHaveLength(0);
    expect(calls('SET last_test_at')[0]).toEqual([ORG, 'success', null]);
  });

  it('records a failed test', async () => {
    mockSend.mockResolvedValue({ success: false, error: { code: 'send-failed', message: 'refused' } });
    const result = await sendTestEmail(ORG, 'admin@example.com');
    expect(result.success).toBe(false);
    expect(calls('INSERT INTO email_attempts')[0][5]).toBe('failed');
    expect(calls('SET last_test_at')[0]).toEqual([ORG, 'failure', 'refused']);
  });
});

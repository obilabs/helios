/**
 * The password setup email as it is built and sent from the outgoing queue
 * (PasswordSetupService.deliverPasswordSetupEmail): it goes through the shared
 * send module, and reports a failure with the provider's code when nothing was
 * sent, so the queue can retry it or show it. Queueing itself is covered in
 * email-queue.service.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type QueryResult = { rows: any[]; rowCount?: number };
let templateRows: any[];
const mockQuery = jest.fn(async (text: string): Promise<QueryResult> => {
  if (text.includes('FROM person_directory')) return { rows: [{ email: 'ava@example.com', first_name: 'Ava <b>', account_status: 'active', person_deleted_at: null }] };
  if (text.includes('FROM organizations')) return { rows: [{ name: 'Example Co' }] };
  if (text.includes('FROM email_templates')) return { rows: templateRows };
  return { rows: [] };
});
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.unstable_mockModule('../config/public-address.js', () => ({ appUrl: () => 'https://helios.example.com' }));

const mockSendEmail = jest.fn<(req: any) => Promise<any>>();
jest.unstable_mockModule('../services/email-delivery.service.js', () => ({ sendEmail: mockSendEmail }));
jest.unstable_mockModule('pg-boss', () => ({ PgBoss: class {} }));

const { PasswordSetupService } = await import('../services/password-setup.service.js');

/** A queued setup email for user-1, as the queue hands it to the sender. */
function item(to: string, expiryHours?: number) {
  return {
    id: 'job-1',
    organizationId: 'org-1',
    purpose: 'password_setup',
    toEmail: to,
    subjectUserId: 'user-1',
    inputs: expiryHours === undefined ? {} : { expiryHours },
    requestedBy: null as string | null,
    attempt: 1,
  };
}

beforeEach(() => {
  templateRows = [];
  mockSendEmail.mockReset();
});

describe('PasswordSetupService.deliverPasswordSetupEmail', () => {
  it('sends the setup link through the shared send module', async () => {
    mockSendEmail.mockResolvedValue({ success: true });
    const sent = await PasswordSetupService.deliverPasswordSetupEmail(item('ava.personal@example.org', 48));

    expect(sent).toEqual({ sent: true });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const req = mockSendEmail.mock.calls[0][0];
    expect(req).toMatchObject({
      organizationId: 'org-1',
      to: 'ava.personal@example.org',
      subject: 'Set up your Example Co account',
      purpose: 'password_setup',
      queueItemId: 'job-1',
    });
    // The token is in the fragment, which a browser never sends to a server.
    expect(req.text).toMatch(/https:\/\/helios\.example\.com\/setup-password#token=[0-9a-f]{64}/);
    expect(req.text).not.toContain('?token=');
    expect(req.text).toContain('48 hours');
    expect(req.html).toContain('Set My Password');
    // The name is escaped in the HTML part.
    expect(req.html).toContain('Ava &lt;b&gt;');
    expect(req.html).not.toContain('Ava <b>');
  });

  it("reports the provider's code when nothing was sent, so the queue can retry or show it", async () => {
    mockSendEmail.mockResolvedValue({ success: false, error: { code: 'email-not-configured', message: 'x' } });
    expect(await PasswordSetupService.deliverPasswordSetupEmail(item('a@example.org'))).toEqual({
      sent: false,
      code: 'email-not-configured',
      message: 'x',
    });
  });

  it('uses an organization template when one is active', async () => {
    templateRows = [{ subject: 'Welcome to {organizationName}', body_html: '<p>Hi {firstName}: {setupLink}</p>' }];
    mockSendEmail.mockResolvedValue({ success: true });
    await PasswordSetupService.deliverPasswordSetupEmail(item('a@example.org'));
    const req = mockSendEmail.mock.calls[0][0];
    expect(req.subject).toBe('Welcome to Example Co');
    expect(req.html).toMatch(/^<p>Hi Ava &lt;b&gt;: https:\/\/helios\.example\.com\/setup-password#token=[0-9a-f]{64}<\/p>$/);
  });
});

/**
 * Add User's password setup email (PasswordSetupService.sendPasswordSetupEmail)
 * goes through the shared send module, and reports false when nothing was sent
 * (the Add User route then says "The password setup email was NOT sent").
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type QueryResult = { rows: any[]; rowCount?: number };
let templateRows: any[];
const mockQuery = jest.fn(async (text: string): Promise<QueryResult> => {
  if (text.includes('FROM organization_users')) return { rows: [{ email: 'ava@example.com', first_name: 'Ava <b>' }] };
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

const { PasswordSetupService } = await import('../services/password-setup.service.js');

beforeEach(() => {
  templateRows = [];
  mockSendEmail.mockReset();
});

describe('PasswordSetupService.sendPasswordSetupEmail', () => {
  it('sends the setup link through the shared send module', async () => {
    mockSendEmail.mockResolvedValue({ success: true });
    const sent = await PasswordSetupService.sendPasswordSetupEmail('user-1', 'org-1', 'ava.personal@example.org', 48);

    expect(sent).toBe(true);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const req = mockSendEmail.mock.calls[0][0];
    expect(req).toMatchObject({
      organizationId: 'org-1',
      to: 'ava.personal@example.org',
      subject: 'Set up your Example Co account',
      purpose: 'password_setup',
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

  it('returns false when email is not configured, so the caller can say so', async () => {
    mockSendEmail.mockResolvedValue({ success: false, error: { code: 'email-not-configured', message: 'x' } });
    expect(await PasswordSetupService.sendPasswordSetupEmail('user-1', 'org-1', 'a@example.org')).toBe(false);
  });

  it('uses an organization template when one is active', async () => {
    templateRows = [{ subject: 'Welcome to {organizationName}', body_html: '<p>Hi {firstName}: {setupLink}</p>' }];
    mockSendEmail.mockResolvedValue({ success: true });
    await PasswordSetupService.sendPasswordSetupEmail('user-1', 'org-1', 'a@example.org');
    const req = mockSendEmail.mock.calls[0][0];
    expect(req.subject).toBe('Welcome to Example Co');
    expect(req.html).toMatch(/^<p>Hi Ava &lt;b&gt;: https:\/\/helios\.example\.com\/setup-password#token=[0-9a-f]{64}<\/p>$/);
  });
});

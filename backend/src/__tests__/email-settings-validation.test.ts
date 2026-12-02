/**
 * Email settings validation and the one-time SMTP_* import
 * (services/email-delivery.service.ts), against the REAL @obilabs/email
 * provider schemas and envelope helpers. Only the database and logger are
 * mocked.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type QueryResult = { rows: any[]; rowCount?: number };
const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<QueryResult>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { decryptConfig } = await import('@obilabs/email');
const { emailEnvelopeKeys } = await import('../lib/email-envelope-key.js');
const { validateEmailSettingsInput, importLegacySmtpEnv, resetLegacyImportForTests } = await import(
  '../services/email-delivery.service.js'
);

const SMTP_BODY = {
  provider: 'smtp',
  config: { host: 'mail.example.com', port: 587, secure: false, username: 'relay', password: 'pw-123' },
  from_address: 'helios@example.com',
  from_name: 'Helios',
};

describe('validateEmailSettingsInput', () => {
  it('accepts a valid SMTP config and normalises the sender', () => {
    const r = validateEmailSettingsInput({ ...SMTP_BODY, from_name: '  ', reply_to: '' });
    expect(r.ok).toBe(true);
    if (r.ok !== true) return;
    expect(r.value.provider).toBe('smtp');
    expect(r.value.config).toEqual(SMTP_BODY.config);
    expect(r.value.fromName).toBeNull();
    expect(r.value.replyTo).toBeNull();
  });

  it('rejects an unknown provider', () => {
    const r = validateEmailSettingsInput({ ...SMTP_BODY, provider: 'carrier-pigeon' });
    expect(r.ok).toBe(false);
    if (r.ok !== false) return;
    expect(r.errors.map((e) => e.field)).toContain('provider');
  });

  it('rejects a bad sender address', () => {
    const r = validateEmailSettingsInput({ ...SMTP_BODY, from_address: 'not-an-email' });
    expect(r.ok).toBe(false);
    if (r.ok !== false) return;
    expect(r.errors.map((e) => e.field)).toContain('from_address');
  });

  it('applies the provider schema: SMTP needs a host and a numeric port', () => {
    const r = validateEmailSettingsInput({ ...SMTP_BODY, config: { port: 'abc' } });
    expect(r.ok).toBe(false);
    if (r.ok !== false) return;
    const fields = r.errors.map((e) => e.field);
    expect(fields).toContain('config.host');
    expect(fields).toContain('config.port');
  });

  it('applies the provider schema: SendGrid keys start with SG.', () => {
    const r = validateEmailSettingsInput({
      provider: 'sendgrid',
      config: { apiKey: 'not-a-sendgrid-key-xxxxxxxx' },
      from_address: 'a@example.com',
    });
    expect(r.ok).toBe(false);
  });

  it('keeps the saved credential when the field is left blank for the same provider', () => {
    const r = validateEmailSettingsInput(
      { ...SMTP_BODY, config: { host: 'new.example.com', port: 465, secure: true, username: 'relay', password: '' } },
      { provider: 'smtp', config: { ...SMTP_BODY.config } },
    );
    expect(r.ok).toBe(true);
    if (r.ok !== true) return;
    expect(r.value.config).toMatchObject({ host: 'new.example.com', port: 465, password: 'pw-123' });
  });

  it('ignores unknown and prototype keys in the provider config', () => {
    const body = JSON.parse(
      '{"provider":"smtp","from_address":"a@example.com","config":{"host":"h","port":25,"__proto__":{"polluted":true},"extra":1}}',
    );
    const r = validateEmailSettingsInput(body);
    expect(r.ok).toBe(true);
    if (r.ok !== true) return;
    expect(Object.keys(r.value.config).sort()).toEqual(['host', 'port', 'secure']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('never carries credentials across to a different provider', () => {
    const r = validateEmailSettingsInput(
      { provider: 'gmail-smtp', config: { username: 'a@example.com' }, from_address: 'a@example.com' },
      { provider: 'smtp', config: { ...SMTP_BODY.config, appPassword: 'x'.repeat(16) } },
    );
    expect(r.ok).toBe(false);
  });
});

describe('importLegacySmtpEnv', () => {
  const ORG = { id: 'org-1', domain: 'example.com' };
  let existing: boolean;
  let inserted: unknown[] | null;

  beforeEach(() => {
    resetLegacyImportForTests();
    existing = false;
    inserted = null;
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (text: string, params?: unknown[]) => {
      if (text.includes('FROM organizations')) return { rows: [ORG] };
      if (text.includes('SELECT 1 FROM email_settings')) return { rows: existing ? [{}] : [] };
      if (text.includes('INSERT INTO email_settings')) {
        inserted = params ?? [];
        return { rows: [{ organization_id: ORG.id }] };
      }
      return { rows: [] };
    });
  });

  it('does nothing without SMTP_HOST', async () => {
    expect(await importLegacySmtpEnv({})).toBe('skipped-no-env');
    expect(inserted).toBeNull();
  });

  it('imports SMTP_* once, encrypted, as a Custom SMTP provider', async () => {
    const env = {
      SMTP_HOST: 'mail.example.com',
      SMTP_PORT: '2525',
      SMTP_SECURE: 'false',
      SMTP_USER: 'relay',
      SMTP_PASS: 'super-secret-pass',
      SMTP_FROM: 'helios@example.com',
      SMTP_FROM_NAME: 'Helios Admin Portal',
    };
    expect(await importLegacySmtpEnv(env)).toBe('imported');
    expect(inserted).not.toBeNull();
    const [orgId, envelope, from, fromName] = inserted as string[];
    expect(orgId).toBe(ORG.id);
    expect(from).toBe('helios@example.com');
    expect(fromName).toBe('Helios Admin Portal');
    // Stored encrypted, never plaintext.
    expect(JSON.stringify(inserted)).not.toContain('super-secret-pass');
    expect(decryptConfig(envelope, emailEnvelopeKeys())).toEqual({
      host: 'mail.example.com',
      port: 2525,
      secure: false,
      username: 'relay',
      password: 'super-secret-pass',
    });

    // Second call in the same process: no further work.
    inserted = null;
    expect(await importLegacySmtpEnv(env)).toBe('skipped-exists');
    expect(inserted).toBeNull();
  });

  it('never overwrites settings an admin already saved', async () => {
    existing = true;
    expect(await importLegacySmtpEnv({ SMTP_HOST: 'mail.example.com' })).toBe('skipped-exists');
    expect(inserted).toBeNull();
  });

  it('falls back to noreply@<organization domain> without SMTP_FROM', async () => {
    expect(await importLegacySmtpEnv({ SMTP_HOST: 'mail.example.com' })).toBe('imported');
    expect((inserted as string[])[2]).toBe('noreply@example.com');
  });

  it('skips invalid values instead of saving them', async () => {
    expect(await importLegacySmtpEnv({ SMTP_HOST: 'mail.example.com', SMTP_PORT: 'abc' })).toBe('skipped-invalid');
    expect(inserted).toBeNull();
  });
});

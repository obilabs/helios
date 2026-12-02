import { describe, it, expect } from 'vitest';
import { PROVIDERS } from './emailProviders';

// The provider ids and credential field names the backend accepts
// (@obilabs/email PROVIDER_IDS; backend SECRET_CONFIG_FIELDS).
const PROVIDER_IDS = ['gmail-relay', 'gmail-smtp', 'resend', 'ses', 'sendgrid', 'smtp'];
const CREDENTIAL_FIELDS = new Set(['password', 'appPassword', 'apiKey', 'accessKeyId', 'secretAccessKey']);

describe('Email settings provider form', () => {
  it('offers exactly the providers the package supports', () => {
    expect(PROVIDERS.map((p) => p.id).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it('marks exactly one provider as recommended', () => {
    expect(PROVIDERS.filter((p) => p.recommended)).toHaveLength(1);
  });

  it('renders every credential as a password field, and only credentials', () => {
    for (const provider of PROVIDERS) {
      for (const field of provider.fields) {
        expect({ provider: provider.id, field: field.key, password: field.type === 'password' }).toEqual({
          provider: provider.id,
          field: field.key,
          password: CREDENTIAL_FIELDS.has(field.key),
        });
      }
    }
  });

  it('hides the Gmail Relay sign-in fields in IP-allowlist mode', () => {
    const relay = PROVIDERS.find((p) => p.id === 'gmail-relay')!;
    const visible = (mode: string) => relay.fields.filter((f) => !f.when || f.when({ mode })).map((f) => f.key);
    expect(visible('username-password')).toEqual(['mode', 'username', 'appPassword']);
    expect(visible('ip-whitelist')).toEqual(['mode']);
  });
});

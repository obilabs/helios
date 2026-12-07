/**
 * D-084: the admin uploads the file Google offers for an OAuth client. Only a
 * "Web application" client with an id and a secret is accepted, and a missing
 * redirect URI is reported rather than silently saved.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';

process.env['APP_URL'] = 'https://helios.example.com';
process.env['EMAIL_ENCRYPTION_KEY'] = process.env['EMAIL_ENCRYPTION_KEY'] || 'a'.repeat(64);

const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));

const svc = await import('../services/google-sign-in-settings.service.js');

const SECRET = `s-${randomUUID()}`;
const ID = '123456789-abcdef.apps.googleusercontent.com';
const REDIRECT = 'https://helios.example.com/api/auth/callback/google';
const webFile = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ web: { client_id: ID, project_id: 'helios-123', client_secret: SECRET, redirect_uris: [REDIRECT], ...over } });

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [], rowCount: 1 });
});

describe('reading the client file', () => {
  it('takes the id, secret, project and redirect URIs of a web client', () => {
    expect(svc.parseClientFile(webFile())).toEqual({ clientId: ID, clientSecret: SECRET, projectId: 'helios-123', redirectUris: [REDIRECT] });
  });

  it('refuses a Desktop client, a file that is not a client, bad JSON, and a missing secret', () => {
    expect(() => svc.parseClientFile(JSON.stringify({ installed: { client_id: ID } }))).toThrow(/Web application/);
    expect(() => svc.parseClientFile(JSON.stringify({ type: 'service_account' }))).toThrow(/not a Google OAuth client file/);
    expect(() => svc.parseClientFile('{not json')).toThrow(/not JSON/);
    expect(() => svc.parseClientFile(webFile({ client_secret: '' }))).toThrow(/no client secret/);
    expect(() => svc.parseClientFile(webFile({ client_id: 'nope' }))).toThrow(/does not look like/);
  });
});

describe('saving it', () => {
  it('stores the secret encrypted, never as given', async () => {
    const r = await svc.saveClientFile('org-1', 'u-1', webFile());
    expect(r.warning).toBeNull();
    const params = mockQuery.mock.calls[0][1] as unknown[];
    expect(params[1]).toBe(ID);
    expect(String(params[2])).not.toContain(SECRET);
  });

  it('warns when Helios\'s redirect URI is not on the client', async () => {
    const r = await svc.saveClientFile('org-1', 'u-1', webFile({ redirect_uris: ['https://other.example.com/cb'] }));
    expect(r.warning).toMatch(/api\/auth\/callback\/google/);
  });

  it('round-trips: the saved client is the one in effect', async () => {
    await svc.saveClientFile('org-1', 'u-1', webFile());
    const envelope = (mockQuery.mock.calls[0][1] as unknown[])[2];
    mockQuery.mockResolvedValueOnce({ rows: [{ client_id: ID, secret_envelope: envelope }] });
    const eff = await svc.effectiveGoogleSignIn();
    expect(eff).toEqual({ config: { clientId: ID, clientSecret: SECRET }, source: 'settings' });
  });
});

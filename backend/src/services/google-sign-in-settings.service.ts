/**
 * Sign in with Google settings (D-084). The admin uploads the JSON file Google
 * offers when a "Web application" OAuth client is created; Helios keeps the
 * client id and the secret (encrypted). A saved client takes precedence over
 * GOOGLE_SIGNIN_CLIENT_ID / _SECRET in the environment.
 */
import { encryptConfig, decryptConfig } from '@obilabs/email';
import { db } from '../database/connection.js';
import { emailEnvelopeKeys } from '../lib/email-envelope-key.js';
import { googleSignInConfig, googleSignInRedirectUri, type GoogleSignInConfig } from '../config/google-sign-in.js';
import { appUrl } from '../config/public-address.js';
import { decodeServiceAccountKey } from './gw-credentials.js';

export class GoogleSignInSettingsError extends Error {}

export interface ParsedClientFile {
  clientId: string;
  clientSecret: string;
  projectId: string | null;
  redirectUris: string[];
}

/**
 * Read Google's downloaded client file. Only a "Web application" client works
 * for signing in to a website; a Desktop or other client file is refused with
 * what to create instead.
 */
export function parseClientFile(text: unknown): ParsedClientFile {
  let json: any;
  try {
    json = typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    throw new GoogleSignInSettingsError('That file is not JSON. Upload the file Google offers to download after creating the client.');
  }
  if (json?.installed) {
    throw new GoogleSignInSettingsError('That is a Desktop app client. Create an OAuth client of type "Web application" and upload its file.');
  }
  const web = json?.web;
  if (!web) {
    throw new GoogleSignInSettingsError('That is not a Google OAuth client file. It should contain a "web" section.');
  }
  const clientId = String(web.client_id ?? '').trim();
  const clientSecret = String(web.client_secret ?? '').trim();
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new GoogleSignInSettingsError('The client ID in that file does not look like a Google OAuth client ID.');
  }
  if (!clientSecret) {
    throw new GoogleSignInSettingsError('That file has no client secret. Download it again from the client page in Google Cloud.');
  }
  const redirectUris = Array.isArray(web.redirect_uris) ? web.redirect_uris.map(String) : [];
  return { clientId, clientSecret, projectId: web.project_id ? String(web.project_id) : null, redirectUris };
}

/** The address Google must send people back to; registered on the client. */
export function redirectUri(): string | null {
  return googleSignInRedirectUri(appUrl());
}

/** The client in use: the one saved in Settings, otherwise the environment's. */
export async function effectiveGoogleSignIn(): Promise<{ config: GoogleSignInConfig | null; source: 'settings' | 'environment' | null }> {
  try {
    const r = await db.query('SELECT client_id, secret_envelope FROM google_sign_in_settings ORDER BY updated_at DESC LIMIT 1');
    const row = r.rows[0];
    if (row) {
      const { clientSecret } = decryptConfig(row.secret_envelope, emailEnvelopeKeys()) as { clientSecret: string };
      if (row.client_id && clientSecret) return { config: { clientId: row.client_id, clientSecret }, source: 'settings' };
    }
  } catch {
    // No table yet (before migration 119) or an unreadable envelope: fall back.
  }
  const env = googleSignInConfig();
  return { config: env, source: env ? 'environment' : null };
}

async function projectOfServiceAccount(organizationId: string): Promise<string | null> {
  try {
    const r = await db.query('SELECT service_account_key FROM gw_credentials WHERE organization_id = $1', [organizationId]);
    if (!r.rows[0]?.service_account_key) return null;
    return decodeServiceAccountKey<{ project_id?: string }>(r.rows[0].service_account_key).project_id ?? null;
  } catch {
    return null;
  }
}

export interface GoogleSignInView {
  on: boolean;
  source: 'settings' | 'environment' | null;
  client_id: string | null;
  redirect_uri: string | null;
  /** The Cloud project of Helios's service account, so the links open the right one. */
  project_id: string | null;
  updated_at: string | null;
}

export async function googleSignInView(organizationId: string): Promise<GoogleSignInView> {
  const { config, source } = await effectiveGoogleSignIn();
  let updatedAt: string | null = null;
  if (source === 'settings') {
    const r = await db.query('SELECT updated_at FROM google_sign_in_settings WHERE organization_id = $1', [organizationId]);
    updatedAt = r.rows[0]?.updated_at ? new Date(r.rows[0].updated_at).toISOString() : null;
  }
  return {
    on: Boolean(config),
    source,
    client_id: config?.clientId ?? null,
    redirect_uri: redirectUri(),
    project_id: await projectOfServiceAccount(organizationId),
    updated_at: updatedAt,
  };
}

/** Save an uploaded client file. Returns a warning when the redirect URI is not registered on it. */
export async function saveClientFile(organizationId: string, userId: string | undefined, fileText: unknown): Promise<{ warning: string | null; clientId: string }> {
  const parsed = parseClientFile(fileText);
  const envelope = encryptConfig({ clientSecret: parsed.clientSecret }, emailEnvelopeKeys());
  await db.query(
    `INSERT INTO google_sign_in_settings (organization_id, client_id, secret_envelope, project_id, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (organization_id) DO UPDATE SET
       client_id = EXCLUDED.client_id, secret_envelope = EXCLUDED.secret_envelope,
       project_id = EXCLUDED.project_id, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [organizationId, parsed.clientId, envelope, parsed.projectId, userId || null],
  );
  const expected = redirectUri();
  const warning = expected && parsed.redirectUris.length > 0 && !parsed.redirectUris.includes(expected)
    ? `This client does not list ${expected} as an authorised redirect URI. Add it to the client in Google Cloud, or Google will refuse the sign-in.`
    : null;
  return { warning, clientId: parsed.clientId };
}

export async function removeClient(organizationId: string): Promise<boolean> {
  const r = await db.query('DELETE FROM google_sign_in_settings WHERE organization_id = $1', [organizationId]);
  return (r.rowCount ?? 0) > 0;
}

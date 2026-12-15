import { request } from '@playwright/test';
import { execSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readSetupTokenFromLogs } from '../tests/utils/setup-token';
import { ADMIN, BASE_URL, DOMAIN, MODE } from './env';

/**
 * Both modes start from the same state: a fresh Helios with one organisation,
 * connected to Google with a throwaway service-account key, and nothing synced.
 *
 *   replay  the disposable stack's token requests are answered by the cassette
 *           replay, so the throwaway key is all it needs.
 *   live    (E2E_SETUP_FRESH=1) a fresh recording stack set up the same way;
 *           then E2E_AFTER_CONNECT, a local command, puts the test tenant's
 *           real (encrypted) credentials in place on the server, so the key
 *           itself never passes through the test. Without E2E_SETUP_FRESH,
 *           live mode uses an existing install and changes nothing.
 *
 * Starting both from the same state is what makes a recording replayable: a
 * sync on an install that already holds data asks Google for less.
 */
export default async function globalSetup(): Promise<void> {
  const fresh = MODE === 'replay' || process.env.E2E_SETUP_FRESH === '1';
  if (!fresh) return;
  const api = await request.newContext({ baseURL: BASE_URL, extraHTTPHeaders: { Origin: BASE_URL } });

  const token = process.env.E2E_SETUP_TOKEN || readSetupTokenFromLogs();
  const setup = await api.post('/api/v1/organization/setup', {
    headers: { 'X-Helios-Setup-Token': token },
    data: {
      organizationName: 'Corp',
      organizationDomain: DOMAIN,
      adminEmail: ADMIN.email,
      adminPassword: ADMIN.password,
      adminFirstName: 'E2E',
      adminLastName: 'Admin',
    },
  });
  // 409: already set up by an earlier run of a kept stack (E2E_KEEP_UP=1).
  if (setup.status() === 409) { await api.dispose(); return; }
  if (!setup.ok()) throw new Error(`setup failed: ${setup.status()} ${await setup.text()}`);

  const signIn = await api.post('/api/auth/sign-in/email', { data: { email: ADMIN.email, password: ADMIN.password } });
  if (!signIn.ok()) throw new Error(`sign-in failed: ${signIn.status()}`);
  // Any GET sets the CSRF cookie; state-changing calls with the session cookie must echo it.
  const current = await api.get('/api/v1/organization/current');
  const org = (await current.json()).data;
  const csrf = (await api.storageState()).cookies.find((c) => c.name === 'helios_csrf')?.value ?? '';

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const connect = await api.post('/api/v1/google-workspace/setup', {
    headers: { 'X-CSRF-Token': csrf },
    data: {
      organizationId: org.id,
      domain: DOMAIN,
      adminEmail: process.env.E2E_GOOGLE_ADMIN_EMAIL || `admin@${DOMAIN}`,
      credentials: {
        type: 'service_account',
        project_id: 'example-project',
        client_email: 'helios-sa@example-project.iam.gserviceaccount.com',
        client_id: '100000000000000000001',
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      },
    },
  });
  if (!connect.ok()) throw new Error(`Google setup failed: ${connect.status()} ${await connect.text()}`);
  await api.dispose();

  if (MODE === 'live' && process.env.E2E_AFTER_CONNECT) {
    execSync(process.env.E2E_AFTER_CONNECT, { stdio: ['ignore', 'inherit', 'inherit'] });
  }
}

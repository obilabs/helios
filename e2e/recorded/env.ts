import { readFileSync } from 'node:fs';

/**
 * The recorded suite runs in one of two modes:
 *
 *   live    against a test install connected to a real test tenant, with the
 *           backend recording Google calls (HELIOS_GOOGLE_CASSETTE_RECORD_DIR).
 *           Each test's time window is written to a markers file so the run can
 *           be split into one cassette per test. Needs, from the environment:
 *           E2E_BASE_URL, E2E_DOMAIN, E2E_ADMIN_EMAIL, E2E_ADMIN_PASSWORD_FILE.
 *   replay  (default) against the disposable stack, which answers Google calls
 *           from the committed, anonymised cassettes. No tenant, no secrets.
 */
export const MODE: 'live' | 'replay' = process.env.E2E_MODE === 'live' ? 'live' : 'replay';

export const BASE_URL = MODE === 'live' ? required('E2E_BASE_URL') : process.env.BASE_URL || 'http://localhost:8083';

/** The tenant's domain: real in live mode, the anonymised stand-in in replay. */
export const DOMAIN = MODE === 'live' ? required('E2E_DOMAIN') : 'corp.example.test';

export const ADMIN = MODE === 'live'
  ? { email: required('E2E_ADMIN_EMAIL'), password: readFileSync(required('E2E_ADMIN_PASSWORD_FILE'), 'utf8').replace(/\r?\n$/, '') }
  // Throwaway values for the disposable stack only.
  : { email: 'e2e-admin@helios-e2e.test', password: 'e2e-admin-password-not-secret-1' };

/** Test personas that exist in the test tenant. Their local parts survive anonymising. */
export const PERSONAS = {
  ava: 'ava.lin',
  marcus: 'marcus.chen',
  priya: 'priya.raman',
  hana: 'hana.brooks',
} as const;

export function personaEmail(key: keyof typeof PERSONAS): string {
  return `${PERSONAS[key]}@${DOMAIN}`;
}

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required in live mode`);
  return v;
}

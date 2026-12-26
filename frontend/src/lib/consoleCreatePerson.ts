import { errorText } from './errorText';
import type { PersonCreateBody } from './people';
/**
 * Creating a person from the Developer Console.
 *
 * Three commands create people: `create user`, `gw users create` and
 * `helios users create`. They share this one flow, and it goes through the same
 * route as the Add User page (POST /api/v1/organization/users), which asks Google
 * first when a Google account is wanted. If Google refuses, nothing is created
 * anywhere. Until 2026-12-05 each command wrote the Helios person first and then
 * called Google itself, so a refused Google create left a person in Helios only.
 */

export type ConsoleApi = (method: string, path: string, body?: unknown) => Promise<any>;
export type ConsoleOut = (type: 'info' | 'success' | 'error', text: string) => void;

export interface NewPerson {
  email: string;
  firstName: string;
  lastName: string;
  password: string;
  inGoogle: boolean;
  department?: string;
  job_title_name?: string;
  role?: string;
  ou?: string;
  /** Google only; Helios always asks for a new password after one an admin set. */
  changePasswordAtNextLogin?: boolean;
  /**
   * `gw users create` for someone already in Helios: create the Google account
   * only, as the command did before. Nothing new is written to Helios.
   */
  googleOnlyIfAlreadyInHelios?: boolean;
}

export interface CreateResult {
  created: boolean;
  platforms: string[];
}

const ALREADY_EXISTS = /already exists/i;
const PARTIALLY_APPLIED = / was created, but /;

export async function createPersonFromConsole(api: ConsoleApi, p: NewPerson, out: ConsoleOut): Promise<CreateResult> {
  out('info', `Creating ${p.email} in ${p.inGoogle ? 'Google Workspace, then Helios' : 'Helios'}`);
  const body: PersonCreateBody = {
    email: p.email,
    first_name: p.firstName,
    last_name: p.lastName,
    department: p.department || null,
    job_title_name: p.job_title_name || null,
    role: p.role || 'user',
    password: p.password,
    password_setup_method: 'admin_set',
    create_in_google: p.inGoogle,
    organizational_unit: p.ou || null,
    change_password_at_next_login: p.changePasswordAtNextLogin !== false,
  };

  let message: string;
  try {
    // Answers core's person item: { data: person }.
    const result = await api('POST', '/api/v1/organization/users', body);
    if (result?.data?.id) {
      if (p.inGoogle) out('success', '  ✓ Created in Google Workspace');
      out('success', '  ✓ Created in Helios');
      return { created: true, platforms: p.inGoogle ? ['Helios', 'Google Workspace'] : ['Helios'] };
    }
    message = errorText(result?.error, 'Unknown error');
  } catch (error: any) {
    message = error?.message || 'Unknown error';
    // partially_applied: the person was created and a step asked for was not done.
    if (PARTIALLY_APPLIED.test(message)) {
      out('error', `  ! ${message}`);
      return { created: true, platforms: p.inGoogle ? ['Helios', 'Google Workspace'] : ['Helios'] };
    }
  }

  if (p.inGoogle && p.googleOnlyIfAlreadyInHelios && ALREADY_EXISTS.test(message)) {
    out('info', '  → Already in Helios; creating the Google Workspace account only');
    try {
      await api('POST', '/api/v1/google/admin/directory/v1/users', {
        primaryEmail: p.email,
        name: { givenName: p.firstName, familyName: p.lastName },
        password: p.password,
        orgUnitPath: p.ou || '/',
        changePasswordAtNextLogin: p.changePasswordAtNextLogin !== false,
      });
      out('success', '  ✓ Created in Google Workspace');
      return { created: true, platforms: ['Google Workspace'] };
    } catch (error: any) {
      out('error', `Failed to create user: ${error?.message || 'Unknown error'}`);
      return { created: false, platforms: [] };
    }
  }

  out('error', `Failed to create user: ${message}`);
  return { created: false, platforms: [] };
}

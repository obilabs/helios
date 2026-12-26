import { describe, it, expect, vi } from 'vitest';
import { createPersonFromConsole, type ConsoleApi } from './consoleCreatePerson';

// Made up at run time: the credential check refuses a password literal in a tracked file.
const PW = `t-${crypto.randomUUID()}`;
const PERSON = { email: 'nobody@example.invalid', firstName: 'No', lastName: 'Body', password: PW };

function run(api: ConsoleApi, extra: Record<string, unknown> = {}) {
  const lines: { type: string; text: string }[] = [];
  const result = createPersonFromConsole(api, { ...PERSON, inGoogle: true, ...extra }, (type, text) => lines.push({ type, text }));
  return { result, lines };
}

describe('createPersonFromConsole', () => {
  it('when Google refuses, reports it and never says the person was created in Helios', async () => {
    const api = vi.fn<ConsoleApi>(async () => {
      throw new Error('Google Workspace refused the new account: Domain not found. Nothing was created in Helios or Google Workspace.');
    });
    const { result, lines } = run(api);
    expect(await result).toEqual({ created: false, platforms: [] });
    // One request: the shared create route. The console makes no Google call of its own.
    expect(api).toHaveBeenCalledTimes(1);
    expect(api.mock.calls[0][0]).toBe('POST');
    expect(api.mock.calls[0][1]).toBe('/api/v1/organization/users');
    expect(lines.map((l) => l.text).join('\n')).not.toMatch(/Created in Helios/);
    expect(lines.at(-1)).toEqual({ type: 'error', text: expect.stringMatching(/Domain not found.*Nothing was created/) });
  });

  it('asks the shared route for both accounts, with the typed password', async () => {
    const api = vi.fn<ConsoleApi>(async () => ({ data: { id: 'p-1' } }));
    const { result, lines } = run(api, { ou: '/Staff', changePasswordAtNextLogin: false });
    expect(await result).toEqual({ created: true, platforms: ['Helios', 'Google Workspace'] });
    expect(api.mock.calls[0][2]).toMatchObject({
      email: PERSON.email, password: PW, password_setup_method: 'admin_set', create_in_google: true,
      organizational_unit: '/Staff', change_password_at_next_login: false,
    });
    expect(lines.filter((l) => l.type === 'success').map((l) => l.text)).toEqual(['  ✓ Created in Google Workspace', '  ✓ Created in Helios']);
  });

  it('creates in Helios only when no Google account is asked for', async () => {
    const api = vi.fn<ConsoleApi>(async () => ({ data: { id: 'p-1' } }));
    const { result } = run(api, { inGoogle: false });
    expect(await result).toEqual({ created: true, platforms: ['Helios'] });
    expect(api.mock.calls[0][2]).toMatchObject({ create_in_google: false });
  });

  it('gw users create for someone already in Helios creates the Google account only', async () => {
    const api = vi.fn<ConsoleApi>(async (_m, path) => {
      if (path === '/api/v1/organization/users') throw new Error('User with this email already exists');
      return { id: 'g-1' };
    });
    const { result } = run(api, { googleOnlyIfAlreadyInHelios: true });
    expect(await result).toEqual({ created: true, platforms: ['Google Workspace'] });
    expect(api.mock.calls[1][1]).toBe('/api/v1/google/admin/directory/v1/users');
  });

  it('other commands treat "already exists" as a failure', async () => {
    const api = vi.fn<ConsoleApi>(async () => { throw new Error('User with this email already exists'); });
    const { result } = run(api);
    expect(await result).toEqual({ created: false, platforms: [] });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('a partial create (created, a step not done) counts as created and says what was not done', async () => {
    const api = vi.fn<ConsoleApi>(async () => {
      throw new Error('nobody@example.invalid was created, but these steps were not done: google_licence.');
    });
    const { result, lines } = run(api);
    expect(await result).toEqual({ created: true, platforms: ['Helios', 'Google Workspace'] });
    expect(lines.at(-1)?.text).toMatch(/was created, but/);
  });
});

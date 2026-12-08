/**
 * Two-factor sign-in, the parts no unit test of a route reaches:
 *
 * 1. better-auth records that a person has two-factor on in
 *    organization_users.two_factor_enabled (mapped in lib/auth.ts). The
 *    two_factor row's own `enabled` column is never set by it, so anything
 *    reading that column reports everyone as not enrolled.
 * 2. Turning two-factor on, and signing in with a code, answer with several
 *    cookies at once. nginx's default header buffer refused that answer, so
 *    the browser got an error page after the server had already finished.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');
const REPO = join(SRC, '..', '..');

const read = (...p: string[]) => readFileSync(join(...p), 'utf8');

describe('two-factor status is read where better-auth writes it', () => {
  it.each([
    ['index.ts'],
    ['services/oauth-token-sync.service.ts'],
  ])('%s reads organization_users.two_factor_enabled, not two_factor.enabled', (file) => {
    const code = read(SRC, file);
    expect(code).toMatch(/two_factor_enabled/);
    expect(code).not.toMatch(/tf\.enabled/);
    expect(code).not.toMatch(/SELECT\s+enabled\s+FROM\s+two_factor/i);
  });

  it('auth.ts still maps twoFactorEnabled to that column', () => {
    expect(read(SRC, 'lib', 'auth.ts')).toMatch(/twoFactorEnabled:\s*'two_factor_enabled'/);
  });
});

describe('the bundled nginx passes sign-in answers with several cookies', () => {
  it.each([['nginx.conf'], ['nginx.prod.conf']])('%s sets a header buffer of at least 16k', (file) => {
    const conf = read(REPO, 'nginx', file);
    const m = conf.match(/proxy_buffer_size\s+(\d+)k;/);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(16);
  });
});

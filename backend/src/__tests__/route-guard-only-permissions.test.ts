/**
 * One route guard: requirePermission.
 *
 * Who may call a route is decided by the permissions of the caller's roles
 * (@obilabs/core), through middleware/require-permission.ts, and who a call
 * may act on by the target rule (lib/account-guard.ts). There is no second
 * way in: no admin-only middleware, no role-name list, no "manager" or
 * "hr_admin" shortcut, no exception for a person's direct reports.
 *
 * This reads the source of every router and of the auth middleware and fails
 * when any of those comes back. A handler that checks the caller inline uses
 * sessionHolds(req.user, '<permission>') from utils/roles.ts.
 *
 * WHEN THIS FAILS: guard the route with requirePermission(...). If a line is
 * genuinely not about the caller's access (for example the AI assistant's own
 * configured role), add it to ALLOWED with the reason.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..');
const ROUTES_DIR = join(SRC, 'routes');

/** Guards and checks that decide access some other way than by permission. */
const FORBIDDEN: { name: string; pattern: RegExp }[] = [
  { name: 'requireAdmin', pattern: /\brequireAdmin\b/ },
  { name: 'checkAdmin', pattern: /\bcheckAdmin\b/ },
  { name: 'requireRole', pattern: /\brequireRole\b/ },
  { name: 'requirePlatformOwner', pattern: /\brequirePlatformOwner\b/ },
  { name: 'isAdminRole (a role name, not a permission)', pattern: /\bisAdminRole\s*\(/ },
  { name: 'a comparison with the caller\'s role name', pattern: /(req\.user\??\.role|\buserRole)\s*[!=]==?/ },
  { name: 'the hr_admin role', pattern: /['"]hr_admin['"]/ },
  { name: 'a manager role check', pattern: /role\s*[!=]==?\s*['"]manager['"]|['"]manager['"]\s*[!=]==?\s*\w*[rR]ole\b/ },
  { name: 'the direct-report exception', pattern: /\bisDirectReport\b|reports_to_id\s*=\s*\$\d+\s*AND[^\n]*req\.user/ },
];

/**
 * Lines that match a pattern above but are not about the caller's access.
 * Key: "<file>:<trimmed line>". Each entry carries the reason.
 */
const ALLOWED: Record<string, string> = {};

/** Every route file, the auth middleware and the permission guard. */
const FILES = [
  ...readdirSync(ROUTES_DIR).filter((f) => f.endsWith('.ts')).map((f) => join('routes', f)),
  join('middleware', 'auth.ts'),
  join('middleware', 'require-permission.ts'),
];

function codeLines(file: string): { n: number; line: string }[] {
  return readFileSync(join(SRC, file), 'utf8')
    .split('\n')
    .map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => {
      const t = line.trim();
      return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    });
}

describe('requirePermission is the only route guard', () => {
  it('reads the routers', () => {
    expect(FILES.length).toBeGreaterThan(40);
  });

  for (const { name, pattern } of FORBIDDEN) {
    it(`no router or auth middleware uses ${name}`, () => {
      const offenders = FILES.flatMap((file) =>
        codeLines(file)
          .filter(({ line }) => pattern.test(line))
          .filter(({ line }) => !ALLOWED[`${file.replace(/\\/g, '/')}:${line.trim()}`])
          .map(({ n, line }) => `${file.replace(/\\/g, '/')}:${n}: ${line.trim().slice(0, 100)}`),
      );
      expect(offenders).toEqual([]);
    });
  }

  it('the allow-list has no stale entries', () => {
    const present = new Set(
      FILES.flatMap((file) => codeLines(file).map(({ line }) => `${file.replace(/\\/g, '/')}:${line.trim()}`)),
    );
    expect(Object.keys(ALLOWED).filter((k) => !present.has(k))).toEqual([]);
  });
});

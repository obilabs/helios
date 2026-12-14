/**
 * Audit action names come from route words, never from ids, addresses or
 * usernames in the URL. The audit log's action filter listed ":id.delete",
 * "PassCheck194750.delete" and an email address (trial, 2026-12-01).
 */
import { jest, describe, it, expect } from '@jest/globals';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditAction } from '@obilabs/core';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const { getActionName } = await import('../middleware/audit.middleware.js');
const { AuditActions } = await import('../services/security-audit.service.js');

describe('audit action names', () => {
  it('skips a trailing uuid', () => {
    expect(getActionName('DELETE', '/api/v1/signatures/templates/3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b')).toBe('templates.delete');
  });
  it('skips an email address, encoded or not', () => {
    expect(getActionName('DELETE', '/api/v1/google-workspace/groups/passcheck-194750%40example.org')).toBe('groups.delete');
    expect(getActionName('PATCH', '/api/v1/google-workspace/groups/passcheck@example.org')).toBe('groups.update');
  });
  it('skips a username or Google id', () => {
    expect(getActionName('DELETE', '/api/v1/google-workspace/groups/PassCheck194750')).toBe('groups.delete');
  });
  it('keeps a plain trailing route word', () => {
    expect(getActionName('POST', '/api/v1/lifecycle/requests/3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b/approve')).toBe('approve.create');
  });
});

/**
 * A change is never stored as a read. Every POST and DELETE under
 * /organization used to be named "organization.read", so adding a group member
 * or a mail delegate looked like a read in the audit log.
 */
describe('audit action names for writes', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const index = fs.readFileSync(path.join(src, 'index.ts'), 'utf8');

  // A stand-in for each kind of path parameter, as a real request would carry it.
  function fill(routePath: string): string {
    return routePath.replace(/:(\w+)/g, (_m, name: string) => {
      if (/email/i.test(name)) return 'person%40example.org';
      if (/id$/i.test(name)) return '3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b';
      return 'Sample_123';
    });
  }

  // Every write route the application registers: each router in index.ts under
  // its mount, read from the route file itself, so a new route is covered
  // without being added here.
  function writeRoutes(): Array<{ method: string; path: string }> {
    const files = new Map<string, string>();
    for (const m of index.matchAll(/import\s+(\w+)\s+from\s+'\.\/routes\/([\w.-]+)\.js'/g)) {
      files.set(m[1], `${m[2]}.ts`);
    }
    const routes: Array<{ method: string; path: string }> = [];
    for (const m of index.matchAll(/apiRouter\.use\((?:'([^']*)',\s*)?(\w+)\)/g)) {
      const file = files.get(m[2]);
      if (!file) continue;
      const source = fs.readFileSync(path.join(src, 'routes', file), 'utf8');
      for (const r of source.matchAll(/router\.(post|put|patch|delete)\(\s*['"`]([^'"`]*)['"`]/g)) {
        const routePath = r[2] === '/' ? '' : r[2];
        routes.push({ method: r[1].toUpperCase(), path: fill(`/api/v1${m[1] || ''}${routePath}`) });
      }
    }
    return routes;
  }

  const routes = writeRoutes();

  it('finds the write routes it is meant to walk', () => {
    expect(routes.length).toBeGreaterThan(200);
    expect(routes).toContainEqual({ method: 'POST', path: '/api/v1/organization/delegations' });
    expect(routes).toContainEqual({
      method: 'DELETE',
      path: '/api/v1/organization/access-groups/3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b/members/3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b',
    });
  });

  it('never names a write a read, on any registered route', () => {
    const reads = routes
      .map((r) => `${r.method} ${r.path} -> ${getActionName(r.method, r.path)}`)
      .filter((line) => line.endsWith('.read'));
    expect(reads).toEqual([]);
  });

  it('builds every name from route words only, short enough to store', () => {
    for (const r of routes) {
      const action = getActionName(r.method, r.path);
      expect(auditAction.safeParse(action).success).toBe(true);
      expect(action.length).toBeLessThanOrEqual(100);
    }
  });

  const id = '3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b';
  it.each([
    ['POST', '/api/v1/organization/access-groups', 'organization.access_groups.create'],
    ['PUT', `/api/v1/organization/access-groups/${id}`, 'organization.access_groups.update'],
    ['DELETE', `/api/v1/organization/access-groups/${id}`, 'organization.access_groups.delete'],
    ['POST', `/api/v1/organization/access-groups/${id}/members`, 'organization.access_groups.members.create'],
    ['DELETE', `/api/v1/organization/access-groups/${id}/members/${id}`, 'organization.access_groups.members.delete'],
    ['POST', '/api/v1/organization/delegations', 'organization.delegations.create'],
    ['DELETE', '/api/v1/organization/delegations', 'organization.delegations.delete'],
    ['POST', '/api/v1/organization/security/oauth-apps/sync', 'organization.security.oauth_apps.sync.create'],
    ['DELETE', '/api/v1/organization/feature-flags/nav.security_events', 'organization.feature_flags.delete'],
    ['PUT', '/api/organization/settings', 'organization.settings.update'],
    ['PATCH', '/api/v1/organization', 'organization.update'],
    ['DELETE', '/api/v1/settings/google-sign-in', 'settings.delete'],
    ['POST', '/api/v1/settings/email/test', 'settings.create'],
  ])('%s %s is %s', (method, route, action) => {
    expect(getActionName(method, route)).toBe(action);
  });

  it('keeps the names that were already right', () => {
    expect(getActionName('POST', '/api/v1/organization/setup')).toBe('organization.setup');
    expect(getActionName('DELETE', `/api/v1/organization/users/${id}`)).toBe('person.delete');
  });

  it('still names a read a read', () => {
    expect(getActionName('GET', '/api/v1/organization/access-groups')).toBe('organization.access_groups.read');
    expect(getActionName('GET', '/api/v1/settings/email')).toBe('settings.read');
  });

  it('falls back to the plain organization name when the path is too long to store', () => {
    const long = `/api/v1/organization/${'a'.repeat(120)}`;
    expect(getActionName('POST', long)).toBe('organization.create');
  });
});

/**
 * Every action Helios writes to the audit log has core's form (@obilabs/core
 * `auditAction`: `<thing>.<verb>`, lowercase, words joined with `_`) and none
 * of the names core replaced (VOCABULARY.md, "Audit action names"): sign_in
 * not login, two_factor not mfa, api_key not api.key, person or account not
 * user, group_member not group.member.
 */
describe('audit action names have the core form', () => {
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

  function files(dir: string): string[] {
    const out: string[] = [];
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) {
        if (name !== '__tests__' && name !== 'knowledge') out.push(...files(full));
      } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
        out.push(full);
      }
    }
    return out;
  }

  /** Replaced forms, as a reason; a name matching one is refused. */
  const REPLACED: Array<[RegExp, string]> = [
    [/(^|\.)login(\.|$)/, 'auth.sign_in'],
    [/(^|\.)logout(\.|$)/, 'auth.sign_out'],
    [/(^|\.)mfa(\.|$)/, 'auth.two_factor'],
    [/^api\.key\./, 'api_key.*'],
    [/^user\./, 'person.* or account.*'],
    [/^group\.member\./, 'group_member.*'],
    [/^service\.account\./, 'service_account.*'],
    [/^mail\.delegation\./, 'mail_delegate.*'],
  ];

  function problems(action: string, where: string): string[] {
    const out: string[] = [];
    if (!auditAction.safeParse(action).success) out.push(`${where}: ${action} (not <thing>.<verb>)`);
    for (const [re, instead] of REPLACED) if (re.test(action)) out.push(`${where}: ${action} (use ${instead})`);
    return out;
  }

  /** An action written with a template: each ${...} stands for a lowercase word. */
  const sample = (template: string) => template.replace(/\$\{[^}]+\}/g, 'word');

  it('every AuditActions name', () => {
    const bad = Object.entries(AuditActions).flatMap(([key, value]) => problems(value, `AuditActions.${key}`));
    expect(bad).toEqual([]);
  });

  it('every name the request middleware derives, on every registered write route', () => {
    const index = fs.readFileSync(path.join(src, 'index.ts'), 'utf8');
    const routeFiles = new Map<string, string>();
    for (const m of index.matchAll(/import\s+(\w+)\s+from\s+'\.\/routes\/([\w.-]+)\.js'/g)) routeFiles.set(m[1], `${m[2]}.ts`);
    const bad: string[] = [];
    for (const m of index.matchAll(/apiRouter\.use\((?:'([^']*)',\s*)?(\w+)\)/g)) {
      const file = routeFiles.get(m[2]);
      if (!file) continue;
      const source = fs.readFileSync(path.join(src, 'routes', file), 'utf8');
      for (const r of source.matchAll(/router\.(post|put|patch|delete)\(\s*['"`]([^'"`]*)['"`]/g)) {
        const p = `/api/v1${m[1] || ''}${r[2] === '/' ? '' : r[2]}`.replace(/:(\w+)/g, '3f2a1c9e-8b7d-4e6f-9a1b-2c3d4e5f6a7b');
        bad.push(...problems(getActionName(r[1].toUpperCase(), p), `${r[1].toUpperCase()} ${p}`));
      }
    }
    expect(bad).toEqual([]);
  });

  it('every action written by name in the code', () => {
    const bad: string[] = [];
    for (const file of files(src)) {
      const text = fs.readFileSync(file, 'utf8');
      const where = path.relative(src, file).replace(/\\/g, '/');
      // Passed to the audit service: securityAudit.log / logRequired / logAuth / ...
      if (/securityAudit\.|recordAuditWriteFailure|AuditLogEntry/.test(text)) {
        for (const m of text.matchAll(/\baction:\s*(['`])([^'`]+)\1/g)) {
          if (/^[A-Z_]+$/.test(m[2])) continue; // AuditActions key names, checked above
          // Only audit calls: skip unrelated `action:` properties near no audit call.
          const before = text.slice(Math.max(0, m.index! - 400), m.index!);
          if (!/securityAudit\.\w+\(\s*\{|log(?:Required)?\(\s*\{|recordAuditWriteFailure\(\s*\{/.test(before)) continue;
          bad.push(...problems(sample(m[2]), where));
        }
      }
      // Written straight into an audit table.
      for (const m of text.matchAll(/INSERT INTO (?:security_audit_logs|activity_logs)\s*\(([^)]*)\)\s*VALUES\s*\(([\s\S]*?)\)\s*(?:RETURNING|`)/g)) {
        const cols = m[1].split(',').map((c) => c.trim());
        const vals = m[2].split(',').map((v) => v.trim());
        const value = vals[cols.indexOf('action')];
        const literal = value && /^'([^']*)'$/.exec(value);
        if (literal) bad.push(...problems(literal[1], where));
      }
    }
    expect(bad).toEqual([]);
  });

  it('the action the API proxies write', () => {
    for (const [file, prefix] of [['middleware/transparent-proxy.ts', 'google_api'], ['middleware/microsoft-transparent-proxy.ts', 'microsoft_graph']]) {
      const text = fs.readFileSync(path.join(src, file), 'utf8');
      const m = new RegExp('`(' + prefix + '[^`]*)`').exec(text);
      expect(m).not.toBeNull();
      expect(problems(sample(m![1]), file)).toEqual([]);
    }
  });
});

/**
 * Every API route lives under /api/v1. The only paths outside it are:
 *
 *   /api/auth  the sign-in library (better-auth's own base path)
 *   /api/t     the email tracking pixel (its URLs sit in sent mail)
 *   /a         the signature asset proxy (its URLs sit in sent mail)
 *
 * plus the pages that are not API at all (/health, /, /platform). Helios used
 * to serve every router twice, at /api and at /api/v1; one mount means one
 * place to guard, audit and document each route.
 *
 * Source analysis, like route-auth-coverage.test.ts: it reads index.ts,
 * api-mount.ts (where index.ts mounts the API), the routers mounted without a
 * path, and the files that call the API, so it needs no database and no
 * running app. api-mount.test.ts calls the mounted app by request; this test
 * keeps a new mount from being added in a shape it cannot read.
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND_SRC = join(HERE, '..');
const REPO = join(BACKEND_SRC, '..', '..');
const INDEX_TS = join(BACKEND_SRC, 'index.ts');
const API_MOUNT_TS = join(BACKEND_SRC, 'api-mount.ts');

/** API paths allowed outside /api/v1, with what they are. */
const OUTSIDE_V1: Record<string, string> = {
  '/api/auth': 'sign-in library',
  '/api/auth/*': 'sign-in library',
  '/api/t': 'tracking pixel',
  '/a': 'signature asset proxy',
};

/** Paths that are pages, not API. */
const NOT_API = new Set(['/health', '/', '/platform']);

const METHODS = 'use|get|post|put|patch|delete|all';

interface Mount {
  path: string;
  /** The rest of the call after the path: the handlers. */
  rest: string;
  where: string;
}

function isUnderV1(path: string): boolean {
  return path === '/api/v1' || path.startsWith('/api/v1/');
}

/** The source of a call starting at `open` (the index of its "("), to its matching ")". */
function callBody(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')' && --depth === 0) return src.slice(open + 1, i);
  }
  return src.slice(open + 1);
}

/** Every `<name>.<method>(path, ...)` in `src` whose path is a string or an array of strings. */
function pathCalls(src: string, name: string, where: string): Mount[] {
  const found: Mount[] = [];
  const re = new RegExp(`\\b${name}\\.(?:${METHODS})\\(`, 'g');
  for (const m of src.matchAll(re)) {
    const body = callBody(src, m.index! + m[0].length - 1).trim();
    const single = /^'([^']+)'\s*,?([\s\S]*)$/.exec(body);
    const list = /^\[([^\]]*)\]\s*,?([\s\S]*)$/.exec(body);
    if (single) {
      found.push({ path: single[1], rest: single[2].trim(), where });
    } else if (list) {
      for (const p of list[1].matchAll(/'([^']+)'/g)) found.push({ path: p[1], rest: list[2].trim(), where });
    }
  }
  return found;
}

/** Routers mounted on the app without a path declare their full paths; read them. */
function pathlessRouterCalls(src: string): Mount[] {
  const found: Mount[] = [];
  for (const m of src.matchAll(/\bapp\.use\(\s*([A-Za-z0-9_]+)\s*\)/g)) {
    const variable = m[1];
    const imp = new RegExp(`import\\s+${variable}\\s+from\\s+'(\\./[^']+)\\.js'`).exec(src);
    if (!imp) continue; // a middleware function from a named import, not a router
    const file = join(BACKEND_SRC, `${imp[1]}.ts`);
    const routerSrc = readFileSync(file, 'utf8');
    found.push(...pathCalls(routerSrc, variable, relative(BACKEND_SRC, file)));
  }
  return found;
}

function appMounts(): Mount[] {
  const index = readFileSync(INDEX_TS, 'utf8');
  const mount = readFileSync(API_MOUNT_TS, 'utf8');
  return [
    ...pathCalls(index, 'app', 'index.ts'), ...pathlessRouterCalls(index),
    ...pathCalls(mount, 'app', 'api-mount.ts'), ...pathlessRouterCalls(mount),
  ];
}

/** The first argument of every `app.<method>(` call in api-mount.ts that is not a path this test reads. */
function unreadableMounts(): string[] {
  const src = readFileSync(API_MOUNT_TS, 'utf8');
  const out: string[] = [];
  for (const m of src.matchAll(new RegExp(`\\bapp\\.(?:${METHODS})\\(`, 'g'))) {
    const body = callBody(src, m.index! + m[0].length - 1).trim();
    if (/^'[^']+'/.test(body) || /^\[\s*'/.test(body)) continue;
    const pathless = /^([A-Za-z0-9_]+)\s*$/.exec(body);
    if (pathless && new RegExp(`import\\s+${pathless[1]}\\s+from\\s+'\\./`).test(src)) continue;
    out.push(body.split('\n')[0]);
  }
  return out;
}

/**
 * `app.use('/api', ...)` serves no route of its own only when its one handler
 * is the audit middleware (it records and calls next), or it is the final
 * not-found reply and nothing else.
 */
function isApiWideNonRoute(m: Mount): boolean {
  if (m.path !== '/api') return false;
  if (m.rest === 'auditMiddleware') return true;
  return /^\(\s*_req[^,()]*,\s*res[^,()]*\)\s*=>\s*\{\s*notFound\(res,[^;]*\);\s*\}$/.test(m.rest);
}

describe('route location: one API mount, /api/v1', () => {
  const mounts = appMounts();

  it('every mount in api-mount.ts has a path this test can read, or is a router that declares its own', () => {
    expect(unreadableMounts()).toEqual([]);
  });

  it('index.ts mounts the API in one call; its own /api paths are the API docs only', () => {
    const src = readFileSync(INDEX_TS, 'utf8');
    expect(src.match(/\bmountApi\(app\)/g)).toHaveLength(1);
    const own = pathCalls(src, 'app', 'index.ts').filter((m) => m.path === '/a' || m.path.startsWith('/api')).map((m) => m.path);
    expect(own.sort()).toEqual(['/api/v1/docs', '/api/v1/openapi.json']);
  });

  it('both answer 503 when the build has no API document', () => {
    const own = pathCalls(readFileSync(INDEX_TS, 'utf8'), 'app', 'index.ts').filter((m) => m.path.startsWith('/api/v1/'));
    expect(own.map((m) => [m.path, /^requireApiDocument,/.test(m.rest)]))
      .toEqual([['/api/v1/docs', true], ['/api/v1/openapi.json', true]]);
  });

  it('finds the mounts to check', () => {
    expect(mounts.some((m) => m.path === '/api/v1')).toBe(true);
    expect(mounts.some((m) => m.path === '/api/t')).toBe(true);
    // The proxies, read from their own files.
    expect(mounts.some((m) => m.where.startsWith('middleware') && m.path.includes('/google/'))).toBe(true);
    expect(mounts.some((m) => m.where.startsWith('middleware') && m.path.includes('/microsoft/graph/'))).toBe(true);
  });

  it('only /api/auth, /api/t and /a are served outside /api/v1', () => {
    const outside = mounts
      .filter((m) => !isUnderV1(m.path))
      .filter((m) => !(m.path in OUTSIDE_V1))
      .filter((m) => !NOT_API.has(m.path))
      .filter((m) => !isApiWideNonRoute(m))
      .map((m) => `${m.where}: ${m.path}`);
    expect(outside).toEqual([]);
  });

  it('the API router is mounted once, at /api/v1', () => {
    const apiRouterMounts = mounts.filter((m) => /^apiRouter\b/.test(m.rest)).map((m) => m.path);
    expect(apiRouterMounts).toEqual(['/api/v1']);
  });

  it('the Google and Microsoft Graph proxies are under /api/v1', () => {
    const proxies = mounts.filter((m) => m.where.startsWith('middleware')).map((m) => m.path);
    expect(proxies.sort()).toEqual(['/api/v1/google/*', '/api/v1/microsoft/graph/*']);
  });

  it('a request to any other /api path answers not found, after every API mount', () => {
    const src = readFileSync(API_MOUNT_TS, 'utf8');
    const notFoundAt = src.search(/app\.use\(\s*'\/api'\s*,\s*\([^)]*\)\s*=>\s*\{\s*notFound\(/);
    expect(notFoundAt).toBeGreaterThan(-1);
    const lastMount = Math.max(
      src.lastIndexOf("app.use('/api/v1', apiRouter)"),
      src.lastIndexOf('app.use(transparentProxyRouter)'),
      src.lastIndexOf('app.use(microsoftTransparentProxyRouter)'),
    );
    expect(notFoundAt).toBeGreaterThan(lastMount);
  });
});

// ---------------------------------------------------------------------------
// Callers: nothing asks for an API path outside /api/v1 that is not served.
// ---------------------------------------------------------------------------

/** A quoted or globbed `/api/<name>` whose first segment is not v1, auth or t. */
const BARE_API = /(?:['"`]|\*\*)\/api\/(?!(?:v1|auth|t)\b)[A-Za-z]/g;

function walk(dir: string, accept: (file: string) => boolean, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, accept, out);
    else if (accept(full)) out.push(full);
  }
  return out;
}

const isTs = (file: string) => /\.(ts|tsx)$/.test(file);

describe('route location: callers use /api/v1', () => {
  const sources = [
    ...walk(join(REPO, 'frontend', 'src'), isTs),
    ...walk(join(REPO, 'e2e'), isTs),
    // Backend code that calls its own API (the in-process MCP and proxy calls).
    // Tests build their own small apps on whatever paths they like.
    ...walk(BACKEND_SRC, (f) => isTs(f) && !/[\\/]__tests__[\\/]/.test(f) && !/\.test\.ts$/.test(f)),
  ];

  it('finds files to check', () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it('no caller uses an unversioned /api path', () => {
    const bare: string[] = [];
    for (const file of sources) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        for (const m of line.matchAll(BARE_API)) {
          bare.push(`${relative(REPO, file).replace(/\\/g, '/')}:${i + 1}: ${line.slice(m.index!, m.index! + 40).trim()}`);
        }
      });
    }
    expect(bare).toEqual([]);
  });
});

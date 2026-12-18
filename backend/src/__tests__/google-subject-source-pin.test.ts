/**
 * Source pin: who a Google token may act as.
 *
 * A domain-wide delegation token acts as its `subject`. Every token that acts
 * as one person is built by `userClient` in lib/google-delegation-subject.ts,
 * which checks the address against the workspace's verified domains first.
 * Everywhere else in backend/src a token's subject must be the admin saved
 * with the service account, which every builder names `adminEmail` (or the
 * column, `admin_email`).
 *
 * This reads the source of backend/src (tests and scripts/ excluded: scripts
 * run by hand with their own settings) and fails when:
 *   - a `new JWT({...})` outside the helper has a subject named anything else;
 *   - a JWT is built in a form the scan cannot read (not one object literal),
 *     so every construction counted is one checked;
 *   - a token is signed by hand (`jwt.sign`) outside the proxy;
 *   - a guessed `admin@<domain>` address is built anywhere.
 *
 * Allowed by path, each for the reason given:
 */
import { describe, it, expect } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('..', import.meta.url));

/** Subjects outside the helper: the stored admin, by the name every builder gives it. */
const STORED_ADMIN_NAMES = new Set(['adminEmail', 'admin_email']);

/** Files whose JWT subject is not one of the names above, and why that is allowed. */
const SUBJECT_ALLOWED: Record<string, string> = {
  // The one builder of per-person clients: personSubject() checks the domain first.
  'lib/google-delegation-subject.ts': 'who.subject',
  // `subject` is row.admin_email, passed to the probe (checkAll).
  'services/google-scope-grants.service.ts': 'subject',
  // `subject` is r.rows[0].admin_email two lines above.
  'services/group-scenarios/google-groups.gateway.ts': 'subject',
};

/** The only file that signs a Google assertion by hand: the proxy, after inWorkspaceDomains. */
const HAND_SIGNED_ALLOWED = new Set(['middleware/transparent-proxy.ts']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' || e.name === 'scripts' ? [] : sourceFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [p] : [];
  });
}

const files = sourceFiles(SRC).map((p) => ({ path: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));

/**
 * The source with comments blanked out (strings and template literals kept),
 * so a comment that mentions `new JWT()` is not a construction and a URL in a
 * string is not a comment. Offsets are kept: blanked characters become spaces.
 */
function withoutComments(text: string): string {
  const out = text.split('');
  let i = 0;
  // Template literals can nest code (`${ ... }`); the stack says what closes next.
  const stack: Array<'tpl' | 'code'> = [];
  let braces = 0;
  const braceStack: number[] = [];
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    const inTemplate = stack[stack.length - 1] === 'tpl';
    if (inTemplate) {
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { stack.pop(); i++; continue; }
      if (c === '$' && n === '{') { stack.push('code'); braceStack.push(braces); braces = 0; i += 2; continue; }
      i++;
      continue;
    }
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') out[i++] = ' ';
      continue;
    }
    if (c === '/' && n === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (; i < stop; i++) if (text[i] !== '\n') out[i] = ' ';
      continue;
    }
    if (c === '\'' || c === '"') {
      i++;
      while (i < text.length && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c === '`') { stack.push('tpl'); i++; continue; }
    if (stack.length && c === '{') braces++;
    if (stack.length && c === '}') {
      if (braces === 0) { stack.pop(); braces = braceStack.pop() ?? 0; i++; continue; }
      braces--;
    }
    i++;
  }
  return out.join('');
}

/** Every `new JWT(` / `new google.auth.JWT(` / `new <anything>.JWT(` in comment-free source. */
const JWT_CONSTRUCTION = /new\s+(?:[A-Za-z_$][\w$]*\s*\.\s*)*JWT\s*\(/g;

/** The index just past the bracket that closes the one at `open`, skipping strings. */
function closing(text: string, open: number): number {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const want: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '\'' || c === '"' || c === '`') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (pairs[c]) want.push(pairs[c]);
    else if (c === want[want.length - 1]) {
      want.pop();
      if (!want.length) return i + 1;
    }
  }
  return -1;
}

/** The top-level `key: value` entries of an object literal's body, split on top-level commas. */
function topLevelEntries(body: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\'' || c === '"' || c === '`') {
      for (i++; i < body.length && body[i] !== c; i++) if (body[i] === '\\') i++;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { entries.push(body.slice(start, i)); start = i + 1; }
  }
  entries.push(body.slice(start));
  return entries.map((e) => e.trim()).filter(Boolean);
}

interface JwtConstruction {
  line: number;
  /** False when the argument is not one object literal (a variable, positional arguments, ...). */
  parsed: boolean;
  /** The subject expression; null when the literal names none (the service account itself). */
  subject: string | null;
}

/** Every JWT construction in `text`, with the subject of those written as one object literal. */
function jwtConstructions(text: string): JwtConstruction[] {
  const code = withoutComments(text);
  const out: JwtConstruction[] = [];
  JWT_CONSTRUCTION.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JWT_CONSTRUCTION.exec(code))) {
    const open = m.index + m[0].length - 1;
    const line = code.slice(0, m.index).split('\n').length;
    const end = closing(code, open);
    const arg = end === -1 ? '' : code.slice(open + 1, end - 1).trim().replace(/,\s*$/, '');
    if (!arg.startsWith('{') || closing(arg, 0) !== arg.length) {
      out.push({ line, parsed: false, subject: null });
      continue;
    }
    const entries = topLevelEntries(arg.slice(1, -1));
    if (entries.some((e) => e.startsWith('...'))) {
      // A spread can carry a subject the scan cannot see.
      out.push({ line, parsed: false, subject: null });
      continue;
    }
    const subjectEntry = entries.find((e) => /^(['"]?)subject\1\s*(:|$)/.test(e));
    const subject = subjectEntry === undefined
      ? null
      : subjectEntry.includes(':') ? subjectEntry.slice(subjectEntry.indexOf(':') + 1).trim() : 'subject';
    out.push({ line, parsed: true, subject });
  }
  return out;
}

/** The subject expression of every JWT construction, with its file and line. */
function jwtSubjects(): Array<{ file: string; line: number; parsed: boolean; subject: string | null }> {
  return files.flatMap(({ path, text }) => jwtConstructions(text).map((j) => ({ file: path, ...j })));
}

describe('Google token subjects (source pin)', () => {
  it('finds the token builders (the scan is reading the source)', () => {
    const all = jwtSubjects();
    expect(all.length).toBeGreaterThan(20);
    expect(all.some((j) => j.file === 'lib/google-delegation-subject.ts' && j.subject === 'who.subject')).toBe(true);
  });

  it('reads every construction: each one is a single object literal the scan checked', () => {
    // Counted on its own, so a form the parser cannot read fails here instead of being skipped.
    const counted = files.reduce((n, f) => n + (withoutComments(f.text).match(JWT_CONSTRUCTION)?.length ?? 0), 0);
    const all = jwtSubjects();
    expect(all.length).toBe(counted);
    expect(all.filter((j) => !j.parsed).map((j) => `${j.file}:${j.line}`)).toEqual([]);
  });

  it('the scan itself: unreadable forms are reported, nested objects do not hide the subject', () => {
    const forms = (src: string) => jwtConstructions(src).map(({ parsed, subject }) => ({ parsed, subject }));
    expect(forms('const c = new JWT(options);')).toEqual([{ parsed: false, subject: null }]);
    expect(forms("const c = new google.auth.JWT(email, null, key, scopes, userEmail);")).toEqual([{ parsed: false, subject: null }]);
    expect(forms('const c = new JWT({ ...base, scopes });')).toEqual([{ parsed: false, subject: null }]);
    expect(forms('const c = new JWT({ key: f({ a: 1 }), scopes: [x], subject: userEmail });'))
      .toEqual([{ parsed: true, subject: 'userEmail' }]);
    expect(forms('const c = new auth.JWT({\n  email: e,\n  subject,\n});')).toEqual([{ parsed: true, subject: 'subject' }]);
    expect(forms("const c = new JWT({ scopes: ['https://www.googleapis.com/auth/x'], subject: adminEmail });"))
      .toEqual([{ parsed: true, subject: 'adminEmail' }]);
    expect(forms('// a comment about new JWT() is not one\n/* nor new JWT(x) */')).toEqual([]);
  });

  it('outside the helper, a token acts only as the stored admin', () => {
    const offenders = jwtSubjects()
      .filter((j) => j.parsed && j.subject !== null)
      .filter((j) => !STORED_ADMIN_NAMES.has(j.subject!))
      .filter((j) => SUBJECT_ALLOWED[j.file] !== j.subject)
      .map((j) => `${j.file}:${j.line} subject ${j.subject}`);
    expect(offenders).toEqual([]);
  });

  it('no Google assertion is signed by hand outside the proxy', () => {
    const offenders = files
      .filter((f) => /\bjwt\.sign\s*\(/.test(f.text) && !HAND_SIGNED_ALLOWED.has(f.path))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('no address is guessed as admin@<domain>', () => {
    const offenders = files.filter((f) => /`admin@\$\{/.test(f.text)).map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it('the allow-listed files still take the stored admin', () => {
    const text = (p: string) => files.find((f) => f.path === p)!.text;
    expect(text('services/group-scenarios/google-groups.gateway.ts')).toMatch(/const subject = r\.rows\[0\]\.admin_email/);
    expect(text('services/google-scope-grants.service.ts')).toMatch(/this\.probe\(creds, row\.admin_email,/);
    expect(text('lib/google-delegation-subject.ts')).toMatch(/const who = await personSubject\(organizationId, userEmail\);\s*if \(who\.refusal\) throw/);
  });
});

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

/** The subject expression of every `new JWT({ ... })` (or google.auth.JWT), with its file and line. */
function jwtSubjects(): Array<{ file: string; line: number; subject: string | null }> {
  const out: Array<{ file: string; line: number; subject: string | null }> = [];
  for (const { path, text } of files) {
    const re = /new\s+(?:google\.auth\.)?JWT\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const body = m[1].replace(/\/\/[^\n]*/g, '');
      const named = /\bsubject\s*:\s*([^,\n}]+)/.exec(body);
      const shorthand = /(^|[,{\s])subject\s*(,|$)/.test(body);
      out.push({
        file: path,
        line: text.slice(0, m.index).split('\n').length,
        subject: named ? named[1].trim() : shorthand ? 'subject' : null,
      });
    }
  }
  return out;
}

describe('Google token subjects (source pin)', () => {
  it('finds the token builders (the scan is reading the source)', () => {
    const all = jwtSubjects();
    expect(all.length).toBeGreaterThan(20);
    expect(all.some((j) => j.file === 'lib/google-delegation-subject.ts' && j.subject === 'who.subject')).toBe(true);
  });

  it('outside the helper, a token acts only as the stored admin', () => {
    const offenders = jwtSubjects()
      .filter((j) => j.subject !== null)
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

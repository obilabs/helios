/**
 * One way to send email.
 *
 * Every outgoing email goes through services/email-delivery.service.ts, which
 * uses the shared @obilabs/email package and records each attempt. The old
 * per-service sender (services/email.service.ts, nodemailer, the never-written
 * smtp_settings table) was removed. This fails if any of it comes back.
 * Source analysis only: no build, database or network.
 */
import { describe, it, expect } from '@jest/globals';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { dirname, join, relative, sep } from 'path';
import { fileURLToPath } from 'url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Files allowed to import @obilabs/email directly. */
const PACKAGE_IMPORTERS = new Set([
  'services/email-delivery.service.ts', // the send module
  'services/email-queue.service.ts', // the queue; its handlers send through the send module
  'lib/email-envelope-key.ts', // type-only: EnvelopeKeys
  'scripts/rotate-encryption-keys.ts', // re-encrypts the stored envelope
  'services/google-sign-in-settings.service.ts', // same envelope for the Google sign-in client secret
]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      out.push(...sourceFiles(p));
    } else if (name.endsWith('.ts')) {
      out.push(p);
    }
  }
  return out;
}

const files = sourceFiles(SRC).map((p) => ({
  rel: relative(SRC, p).split(sep).join('/'),
  text: readFileSync(p, 'utf8'),
}));

describe('single email sender', () => {
  it('services/email.service.ts is gone', () => {
    expect(existsSync(join(SRC, 'services', 'email.service.ts'))).toBe(false);
  });

  it('no file imports email.service', () => {
    const offenders = files
      .filter((f) => /from\s+['"][^'"]*\/email\.service(\.js)?['"]|import\(\s*['"][^'"]*\/email\.service/.test(f.text))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('no file uses nodemailer directly', () => {
    const offenders = files
      .filter((f) => /from\s+['"]nodemailer['"]|require\(\s*['"]nodemailer['"]\s*\)|import\(\s*['"]nodemailer['"]/.test(f.text))
      .map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('nothing reads the old smtp_settings table', () => {
    const offenders = files.filter((f) => /\bsmtp_settings\b/.test(f.text)).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it('only the send module (and its key helpers) import @obilabs/email', () => {
    const importers = files
      .filter((f) => /from\s+['"]@obilabs\/email['"]/.test(f.text))
      .map((f) => f.rel)
      .sort();
    expect(importers.filter((f) => !PACKAGE_IMPORTERS.has(f))).toEqual([]);
    expect(importers).toContain('services/email-delivery.service.ts');
  });
});

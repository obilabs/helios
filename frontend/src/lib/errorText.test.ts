import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { errorText } from './errorText';

describe('errorText', () => {
  it('keeps a plain string', () => {
    expect(errorText('Email already in use', 'Failed')).toBe('Email already in use');
  });

  it('reads the message of the { code, message } shape', () => {
    expect(errorText({ code: 'NOT_FOUND', message: 'Initial password not found' }, 'Failed')).toBe('Initial password not found');
  });

  it('falls back for nothing, an empty string, or a shape with no message', () => {
    expect(errorText(undefined, 'Failed')).toBe('Failed');
    expect(errorText(null, 'Failed')).toBe('Failed');
    expect(errorText('', 'Failed')).toBe('Failed');
    expect(errorText({ code: 'X' }, 'Failed')).toBe('Failed');
    expect(errorText(true, 'Failed')).toBe('Failed');
  });

  it('always answers with a string', () => {
    for (const v of [undefined, null, '', 'x', 0, 1, true, {}, { message: 5 }, [], new Error('boom')]) {
      expect(typeof errorText(v, 'Failed')).toBe('string');
    }
    expect(errorText(new Error('boom'), 'Failed')).toBe('boom');
  });
});

/**
 * No screen puts `something.error || 'text'` on the page: when the server's
 * error is an object, that expression is the object. Use errorText().
 */
describe('screens read server errors through errorText', () => {
  const SRC = join(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) && name !== 'errorText.ts') files.push(p);
    }
  };
  walk(SRC);

  it('has no `x.error || "text"` left', () => {
    const offenders: string[] = [];
    for (const file of files) {
      readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        if (/[\w$\])]\??\.error \|\| ['"`]/.test(line)) offenders.push(`${relative(SRC, file).split(sep).join('/')}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

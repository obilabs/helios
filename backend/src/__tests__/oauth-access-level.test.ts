import { describe, it, expect } from '@jest/globals';
import {
  classifyScope,
  computeAccessLevel,
  SCOPE_CLASSES,
} from '../lib/oauth-access-level.js';

const SIGN_IN = [
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/userinfo.email',
  'openid',
];

describe('classifyScope', () => {
  it('uses Google’s restricted class for full mail and drive access', () => {
    expect(classifyScope('https://mail.google.com/')).toEqual({ level: 'high', source: 'google-restricted' });
    expect(classifyScope('https://www.googleapis.com/auth/gmail.readonly')?.level).toBe('high');
    expect(classifyScope('https://www.googleapis.com/auth/drive')?.level).toBe('high');
    expect(classifyScope('https://www.googleapis.com/auth/chat.messages')?.level).toBe('high');
  });

  it('uses Google’s sensitive and non-sensitive classes where Google publishes them', () => {
    expect(classifyScope('https://www.googleapis.com/auth/gmail.send')).toEqual({ level: 'medium', source: 'google-sensitive' });
    expect(classifyScope('https://www.googleapis.com/auth/drive.file')).toEqual({ level: 'low', source: 'google-non-sensitive' });
  });

  it('labels Helios defaults as Helios defaults', () => {
    expect(classifyScope('openid')).toEqual({ level: 'low', source: 'helios-default' });
    expect(classifyScope('https://www.googleapis.com/auth/userinfo.email')?.source).toBe('helios-default');
    expect(classifyScope('https://www.googleapis.com/auth/admin.directory.user')).toEqual({ level: 'high', source: 'helios-default' });
    expect(classifyScope('https://www.googleapis.com/auth/calendar.readonly')).toEqual({ level: 'medium', source: 'helios-default' });
    expect(classifyScope('https://www.googleapis.com/auth/contacts')?.level).toBe('medium');
  });

  it('uses Google’s sensitive class for Sheets, Docs and Slides', () => {
    for (const api of ['spreadsheets', 'documents', 'presentations']) {
      expect(classifyScope(`https://www.googleapis.com/auth/${api}`)).toEqual({ level: 'medium', source: 'google-sensitive' });
      expect(classifyScope(`https://www.googleapis.com/auth/${api}.readonly`)?.source).toBe('google-sensitive');
    }
  });

  it('treats a trailing slash as the same permission', () => {
    expect(classifyScope('https://mail.google.com')?.level).toBe('high');
  });

  it('knows older spellings of the same access', () => {
    expect(classifyScope('https://www.google.com/m8/feeds')?.level).toBe('medium');
    expect(classifyScope('https://www.google.com/calendar/feeds')?.level).toBe('medium');
    expect(classifyScope('https://docs.google.com/feeds')?.level).toBe('high');
    expect(classifyScope('https://www.googleapis.com/auth/plus.me')?.level).toBe('low');
  });

  it('family rules stop at a dot, so they cannot catch another API', () => {
    expect(classifyScope('https://www.googleapis.com/auth/calendar.events')?.level).toBe('medium');
    expect(classifyScope('https://www.googleapis.com/auth/calendarfoo')).toBeNull();
    expect(classifyScope('https://www.googleapis.com/auth/contactsync')).toBeNull();
  });

  it('does not let a Helios default override a class Google publishes', () => {
    // drive.file is published by Google as non-sensitive; no prefix rule may lift it.
    expect(classifyScope('https://www.googleapis.com/auth/drive.file')?.source).toBe('google-non-sensitive');
  });

  it('returns null for a permission it does not know', () => {
    expect(classifyScope('https://www.googleapis.com/auth/some.future.api')).toBeNull();
    expect(classifyScope('https://www.google.com/accounts/OAuthLogin')).toBeNull();
  });

  it('ignores surrounding whitespace', () => {
    expect(classifyScope('  openid ')?.level).toBe('low');
  });

  it('every table entry has a known level and source', () => {
    for (const [scope, cls] of Object.entries(SCOPE_CLASSES)) {
      expect(['low', 'medium', 'high']).toContain(cls.level);
      expect(['google-restricted', 'google-sensitive', 'google-non-sensitive', 'helios-default']).toContain(cls.source);
      expect(scope.trim()).toBe(scope);
    }
  });
});

describe('computeAccessLevel', () => {
  it('rates sign-in-only apps low, whatever the app is called', () => {
    // Zoom, Indeed and Mailmeteor held exactly these three on the test tenant
    // and were rated medium, high and high by the old name-based rule.
    expect(computeAccessLevel(SIGN_IN)).toBe('low');
  });

  it('takes the highest permission', () => {
    expect(computeAccessLevel([...SIGN_IN, 'https://www.googleapis.com/auth/calendar'])).toBe('medium');
    expect(computeAccessLevel([...SIGN_IN, 'https://www.googleapis.com/auth/gmail.readonly'])).toBe('high');
  });

  it('marks an app with an unknown permission as not classified, not low', () => {
    expect(computeAccessLevel([...SIGN_IN, 'https://www.googleapis.com/auth/some.future.api'])).toBe('unknown');
    expect(computeAccessLevel(['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/some.future.api'])).toBe('unknown');
  });

  it('still rates an app high when it also holds an unknown permission', () => {
    expect(computeAccessLevel(['https://mail.google.com/', 'https://www.googleapis.com/auth/some.future.api'])).toBe('high');
  });

  it('marks an app with no permissions as not classified', () => {
    expect(computeAccessLevel([])).toBe('unknown');
  });

  it('ignores duplicate and blank entries', () => {
    expect(computeAccessLevel(['openid', 'openid', ''])).toBe('low');
  });
});

import { describe, it, expect } from 'vitest';
import { formatLoginLine, loginEventsFromResponse } from './consoleLogins';

const EVENT = {
  id: 'l-1',
  user_email: 'pat@example.test',
  login_timestamp: '2026-12-05T17:34:00.000Z',
  login_type: 'google_password',
  ip_address: '203.0.113.7',
  is_suspicious: false,
  is_successful: true,
  failure_reason: null,
  country_code: 'CA',
  country_name: 'Canada',
  city: 'Calgary',
  region: 'Alberta',
};

describe('loginEventsFromResponse', () => {
  it('reads the list from the answer GET /login-activity gives', () => {
    const body = { success: true, data: { events: [EVENT], total: 1 } };
    const events = loginEventsFromResponse(body);
    expect(events).toEqual([EVENT]);
    // What the console does with it: count it and walk it.
    expect(events?.length).toBe(1);
    expect([...(events ?? [])]).toHaveLength(1);
  });

  it('reads an empty list as empty, not as missing', () => {
    expect(loginEventsFromResponse({ success: true, data: { events: [], total: 0 } })).toEqual([]);
  });

  it('reads a bare list too', () => {
    expect(loginEventsFromResponse({ success: true, data: [EVENT] })).toEqual([EVENT]);
  });

  it('is null when the answer holds no list', () => {
    expect(loginEventsFromResponse({ success: false, message: 'Failed to fetch login activity' })).toBeNull();
    expect(loginEventsFromResponse({ success: true, data: { total: 0 } })).toBeNull();
    expect(loginEventsFromResponse(null)).toBeNull();
    expect(loginEventsFromResponse(undefined)).toBeNull();
  });
});

describe('formatLoginLine', () => {
  it('prints the time the API sends, the person, the address, the place and the outcome', () => {
    const { text, ok } = formatLoginLine(EVENT);
    expect(ok).toBe(true);
    expect(text).toContain(new Date(EVENT.login_timestamp).toLocaleString());
    expect(text).not.toContain('Invalid Date');
    expect(text).toContain('pat@example.test');
    expect(text).toContain('203.0.113.7');
    expect(text).toContain('Alberta, Canada');
    expect(text.trimEnd().endsWith('OK')).toBe(true);
  });

  it('marks a failed sign-in', () => {
    const { text, ok } = formatLoginLine({ ...EVENT, is_successful: false });
    expect(ok).toBe(false);
    expect(text.endsWith('FAILED')).toBe(true);
  });

  it('says what is missing instead of inventing it', () => {
    const { text } = formatLoginLine({ user_email: null, login_timestamp: null, ip_address: null });
    expect(text).toContain('unknown');
    expect(text).toContain('N/A');
    expect(text).not.toContain('Invalid Date');
  });
});

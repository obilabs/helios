/**
 * "No calendar yet" is read from Google's own refusal, not guessed.
 */
import { describe, it, expect } from '@jest/globals';
import { isNoCalendarError } from '../lib/google-calendar-errors.js';

describe('isNoCalendarError', () => {
  it('reads the reason Google gives', () => {
    expect(isNoCalendarError({ code: 403, message: 'Forbidden', errors: [{ reason: 'notACalendarUser' }] })).toBe(true);
    expect(
      isNoCalendarError({ response: { data: { error: { code: 403, errors: [{ domain: 'calendar', reason: 'notACalendarUser' }] } } } })
    ).toBe(true);
  });

  it('reads the message when the reason is not carried', () => {
    expect(isNoCalendarError(new Error('The user must be signed up for Google Calendar.'))).toBe(true);
    expect(isNoCalendarError({ response: { data: { error: { message: 'The user must be signed up for Google Calendar.' } } } })).toBe(true);
  });

  it('is false for every other refusal', () => {
    expect(isNoCalendarError(new Error('Rate Limit Exceeded'))).toBe(false);
    expect(isNoCalendarError({ code: 403, errors: [{ reason: 'forbidden' }] })).toBe(false);
    expect(isNoCalendarError({ code: 404, message: 'Not Found' })).toBe(false);
    expect(isNoCalendarError(null)).toBe(false);
    expect(isNoCalendarError(undefined)).toBe(false);
  });
});

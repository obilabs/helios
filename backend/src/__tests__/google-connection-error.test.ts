/**
 * Testing a Google Workspace connection with a key file that cannot be read
 * showed OpenSSL's raw text ("error:1E08010C:DECODER routines::unsupported").
 * Known causes get a plain explanation; anything else keeps Google's text.
 */
import { describe, it, expect } from '@jest/globals';
import { googleConnectionErrorMessage, GOOGLE_CONNECTION_FAILED } from '../utils/google-connection-error.js';

const KEY_UNREADABLE = 'The service account key could not be read. Upload the JSON key file Google gave you, unchanged.';

describe('googleConnectionErrorMessage', () => {
  it('explains a private key that cannot be decoded', () => {
    expect(googleConnectionErrorMessage('error:1E08010C:DECODER routines::unsupported')).toBe(KEY_UNREADABLE);
    expect(googleConnectionErrorMessage('error:0909006C:PEM routines:get_name:no start line')).toBe(KEY_UNREADABLE);
    expect(googleConnectionErrorMessage('error:0D0680A8:asn1 encoding routines::wrong tag')).toBe(KEY_UNREADABLE);
  });

  it('keeps the existing explanations for delegation problems', () => {
    expect(googleConnectionErrorMessage('invalid_grant: Not a valid email')).toMatch(/Domain-wide delegation/);
    expect(googleConnectionErrorMessage('unauthorized_client')).toMatch(/not authorized/);
    expect(googleConnectionErrorMessage('Not Authorized to access this resource/api')).toMatch(/super admin/);
  });

  it('keeps an unknown cause visible', () => {
    expect(googleConnectionErrorMessage('getaddrinfo ENOTFOUND oauth2.googleapis.com')).toBe(
      `${GOOGLE_CONNECTION_FAILED}: getaddrinfo ENOTFOUND oauth2.googleapis.com`,
    );
    expect(googleConnectionErrorMessage(undefined)).toBe(GOOGLE_CONNECTION_FAILED);
  });
});

import { describe, it, expect } from 'vitest';
import { setupTokenFromAddress, setupAddressWithFragment } from './setupLink';

const TOKEN = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

describe('setupTokenFromAddress', () => {
  it('reads the token from the fragment of a new link', () => {
    expect(setupTokenFromAddress({ hash: `#token=${TOKEN}`, search: '' })).toEqual({ token: TOKEN, fromQuery: false });
    expect(setupTokenFromAddress({ hash: `token=${TOKEN}`, search: '' })).toEqual({ token: TOKEN, fromQuery: false });
  });

  it('still reads the token from the query of a link sent by an earlier build', () => {
    expect(setupTokenFromAddress({ hash: '', search: `?token=${TOKEN}` })).toEqual({ token: TOKEN, fromQuery: true });
    expect(setupTokenFromAddress({ hash: '', search: `?utm=x&token=${TOKEN}` })).toEqual({ token: TOKEN, fromQuery: true });
  });

  it('prefers the fragment when an address has both', () => {
    expect(setupTokenFromAddress({ hash: `#token=${TOKEN}`, search: `?token=${OTHER}` })).toEqual({ token: TOKEN, fromQuery: false });
  });

  it('finds nothing in an address without a token', () => {
    expect(setupTokenFromAddress({ hash: '', search: '' })).toBeNull();
    expect(setupTokenFromAddress({ hash: '#', search: '?' })).toBeNull();
    expect(setupTokenFromAddress({ hash: '#token=', search: '?token=%20' })).toBeNull();
    expect(setupTokenFromAddress({ hash: '#other=1', search: '?setup=complete' })).toBeNull();
  });
});

describe('setupAddressWithFragment', () => {
  it('moves the token to the fragment and drops the query', () => {
    const address = setupAddressWithFragment('/setup-password', TOKEN);
    expect(address).toBe(`/setup-password#token=${TOKEN}`);
    expect(address).not.toContain('?');
    expect(setupTokenFromAddress({ hash: address.slice(address.indexOf('#')), search: '' })?.token).toBe(TOKEN);
  });
});

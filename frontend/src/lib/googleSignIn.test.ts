import { describe, it, expect } from 'vitest';
import { consoleLinks, signInSourceText, googleRefusalText, googleStartAddress } from './googleSignIn';

describe('consoleLinks', () => {
  it('opens the project of Helios\'s service account when it is known', () => {
    expect(consoleLinks('helios-123')).toEqual({
      overview: 'https://console.cloud.google.com/auth/overview?project=helios-123',
      createClient: 'https://console.cloud.google.com/auth/clients/create?project=helios-123',
    });
    expect(consoleLinks(null).overview).toBe('https://console.cloud.google.com/auth/overview');
  });
});

describe('signInSourceText', () => {
  it('says where the client comes from, and never shows more than the id prefix', () => {
    expect(signInSourceText({ source: 'settings', client_id: '123-abc.apps.googleusercontent.com', updated_at: null }))
      .toBe('On, using the client uploaded here. Client 123-abc.');
    expect(signInSourceText({ source: 'settings', client_id: null, updated_at: '2026-12-01T12:00:00Z' }))
      .toBe(`On, using the client uploaded here on ${new Date('2026-12-01T12:00:00Z').toLocaleDateString()}.`);
    expect(signInSourceText({ source: 'environment', client_id: '9-x.apps.googleusercontent.com', updated_at: null }))
      .toMatch(/server's settings file/);
    expect(signInSourceText({ source: null, client_id: null, updated_at: null })).toBe('Off.');
  });
});

describe('googleRefusalText', () => {
  it('names the real reason, and does not blame the account for an address problem', () => {
    expect(googleRefusalText('account_not_linked')).toMatch(/not linked/);
    expect(googleRefusalText('signup_disabled')).toMatch(/not linked/);
    expect(googleRefusalText('unable_to_create_session')).toMatch(/not active/);
    expect(googleRefusalText('access_denied')).toMatch(/cancelled/);
    expect(googleRefusalText('state_mismatch')).toMatch(/different address/);
    expect(googleRefusalText('state_mismatch')).not.toMatch(/not linked/);
    expect(googleRefusalText(null)).toMatch(/did not finish/);
  });
});

describe('googleStartAddress', () => {
  it('sends people to the registered address only when they are somewhere else', () => {
    expect(googleStartAddress('http://127.0.0.1:8083', 'https://helios.example.com')).toBe('https://helios.example.com');
    expect(googleStartAddress('https://helios.example.com', 'https://helios.example.com/')).toBeNull();
    expect(googleStartAddress('http://127.0.0.1:8083', null)).toBeNull();
    expect(googleStartAddress('http://127.0.0.1:8083', 'not a url')).toBeNull();
  });
});

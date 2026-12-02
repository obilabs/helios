import { describe, it, expect } from 'vitest';
import { consoleLinks, signInSourceText } from './googleSignIn';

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
    expect(signInSourceText({ source: 'settings', clientId: '123-abc.apps.googleusercontent.com', updatedAt: null }))
      .toBe('On, using the client uploaded here. Client 123-abc.');
    expect(signInSourceText({ source: 'environment', clientId: '9-x.apps.googleusercontent.com', updatedAt: null }))
      .toMatch(/server's settings file/);
    expect(signInSourceText({ source: null, clientId: null, updatedAt: null })).toBe('Off.');
  });
});

/**
 * A signed-out or ended session stops working at once: the session cookie
 * carries no cached copy of the session, so every request reads the session
 * row; and removing a session tells open sockets to check again.
 */
import { jest, describe, it, expect } from '@jest/globals';

const query = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));
jest.unstable_mockModule('../config/secrets.js', () => ({
  getAuthSecret: () => 'test-secret-for-session-cache-unit-tests-0123456789',
}));

const { auth } = await import('../lib/auth.js');
const { accessEvents } = await import('../lib/session-gate.js');

describe('session lookups', () => {
  it('keep no copy of the session in the cookie', () => {
    const options = auth.options as any;
    expect(options.session?.cookieCache?.enabled).toBe(false);
  });

  it('removing a session (sign-out) signals open connections to check again', async () => {
    const after = (auth.options as any).databaseHooks?.session?.delete?.after;
    expect(typeof after).toBe('function');
    const seen: string[] = [];
    const listener = (userId: string) => seen.push(userId);
    accessEvents.on('changed', listener);
    try {
      await after({ id: 's1', userId: 'u-out', token: 't', expiresAt: new Date() }, null);
    } finally {
      accessEvents.off('changed', listener);
    }
    expect(seen).toEqual(['u-out']);
  });
});

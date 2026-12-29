/**
 * A failed API key or pairing key authentication logs no part of the presented
 * key, and not its length.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const warn = jest.fn();
const error = jest.fn();
const query = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn, error },
}));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query } }));

const { authenticateApiKey } = await import('../middleware/api-key-auth.js');
const { authenticateMtpPairing } = await import('../middleware/mtp-auth.js');
const { generateApiKey } = await import('../utils/apiKey.js');

const PRESENTED = generateApiKey().key;

function res() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as any;
}

beforeEach(() => {
  warn.mockReset();
  error.mockReset();
  query.mockReset();
});

describe('API key authentication failure log', () => {
  it('does not include any part of the presented key', async () => {
    const { key } = generateApiKey();
    query.mockResolvedValue({ rows: [] });

    await authenticateApiKey({ headers: { 'x-api-key': key } } as any, res(), jest.fn());

    const logged = JSON.stringify(warn.mock.calls);
    expect(warn).toHaveBeenCalled();
    const secretPart = key.split('_').slice(2).join('_');
    expect(logged).not.toContain(secretPart.slice(0, 8));
    expect(logged).not.toContain(key.slice(0, 20));
  });

  it.each<[string, () => Promise<void>, string]>([
    ['an API key', async () => { await authenticateApiKey({ headers: { 'x-api-key': PRESENTED } } as any, res(), jest.fn()); }, 'API key authentication failed: key not found'],
    ['a pairing key', async () => { await authenticateMtpPairing({ headers: { authorization: `Bearer ${PRESENTED}` }, path: '/poll' } as any, res(), jest.fn()); },
      'MTP auth failed: pairing key not found'],
  ])('%s that is not known: its length is not logged', async (_kind, present, message) => {
    query.mockResolvedValue({ rows: [] });
    await present();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(message);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(String(PRESENTED.length));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/length/i);
  });
});

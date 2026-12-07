import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { initiateDataTransfer } = await import('../services/data-transfer.service.js');
const { DATA_TRANSFER_APPLICATION_IDS } = await import('../config/google-application-ids.js');

const user = { email: 'leaver@example.invalid' };
const realFetch = global.fetch;
let fetchMock: jest.Mock<(...args: any[]) => Promise<any>>;

beforeEach(() => {
  fetchMock = jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue({
    ok: true,
    json: async () => ({ id: 'T-1' }),
  });
  global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = realFetch;
});

describe('data transfer application ids', () => {
  it('keeps only the applications a real tenant accepted (no classic Sites or Groups id)', () => {
    expect(DATA_TRANSFER_APPLICATION_IDS).toEqual({ drive: '55656082996', calendar: '435070579839' });
    expect(Object.values(DATA_TRANSFER_APPLICATION_IDS)).not.toContain('529327477839');
  });
});

describe('initiateDataTransfer', () => {
  it('refuses an application it has no id for, and sends nothing to Google', async () => {
    const result = await initiateDataTransfer(
      user,
      { enabled: true, transferTo: 'successor@example.invalid', items: ['drive', 'sites'] },
      'Bearer t',
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Cannot transfer sites/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends Drive and Calendar by their ids', async () => {
    const result = await initiateDataTransfer(
      user,
      { enabled: true, transferTo: 'successor@example.invalid', items: ['drive', 'calendar'] },
      'Bearer t',
    );
    expect(result).toEqual({ success: true, transferId: 'T-1' });
    const body = JSON.parse(String((fetchMock.mock.calls[0][1] as { body: string }).body));
    expect(body.applicationDataTransfers.map((a: { applicationId: string }) => a.applicationId)).toEqual([
      '55656082996',
      '435070579839',
    ]);
  });
});

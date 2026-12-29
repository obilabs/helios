import { jest, describe, it, expect, beforeEach } from '@jest/globals';

jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { initiateDataTransfer } = await import('../services/data-transfer.service.js');
const { asGoogleAccountId } = await import('../lib/vendor-account.js');
const { DATA_TRANSFER_APPLICATION_IDS } = await import('../config/google-application-ids.js');

const between = { from: asGoogleAccountId('113344')!, to: asGoogleAccountId('556677')! };
let google: jest.Mock<(method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>>;

beforeEach(() => {
  google = jest.fn<(method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>>()
    .mockResolvedValue({ status: 200, body: { id: 'T-1' } });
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
      { ...between, items: ['drive', 'sites'] },
      google,
    );
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Cannot transfer sites/);
    expect(google).not.toHaveBeenCalled();
  });

  it('sends Drive and Calendar by their ids', async () => {
    const result = await initiateDataTransfer(
      { ...between, items: ['drive', 'calendar'] },
      google,
    );
    expect(result).toEqual({ success: true, transferId: 'T-1' });
    expect(google.mock.calls[0].slice(0, 2)).toEqual(['POST', 'admin/datatransfer/v1/transfers']);
    const body = google.mock.calls[0][2] as any;
    expect([body.oldOwnerUserId, body.newOwnerUserId]).toEqual(['113344', '556677']);
    expect(body.applicationDataTransfers.map((a: { applicationId: string }) => a.applicationId)).toEqual([
      '55656082996',
      '435070579839',
    ]);
  });
});

/** Who gets a mailbox a migration made, and what its results say of those who do not. */
import { jest, describe, it, expect } from '@jest/globals';

jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: jest.fn() } }));
jest.unstable_mockModule('../utils/logger.js', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const addGmailDelegate = jest.fn(async () => ({ success: true }));
jest.unstable_mockModule('../services/google-workspace.service.js', () => ({ googleWorkspaceService: { addGmailDelegate } }));
jest.unstable_mockModule('../lib/mailbox-account.js', () => ({
  mailDelegate: async (_org: string, named: string) => {
    if (named === 'throws@example.org') throw new Error('stand-in');
    return named === 'unlinked@example.org' ? { ok: false, status: 409, code: 'delegate_not_linked', message: 'Not linked.' } : { ok: true, address: `live-${named}` };
  },
}));
const { MigrationPlanService } = await import('../services/migration/migration-plan.service.js');
const give = (mailbox: object | null, delegates: string[]): Promise<string[]> => (new MigrationPlanService() as any).giveMailbox('org-1', mailbox, delegates);

describe('the delegates of a mailbox a migration made', () => {
  it('each is added at their own address; one that fails does not end the others, and is named with the reason', async () => {
    addGmailDelegate.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false, error: 'Google refused.' } as { success: boolean });
    const box = { id: '1001', primaryEmail: 'shared@example.org' };
    expect(await give(box, ['a@example.org', 'throws@example.org', 'unlinked@example.org', 'b@example.org', 'c@example.org']))
      .toEqual(['throws@example.org: The delegate could not be added.', 'unlinked@example.org: Not linked.', 'b@example.org: Google refused.']);
    expect(addGmailDelegate.mock.calls).toEqual(['a', 'b', 'c'].map((n) => ['org-1', 'shared@example.org', `live-${n}@example.org`]));
  });

  it('Google gave no id for the new account: nobody is added, and each is named', async () => {
    addGmailDelegate.mockClear();
    expect(await give(null, ['a@example.org'])).toEqual(['a@example.org: Google did not give the id of the new account.']);
    expect(addGmailDelegate).not.toHaveBeenCalled();
  });
});

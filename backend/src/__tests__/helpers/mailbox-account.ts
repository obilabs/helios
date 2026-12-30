/**
 * Stand-in for lib/mailbox-account.ts in tests that are about something else:
 * every person's mailbox is at `address`, and a mailbox or delegate named by
 * its address is that address. The real one is tested against a real database
 * (db/mailbox-linked-account.db.test.ts).
 *
 *   jest.unstable_mockModule('../lib/mailbox-account.js', () => mailboxesAt('pat@example.test'));
 */
export const mailboxesAt = (address: string) => {
  const mailbox = async () => ({ ok: true, mailbox: { id: '100001', address } });
  return {
    personMailbox: mailbox,
    linkedMailbox: mailbox,
    namedMailbox: async (_organizationId: string, named: string) => ({ ok: true, mailbox: { id: '100002', address: named } }),
    mailDelegate: async (_organizationId: string, named: string) => ({ ok: true, address: named }),
    linkedMailboxes: async () => ({ ok: true, list: { mailboxes: [address], errors: [] as unknown[] } }),
    refusedOnAccount: async (): Promise<null> => null,
  };
};

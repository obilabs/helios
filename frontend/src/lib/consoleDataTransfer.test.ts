import { describe, it, expect, vi } from 'vitest';
import { startDataTransfer, type RunGoogle } from './consoleDataTransfer';
import { DATA_TRANSFER_APPLICATION_IDS, type GoogleApiRequest } from './googleApiRequests';

const FROM = 'leaver@example.invalid';
const TO = 'successor@example.invalid';
const IDS: Record<string, string> = {
  [encodeURIComponent(FROM)]: '100000000000000000001',
  [encodeURIComponent(TO)]: '100000000000000000002',
};

/** A proxy stand-in: answers users.get from IDS and accepts the transfer. */
function fakeGoogle(overrides: Partial<Record<string, () => unknown>> = {}) {
  return vi.fn<RunGoogle>(async (req: GoogleApiRequest) => {
    const user = /\/admin\/directory\/v1\/users\/([^/?]+)\?/.exec(req.path);
    if (req.method === 'GET' && user) {
      const answer = overrides[user[1]];
      if (answer) return answer();
      return { id: IDS[user[1]], primaryEmail: decodeURIComponent(user[1]) };
    }
    if (req.method === 'POST' && req.path === '/api/google/admin/datatransfer/v1/transfers') {
      return { id: 'T-1', overallTransferStatusCode: 'inProgress' };
    }
    throw new Error(`unexpected request ${req.method} ${req.path}`);
  });
}

describe('startDataTransfer (gw transfer drive / calendar / all)', () => {
  it('sends Google the two account ids, never the addresses the admin typed', async () => {
    const run = fakeGoogle();
    const started = await startDataTransfer(run, {
      fromEmail: FROM,
      toEmail: TO,
      applicationIds: [DATA_TRANSFER_APPLICATION_IDS.drive],
    });

    const insert = run.mock.calls.map((c) => c[0]).find((r) => r.method === 'POST')!;
    expect(insert.body).toEqual({
      oldOwnerUserId: '100000000000000000001',
      newOwnerUserId: '100000000000000000002',
      applicationDataTransfers: [{ applicationId: '55656082996', applicationTransferParams: [] }],
    });
    expect(JSON.stringify(insert.body)).not.toContain('@');
    expect(started).toEqual({
      transfer: { id: 'T-1', overallTransferStatusCode: 'inProgress' },
      oldOwnerUserId: '100000000000000000001',
      newOwnerUserId: '100000000000000000002',
    });
  });

  it('looks both accounts up by address in the Directory before asking for the transfer', async () => {
    const run = fakeGoogle();
    await startDataTransfer(run, { fromEmail: FROM, toEmail: TO, applicationIds: [DATA_TRANSFER_APPLICATION_IDS.calendar] });
    expect(run.mock.calls.map((c) => `${c[0].method} ${c[0].path}`)).toEqual([
      `GET /api/google/admin/directory/v1/users/${encodeURIComponent(FROM)}?fields=id%2CprimaryEmail`,
      `GET /api/google/admin/directory/v1/users/${encodeURIComponent(TO)}?fields=id%2CprimaryEmail`,
      'POST /api/google/admin/datatransfer/v1/transfers',
    ]);
    // Admin context throughout: nothing here acts as either person.
    for (const [req] of run.mock.calls) expect(req.impersonate).toBeUndefined();
  });

  it('starts nothing when an account cannot be found, and names the address', async () => {
    const run = fakeGoogle({
      [encodeURIComponent(TO)]: () => {
        throw new Error('[404] Resource Not Found: userKey');
      },
    });
    await expect(
      startDataTransfer(run, { fromEmail: FROM, toEmail: TO, applicationIds: [DATA_TRANSFER_APPLICATION_IDS.drive] }),
    ).rejects.toThrow(`Could not look up ${TO} in Google Workspace: [404] Resource Not Found: userKey`);
    expect(run.mock.calls.some((c) => c[0].method === 'POST')).toBe(false);
  });

  it('starts nothing when Google answers without an id', async () => {
    const run = fakeGoogle({ [encodeURIComponent(FROM)]: () => ({}) });
    await expect(
      startDataTransfer(run, { fromEmail: FROM, toEmail: TO, applicationIds: [DATA_TRANSFER_APPLICATION_IDS.drive] }),
    ).rejects.toThrow(`Google Workspace returned no account id for ${FROM}`);
    expect(run.mock.calls.some((c) => c[0].method === 'POST')).toBe(false);
  });
});

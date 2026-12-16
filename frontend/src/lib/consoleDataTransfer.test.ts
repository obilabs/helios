import { describe, it, expect, vi } from 'vitest';
import { startDataTransfer, startFullDataTransfer, type RunGoogle } from './consoleDataTransfer';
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
    if (req.method === 'POST' && req.path === '/api/v1/google/admin/datatransfer/v1/transfers') {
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
      `GET /api/v1/google/admin/directory/v1/users/${encodeURIComponent(FROM)}?fields=id%2CprimaryEmail`,
      `GET /api/v1/google/admin/directory/v1/users/${encodeURIComponent(TO)}?fields=id%2CprimaryEmail`,
      'POST /api/v1/google/admin/datatransfer/v1/transfers',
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

describe('startFullDataTransfer (gw transfer all)', () => {
  const APPS_PATH = '/api/v1/google/admin/datatransfer/v1/applications?customerId=my_customer&maxResults=100';

  /** Google's applications.list answer for a tenant: Drive and Calendar, over two pages. */
  function withApplications(pages: Record<string, unknown>) {
    const base = fakeGoogle();
    return vi.fn<RunGoogle>(async (req: GoogleApiRequest) => {
      if (req.method === 'GET' && req.path.startsWith(APPS_PATH)) {
        const token = /pageToken=([^&]+)/.exec(req.path)?.[1] ?? '';
        const page = pages[token];
        if (page instanceof Error) throw page;
        return page;
      }
      return base(req);
    });
  }

  it('sends the applications Google lists, never a hard-coded Sites id', async () => {
    const run = withApplications({
      '': { applications: [{ id: '55656082996', name: 'Drive and Docs' }], nextPageToken: 'P2' },
      P2: { applications: [{ id: 435070579839, name: 'Calendar' }] },
    });
    const started = await startFullDataTransfer(run, { fromEmail: FROM, toEmail: TO });

    const insert = run.mock.calls.map((c) => c[0]).find((r) => r.method === 'POST')!;
    const sent = (insert.body as { applicationDataTransfers: Array<{ applicationId: string }> })
      .applicationDataTransfers.map((a) => a.applicationId);
    expect(sent).toEqual(['55656082996', '435070579839']);
    expect(sent).not.toContain('529327477839');
    expect(started.applications.map((a) => a.name)).toEqual(['Drive and Docs', 'Calendar']);
    expect(run.mock.calls[0][0].path).toBe(APPS_PATH);
  });

  it('starts nothing when Google lists no applications', async () => {
    const run = withApplications({ '': { applications: [] } });
    await expect(startFullDataTransfer(run, { fromEmail: FROM, toEmail: TO })).rejects.toThrow(
      'Google lists no applications that this account can transfer data for',
    );
    expect(run.mock.calls.some((c) => c[0].method === 'POST')).toBe(false);
  });

  it('starts nothing when the list cannot be read, and says why', async () => {
    const run = withApplications({ '': new Error('[403] Not Authorized to access this resource/api') });
    await expect(startFullDataTransfer(run, { fromEmail: FROM, toEmail: TO })).rejects.toThrow(
      'Could not read the list of transferable applications from Google: [403] Not Authorized to access this resource/api',
    );
    expect(run.mock.calls.some((c) => c[0].method === 'POST')).toBe(false);
  });
});

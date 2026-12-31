/**
 * The transfers of files Helios started, read from its own records
 * (lib/started-transfers.ts): what the relay writes about one, and which
 * accounts and which ends a record is about.
 *
 * Against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { relayApp, type RelayPerson } from '../helpers/relay-app.js';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);

const TRANSFERS = 'admin/datatransfer/v1/transfers';

run('The transfers Helios started, from its own records (real database)', () => {
  let relay: Awaited<ReturnType<typeof relayApp>>;
  let lib: typeof import('../../lib/started-transfers.js');
  let made = 0;
  const person = (): Promise<RelayPerson> => relay.person(`leaver-${++made}`);
  const google = (call: string, body?: object) => relay.send(relay.owner, { to: 'google', call, body } as any);
  const start = (from: string) => google(`POST ${TRANSFERS}`, { oldOwnerUserId: from, newOwnerUserId: relay.admin.google, applicationDataTransfers: [{ applicationId: '55656082996' }] });
  const answers = (when: RegExp, answer: { status: number; data: unknown } | 'no answer') => { relay.vendors.instead.length = 0; relay.vendors.instead.push({ when, answer }); };
  const taken = (id: string) => answers(/^POST .*\/transfers$/, { status: 200, data: { id, overallTransferStatusCode: 'inProgress' } });
  const open = async (p: RelayPerson, addresses: string[] = []) =>
    (await lib.transfersNotOver(relay.org, p.google as any, addresses)).map((t) => t.id);
  /** A step of an offboarding, as the lifecycle log has it. */
  const step = (of: { user_id?: string; user_email?: string }, details: object, status = 'success') => relay.db.query(
    `INSERT INTO user_lifecycle_logs (organization_id, user_id, user_email, action_type, action_step, status, details)
     VALUES ($1, $2, $3, 'offboard', 'transfer_drive_files', $4, $5)`, [relay.org, of.user_id ?? null, of.user_email ?? null, status, JSON.stringify(details)]);
  const RUNNING = (id: string) => ({ transferred: true, transfer_id: id, transfer_confirmed: false });

  beforeAll(async () => {
    relay = await relayApp();
    lib = await import('../../lib/started-transfers.js');
  });
  beforeEach(() => relay.vendors.clear());
  afterAll(async () => { await relay.db.close(); });

  it('one started through the relay is on record with its number, by the id of the account, until it is read as over', async () => {
    const [leaver, other] = [await person(), await person()];
    taken('t-1');
    const { audit } = await start(leaver.google);
    expect(audit.at(-1)).toMatchObject({ action: 'google_api.post', outcome: 'success', transfer: { id: 't-1' } });
    expect([await open(leaver), await open(other)]).toEqual([['t-1'], []]);
    expect(await lib.transfersNotOver(randomUUID(), leaver.google as any, [leaver.email])).toEqual([]);

    const part = (applicationTransferStatus: string) => ({ id: 't-1', overallTransferStatusCode: 'completed', applicationDataTransfers: [{ applicationId: '55656082996', applicationTransferStatus }] });
    answers(/^GET .*\/transfers\/t-1$/, { status: 200, data: part('inProgress') });
    expect((await google(`GET ${TRANSFERS}/t-1`)).audit.at(-1)).toMatchObject({ transfer: { id: 't-1', over: false } });
    expect(await open(leaver)).toEqual(['t-1']);
    answers(/^GET .*\/transfers\/t-1$/, { status: 200, data: part('completed') });
    await google(`GET ${TRANSFERS}/t-1`);
    expect(await open(leaver)).toEqual([]);
  });

  it('one started by an address of the account counts, also when that address is no longer its own', async () => {
    const leaver = await person();
    const account = relay.vendors.google.find((u) => u.id === leaver.google)!;
    account.aliases.push(`old-${made}@${relay.domain}`);
    taken('t-2');
    await start(`old-${made}@${relay.domain}`);
    account.aliases = [];
    expect(await open(leaver)).toEqual(['t-2']);
  });

  it.each<[string, { status: number; data: unknown } | 'no answer', number]>([
    ['Google refuses it: not started', { status: 403, data: { error: { code: 403 } } }, 0],
    ['Google fails: it may have started', { status: 503, data: {} }, 1],
    ['Google does not answer: it may have started', 'no answer', 1],
    ['the answer has no number: it was started', { status: 200, data: {} }, 1],
  ])('through the relay, %s', async (_what, answer, count) => {
    const leaver = await person();
    answers(/^POST .*\/transfers$/, answer);
    await start(leaver.google);
    expect(await open(leaver)).toEqual(Array(count).fill(null));
  });

  it('a call whose result was not written down may have started one', async () => {
    const leaver = await person();
    const { securityAudit } = await import('../../services/security-audit.service.js');
    await securityAudit.logRequired({
      organizationId: relay.org, action: 'google_api.post.requested', actionCategory: 'admin', actorType: 'account', actorId: relay.owner.id,
      targetType: 'google_api', targetId: TRANSFERS, outcome: 'success', requestId: randomUUID(), changesAfter: { method: 'POST', body: { oldOwnerUserId: leaver.google } },
    });
    expect(await open(leaver)).toEqual([null]);
  });

  it('one an offboarding asked for counts by the person, by an address the account has or had, and by its id', async () => {
    const { securityAudit } = await import('../../services/security-audit.service.js');
    const former = `former-${made}@${relay.domain}`;
    const alias = `alias-${made}@${relay.domain}`;
    const leaver = await person();
    await relay.db.query(`UPDATE gw_synced_users SET raw_data = $2 WHERE google_id = $1`, [leaver.google, JSON.stringify({ aliases: [alias] })]);
    await securityAudit.logRequired({
      organizationId: relay.org, action: 'person.email.update.requested', actionCategory: 'admin', actorType: 'account', actorId: relay.owner.id,
      targetType: 'person', targetId: leaver.id, outcome: 'success', requestId: randomUUID(), changesBefore: { email: former, accounts: [] },
    });
    await step({ user_id: leaver.id }, RUNNING('by-person'));
    await step({ user_email: former.toUpperCase() }, RUNNING('by-former'));
    await step({ user_email: alias }, RUNNING('by-alias'));
    await step({ user_email: `now-${made}@${relay.domain}` }, RUNNING('by-current'));
    await step({ user_email: 'nobody@elsewhere.example' }, { ...RUNNING('by-id'), google_account_id: leaver.google });
    await step({ user_id: leaver.id }, { ...RUNNING('another-account'), google_account_id: relay.admin.google });
    expect((await open(leaver, [`now-${made}@${relay.domain}`])).sort()).toEqual(['by-alias', 'by-current', 'by-former', 'by-id', 'by-person']);
  });

  it('one an offboarding saw completed is over, and a step that started none is none', async () => {
    const leaver = await person();
    await step({ user_id: leaver.id }, RUNNING('t-3'), 'failed');
    expect(await open(leaver)).toEqual(['t-3']);
    await step({ user_id: leaver.id }, { ...RUNNING('t-3'), transfer_confirmed: true });
    await step({ user_id: leaver.id }, {}, 'failed');
    expect(await open(leaver)).toEqual([]);
  });

  it('one MTP asked for counts by the address of its request', async () => {
    const leaver = await person();
    const { securityAudit } = await import('../../services/security-audit.service.js');
    await securityAudit.logRequired({
      organizationId: relay.org, action: 'account.suspend', actionCategory: 'admin', actorType: 'account', actorId: relay.owner.id,
      targetType: 'workspace_user', targetIdentifier: leaver.email, outcome: 'success', changesAfter: { transfer: RUNNING('t-4') },
    });
    expect(await open(leaver)).toEqual(['t-4']);
  });
});

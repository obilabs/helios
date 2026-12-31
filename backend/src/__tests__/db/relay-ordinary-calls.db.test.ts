/**
 * What the relays do with the calls administrators make every day
 * (helpers/relay-ordinary-calls.ts): the answer, the request that reaches
 * Google or Microsoft, and the audit rows, against fixtures/relay-ordinary-calls.json.
 * A change to a relay that alters any of them shows as a change of that file:
 *
 *   HELIOS_DB_TESTS=1 RELAY_CALLS_UPDATE=1 npx jest relay-ordinary-calls
 *
 * Against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ORDINARY_CALLS } from '../helpers/relay-ordinary-calls.js';
import { relayApp } from '../helpers/relay-app.js';
import { withRealIds } from '../helpers/relay-ids.js';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(120_000);
const FIXTURE = new URL('../fixtures/relay-ordinary-calls.json', import.meta.url);

run('Ordinary calls through the relays (real database)', () => {
  let relay: Awaited<ReturnType<typeof relayApp>>;
  let results: Array<Record<string, unknown>>;
  let synced: unknown;

  beforeAll(async () => {
    relay = await relayApp();
    const { domain, member, vendors } = relay;
    const leaver = await relay.person('leaver');
    const unsynced = relay.atVendors('unsynced');
    const unsyncedLeaver = relay.atVendors('unsynced-leaver');
    vendors.mobile.set('member-phone', [member.email]);
    vendors.files.set('drives/member-onedrive', { id: 'member-onedrive', driveType: 'business', owner: { user: { id: member.microsoft } } });
    const group = randomUUID();
    const role = randomUUID();
    const device = randomUUID();
    const gone = randomUUID();
    vendors.files.set('admin/directory/v1/customer/my_customer/devices/chromeos/desk-book', { deviceId: 'desk-book', annotatedUser: member.email })
      .set(`devices/${device}/registeredOwners`, { value: [{ id: member.microsoft }] })
      .set(`devices(deviceId='${device}')/registeredOwners`, { value: [{ id: member.microsoft }] })
      .set('informationProtection/bitlocker/recoveryKeys/desk-key', { id: 'desk-key', deviceId: device })
      .set('drive/v3/files/member-file', { id: 'member-file', owners: [{ emailAddress: member.email }] })
      .set('drive/v3/files/connected-file', { id: 'connected-file', owners: [{ emailAddress: relay.connected.email }] })
      .set('drive/v3/files/projects-file', { id: 'projects-file', driveId: 'projects-drive' })
      .set('drive/v3/drives/projects-drive', { id: 'projects-drive' })
      .set('chats/sales-chat/members', { value: [{ userId: member.microsoft }] })
      .set('sites/corp.example:/sites/sales', { id: 'team-site', webUrl: 'https://corp.example/sites/sales' })
      .set('sites/team-site/lists/list-1', { id: 'list-1' });
    vendors.deleted.push({
      id: gone, userPrincipalName: `${gone.replace(/-/g, '')}former@${domain}`, mail: null, displayName: 'former', proxyAddresses: [], accountEnabled: false,
    });
    const values: Record<string, string> = {
      domain, member: member.email, Member: member.email.replace('member', 'Member'), 'member%': encodeURIComponent(member.email), 'member.id': member.google,
      unsynced: unsynced.email, 'unsynced%': encodeURIComponent(unsynced.email), 'unsynced.id': unsynced.google,
      missing: `nobody@${domain}`, 'deleted.id': '199999999999999999999', leaver: leaver.email, 'unsyncedLeaver%': encodeURIComponent(unsyncedLeaver.email),
      phone: 'member-phone', 'chat%': encodeURIComponent(withRealIds('sales-chat')),
      'ms.member': member.upn, 'ms.member.id': member.microsoft, 'ms.unsynced': unsynced.upn, 'ms.unsynced.id': unsynced.microsoft,
      'ms.missing': `nobody@${domain}`, 'ms.leaver': leaver.upn, 'ms.unsyncedLeaver': unsyncedLeaver.upn,
      'ms.group': group, 'ms.role': role, 'ms.device': device, 'ms.deleted.id': gone,
    };
    const filled = <T>(value: T): T => JSON.parse(JSON.stringify(value).replace(/\{([A-Za-z.%]+)\}/g, (all, name) => values[name] ?? all));
    /** The same for every run: this run's names and ids are put back as words. */
    const plain = <T>(value: T): T => {
      let text = JSON.stringify(value);
      for (const [id, word] of [[relay.tag, 'TAG'], [group, 'GROUP'], [role, 'ROLE'], [device, 'DEVICE'], [gone, 'DELETED']] as const) text = text.split(id).join(word);
      return JSON.parse(text);
    };
    results = [];
    for (const call of ORDINARY_CALLS) {
      const { to, call: line, as } = call;
      results.push(plain({ call: `${to} ${line}`, ...(as ? { as } : {}), ...await relay.send(relay.admin, filled(call)) }));
    }
    const rows = async (sql: string) => (await relay.db.query(sql, [relay.org])).rows;
    synced = plain({
      ms_synced_users: await rows(`SELECT ms_id, upn, email, display_name, department, is_account_enabled FROM ms_synced_users WHERE organization_id = $1 ORDER BY ms_id`),
      gw_synced_users: await rows(`SELECT google_id, email FROM gw_synced_users WHERE organization_id = $1 ORDER BY google_id`),
      platform_accounts: await rows(`SELECT source, external_id, email, platform_state, person_id IS NOT NULL AS is_linked FROM platform_accounts WHERE organization_id = $1 ORDER BY source, external_id`),
      groups: await rows(`SELECT name, external_source FROM groups WHERE organization_id = $1 AND external_source IS NOT NULL ORDER BY name, external_source`),
      ms_synced_groups: await rows(`SELECT display_name FROM ms_synced_groups WHERE organization_id = $1 ORDER BY display_name`),
    });
    if (process.env['RELAY_CALLS_UPDATE'] === '1') writeFileSync(FIXTURE, `${JSON.stringify({ calls: results, synced }, null, 1)}\n`);
  });
  afterAll(async () => { await relay.db.close(); });

  const recorded = () => JSON.parse(readFileSync(FIXTURE, 'utf8'));

  it('every call is on record', () => {
    expect(results.map((r) => r['call'])).toEqual(recorded().calls.map((r: any) => r.call));
  });
  it.each(ORDINARY_CALLS.map((c, i) => [`${c.to} ${c.call}`, i] as const))('%s', (_call, i) => {
    expect(results[i]).toEqual(recorded().calls[i]);
  });
  it('what Helios keeps afterwards', () => {
    expect(synced).toEqual(recorded().synced);
  });
});

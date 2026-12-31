/**
 * How the relays read an address (middleware/relay-reading.ts): one reading,
 * which is what is sent. Whom each family names is in relay-families.test.ts.
 */
import { describe, it, expect } from '@jest/globals';
import { readRelayed, withIds, type RelayedCall, type RelayReading } from '../middleware/relay-reading.js';

type Extra = Partial<Omit<RelayedCall, 'provider' | 'method' | 'path'>>;
const google = (method: string, path: string, extra: Extra = {}) => readRelayed({ provider: 'google', method, path, ...extra });
const graph = (method: string, path: string, extra: Extra = {}) => readRelayed({ provider: 'microsoft', method, path, ...extra });
const read = (r: ReturnType<typeof readRelayed>): RelayReading => { if (r.ok === false) throw new Error(r.message); return r; };
const keys = (r: ReturnType<typeof readRelayed>) => read(r).accounts.map((a) => a.key);

const USER = 'admin/directory/v1/users';
const GUID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const REF = (value: unknown) => ({ body: { '@odata.id': value } });

describe('an address without one plain reading is not passed on', () => {
  it.each([
    ['a backslash', 'users\\ana@corp.test'],
    ['an encoded backslash', 'users/x%5C..%5Cana@corp.test'],
    ['an encoded slash', 'users/x%2Fana@corp.test'],
    ['a dot segment', 'groups/../users/ana@corp.test'],
    ['an encoded dot segment', 'groups/%2e%2E/users/ana@corp.test'],
    ['a doubled slash', 'users//ana@corp.test'],
    ['a leading slash', '/users/ana@corp.test'],
    ['two slashes at the end', 'users/ana@corp.test//'],
    ['a control character', 'users/ana@corp.test%00'],
    ['a tab', 'users/ana@corp.test%09'],
    ['a line break as typed', 'users/ana@corp.test\n'],
    ['a space as typed', 'users/ana @corp.test'],
    ['an invalid escape', 'users/ana%4@corp.test'],
    ['an invalid UTF-8 escape', 'users/ana%ff@corp.test'],
    ['a letter of a fixed word encoded', '%75sers/ana@corp.test'],
  ])('%s', (_what, rest) => {
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      expect([method, google(method, `admin/directory/v1/${rest}`).ok]).toEqual([method, false]);
      expect([method, graph(method, `v1.0/${rest}`).ok]).toEqual([method, false]);
    }
  });

  it('what is read as an ordinary address is what the address library sends', () => {
    for (const path of [`${USER}/ana%40corp.test`, `${USER}/ana+x@corp.test`, `${USER}/o'neil@corp.test`, `${USER}/ana@corp.test/`, `${USER}/zo%C3%AB@corp.test`]) {
      const r = read(google('PATCH', path, { body: {} }));
      expect(r.path).toBe(path);
      expect(new URL(`https://vendor.example/${r.path}`).pathname).toBe(`/${path}`);
    }
  });

  it('an address the library would write another way is not passed on, for a read of anything too', () => {
    for (const path of ['v1.0/things/"x"', 'v1.0/things/<x>', 'v1.0/things/zo\u00eb']) expect([path, graph('GET', path).ok]).toEqual([path, false]);
  });

  it('nor is a notification whose resource has dot segments', () => {
    for (const resource of ['groups/../users/ana@corp.test/messages', 'users/ana@corp.test/%2e%2e/ben@corp.test/messages']) {
      expect(read(graph('POST', 'v1.0/subscriptions', { body: { resource } })).refused).not.toBeNull();
    }
  });
});

describe('letter case', () => {
  it('Google: a fixed word in another spelling is not passed on; the account keeps its own', () => {
    expect(google('PATCH', 'admin/directory/v1/Users/ana@corp.test').ok).toBe(false);
    expect(google('GET', 'Admin/directory/v1/users').ok).toBe(false);
    expect(keys(google('PATCH', `${USER}/Ana@Corp.test`))).toEqual(['Ana@Corp.test']);
  });

  it('Microsoft: fixed words are read and sent as Microsoft writes them', () => {
    const r = read(graph('PATCH', 'V1.0/USERS/Ana@corp.test/MANAGER/%24REF', { body: {} }));
    expect(r.path).toBe('v1.0/users/Ana@corp.test/manager/$ref');
    expect(r.accounts.map((a) => a.key)).toEqual(['Ana@corp.test']);
    expect(read(graph('POST', `v1.0/users/${GUID}/Microsoft.Graph.AssignLicense`, { body: {} })).path)
      .toBe(`v1.0/users/${GUID}/microsoft.graph.assignLicense`);
  });

  it('Microsoft: an id in braces or without hyphens is read and sent as Microsoft writes it', () => {
    for (const typed of [`%7B${GUID}%7D`, GUID.replace(/-/g, '')]) {
      const r = read(graph('PATCH', `v1.0/users/${typed}`, { body: {} }));
      expect([r.path, r.accounts[0]!.key]).toEqual([`v1.0/users/${GUID}`, GUID]);
    }
  });
});

describe('one account, one way to name it', () => {
  it.each([
    ["users('ana@corp.test')", 'parentheses'], ["users(userPrincipalName='ana@corp.test')", 'parentheses'], ["Users(id='x')/assignLicense", 'parentheses'], ["groups('g1')", 'parentheses'],
    ['users/ana@corp.test/microsoft.graph.user', 'cannot tell'], ['directoryObjects/a1/microsoft.graph.user', 'cannot tell'],
    ['users/microsoft.graph.user/ana@corp.test', 'cannot tell'], ['users/$count', 'id or its address'],
    ['users/ana%2540corp.test', 'id or its address'], ['users/ana@corp.test%20', 'id or its address'], ['users/ana%3Fx', 'id or its address'],
    ['groups/g1/members/a1/manager/$ref', 'cannot tell'], ['users/a1/messages/m1/lastModifiedByUser', 'cannot tell'],
  ])('Microsoft: a change to %s is not passed on', (path, why) => {
    expect(read(graph('PATCH', `v1.0/${path}`, { body: {} })).refused).toContain(why);
  });
  it('an app, device or role can be named by another of its keys', () => {
    const r = read(graph('DELETE', "v1.0/Applications(appId='x1')/owners/a1/$ref"));
    expect([r.path, r.refused, r.accounts]).toEqual(["v1.0/applications(appId='x1')/owners/a1/$ref", null, [{ key: 'a1', kind: 'member', segment: 3 }]]);
    expect(withIds(r, undefined, new Map([[r.accounts[0]!, GUID]])).path).toBe(`v1.0/applications(appId='x1')/owners/${GUID}/$ref`);
  });
  it('reads by key in parentheses go on as typed', () => {
    const r = read(graph('GET', "v1.0/users('ana@corp.test')"));
    expect([r.path, r.refused]).toEqual(["v1.0/users('ana@corp.test')", null]);
  });

  it.each([
    'https://graph.microsoft.com/v1.0/directoryObjects/', 'https://graph.microsoft.com/v1.0/users/a1/manager', 'https://graph.microsoft.com/v1.0/users/a1?x=1',
    'https://graph.microsoft.com/v1.0/users/../users/a1', 'http://graph.microsoft.com/v1.0/users/a1', 'https://else.example/v1.0/users/a1', 'users/a1', 7, ['x'], { id: 'a1' }, null, '',
  ])('a member reference that is not one plain address is not passed on: %j', (value) => {
    expect(read(graph('POST', 'v1.0/groups/g1/members/$ref', REF(value))).refused).toBeTruthy();
  });
  it('a member reference is read whatever its collection and letter case', () => {
    expect(keys(graph('POST', 'v1.0/groups/g1/members/$ref', { body: { '@ODATA.ID': 'https://graph.microsoft.com/beta/groups/a1' } }))).toEqual(['a1']);
    expect(keys(graph('POST', 'v1.0/groups/g1/members/$ref', { body: { '@id': 'https://graph.microsoft.com/v1.0/$metadata#users/a1' } }))).toEqual(['a1']);
  });
  it('every value of a field given twice is read', () => {
    expect(keys(google('POST', 'admin/datatransfer/v1/transfers', { body: { oldOwnerUserId: '101', old_owner_user_id: '102' } }))).toEqual(['101', '102']);
  });
  it('a list of people in a body goes one by one', () => {
    for (const body of [{ 'members@odata.bind': ['x'] }, { 'Owners@odata.bind': ['x'] }, { 'members@delta': [] }, { members: [] }] as Array<Record<string, unknown[]>>) {
      expect(read(graph('PATCH', 'v1.0/groups/g1', { body })).refused).toContain('is not passed on');
    }
    expect(read(graph('POST', 'v1.0/chats', { body: { members: [{ 'user@odata.bind': `https://graph.microsoft.com/v1.0/users/${GUID}` }], 'members@odata.bind': ['x'] } })).refused).toContain('is not passed on');
    expect(read(graph('POST', 'v1.0/chats', { body: { members: [{ 'user@odata.bind': `https://graph.microsoft.com/v1.0/users/${GUID}` }, { userId: 'a1' }] } })).refused).toContain('user@odata.bind');
  });
  it('a field that has to name an account has to be there, as text', () => {
    expect(read(google('POST', 'admin/datatransfer/v1/transfers', { body: {} })).refused).toContain('oldOwnerUserId');
    expect(read(google('POST', 'apps/licensing/v1/product/p/sku/s/user', { body: { userId: { a: 1 } } })).refused).toContain('userId');
    expect(keys(google('POST', 'admin/directory/v1/customer/c/roleassignments', { body: { assignedTo: 102 } }))).toEqual(['102']);
  });
  it('a body that is a list is not passed on', () => {
    expect(read(google('PATCH', `${USER}/ana@corp.test`, { body: [{ suspended: true }] })).refused).toContain('one object');
    expect(read(graph('POST', 'v1.0/users', { body: [] })).refused).toContain('one object');
  });
  it('the account is not named again in the query', () => {
    for (const name of ['userKey', 'UserKey', 'user_key', 'userKey[]', 'userId']) {
      expect(read(google('PATCH', `${USER}/ana@corp.test`, { query: { [name]: 'bo@corp.test' } })).refused).toContain('query');
    }
    expect(read(google('GET', USER, { query: { userKey: 'bo@corp.test' } })).refused).toBeNull();
    for (const name of ['$id', 'id', '@odata.id', '@id']) {
      expect(read(graph('DELETE', 'v1.0/groups/g1/members/$ref', { query: { [name]: 'x' } })).refused).toContain('groups/{id}/members/{memberId}/$ref');
    }
  });
  it('where an event moves to is named too', () => {
    expect(keys(google('POST', 'calendar/v3/calendars/ana@corp.test/events/e1/move', { query: { destination: 'bo@corp.test' } }))).toEqual(['ana@corp.test', 'bo@corp.test']);
    expect(keys(google('POST', 'calendar/v3/calendars/ana@corp.test/events/e1/move', { query: { destination: 'primary' } }))).toEqual(['ana@corp.test', null]);
  });
});

describe('the method is the method of the call', () => {
  it.each(['X-HTTP-Method-Override', 'x-http-method', 'X-Method-Override'])('%s is not passed on', (name) => {
    expect(read(google('POST', USER, { headers: { [name]: 'DELETE' } })).refused).toContain('header');
    expect(read(graph('GET', 'v1.0/users', { headers: { [name]: 'DELETE' } })).refused).toContain('header');
  });
  it('nor is one in the query', () => {
    expect(read(google('GET', `${USER}/ana@corp.test`, { query: { '$httpMethod': 'DELETE' } })).refused).toContain('query');
    expect(read(google('POST', `${USER}/ana@corp.test`, { query: { 'x-http-method-override': 'DELETE' } })).refused).toContain('query');
  });
  it('only the documented methods change anything', () => {
    expect(read(graph('MERGE', 'v1.0/users/ana@corp.test')).refused).toContain('MERGE');
  });
});

describe('what counts as an action', () => {
  it('a change, and a read of codes, passwords or grants', () => {
    expect(read(google('GET', `${USER}/ana@corp.test`)).acts).toBe(false);
    expect(read(google('GET', `${USER}/ana@corp.test/tokens`)).acts).toBe(true);
    expect(read(graph('GET', 'v1.0/users/ana@corp.test/Authentication/methods')).acts).toBe(true);
    expect(read(graph('GET', 'v1.0/users/ana@corp.test', { query: { $expand: 'authentication' } }))).toMatchObject({ acts: true, accounts: [{ key: 'ana@corp.test' }] });
  });
  it.each([
    'messages', 'messages/m1/attachments', 'messages/delta', 'mailFolders', 'mailFolders/inbox/messageRules', 'mailboxSettings', 'events', 'calendars', 'calendarView', 'calendarView/delta',
    'contacts', 'onlineMeetings', 'chats', 'chats/getAllMessages', 'drive', 'drive/root:/Members/x.txt', 'drives', 'onenote/pages', 'todo/lists', 'insights/used',
  ])('Microsoft: a read of someone\'s %s, however it is written', (theirs) => {
    for (const person of ['users/ana@corp.test', "users('ana@corp.test')", "users(userPrincipalName='ana@corp.test')", 'directoryObjects/ana@corp.test/microsoft.graph.user', 'Users/ana@corp.test/microsoft.graph.user', "directoryObjects('ana@corp.test')"]) {
      expect(read(graph('GET', `v1.0/${person}/${theirs}`))).toMatchObject({ acts: true, refused: null, accounts: [{ key: 'ana@corp.test' }] });
    }
    for (const path of ['users/a1/manager', 'groups/g1/members/a1', 'users/b2/directReports/a1/microsoft.graph.user', 'devices/d1/registeredOwners/a1', 'groups/g1/owners/a1',
      'education/users/a1/user', 'groups/g1/members/a1:', 'users/b2/drive/root:/a:/b:/createdByUser/a1', 'deviceManagement/managedDevices/d1/users/a1', 'roleManagement/directory/roleAssignments/r1/principal/microsoft.graph.user']) {
      expect(read(graph('GET', `beta/${path}/${theirs}`)).refused).toContain('plain path');
    }
  });
  it('Microsoft: and one through $expand or $select, of one person', () => {
    for (const query of [{ $expand: 'messages' }, { $expand: 'drive($select=id)' }, { expand: 'photo,calendar' }, { $select: 'id,mailboxSettings' }, { $EXPAND: ['photo', 'events'] }]) {
      expect(read(graph('GET', 'v1.0/users/ana@corp.test', { query }))).toMatchObject({ acts: true, refused: null, accounts: [{ key: 'ana@corp.test' }] });
      expect(read(graph('GET', 'v1.0/users', { query })).refused).toContain('plain path');
      expect(read(graph('GET', 'v1.0/groups/g1/members', { query })).refused).toContain('plain path');
    }
    expect(read(graph('GET', 'v1.0/users/a1', { query: { $expand: 'manager($expand=drive)' } })).refused).toContain('plain path');
    expect(read(graph('GET', 'v1.0/groups/g1', { query: { $expand: 'members($expand=drive)' } })).refused).toContain('plain path');
  });
  it('Microsoft: other reads of a person, and those of a group or a team, are not', () => {
    for (const path of ['users', 'users/delta', 'users/a1', 'users/a1/memberOf', 'users/a1/transitiveMemberOf', 'users/a1/licenseDetails', 'users/a1/manager', 'users/a1/directReports', 'users/a1/photo/$value',
      'users/a1/ownedDevices', 'users/a1/managedDevices', 'groups/g1/members', 'groups/g1/events', 'groups/g1/calendarView', 'groups/g1/threads', 'groups/g1/drive/root/children', 'groups/g1/drive/root:/Members/Events/x.txt', 'groups/g1/drive/root:/RecoveryKeys/x.txt', 'groups/g1/drive/items/i1:/Members/Events:/versions', 'print/shares/s1/allowedGroups', 'teamwork', 'teamwork/devices/d1',
      'teams/t1/channels/c1/messages', 'teams/t1/primaryChannel/messages', 'teams/t1/channels/getAllMessages', 'sites', 'sites/delta', 'sites/getAllSites', 'directoryObjects/a1', 'auditLogs/signIns',
      'deviceManagement/managedDevices/d1', 'deviceManagement/managedDevices/d1/deviceCompliancePolicyStates', 'directory/deviceLocalCredentials', 'informationProtection/bitlocker/recoveryKeys']) {
      expect([path, read(graph('GET', `v1.0/${path}`))]).toEqual([path, expect.objectContaining({ acts: false, refused: null, ownersOnly: null })]);
    }
    expect(read(graph('GET', 'v1.0/users/a1', { query: { $select: 'id,displayName,signInActivity', $expand: 'manager($select=id)' } })).acts).toBe(false);
  });
  it.each<[string, string]>([
    ['drives/b!1', 'drives/b!1'], ['drives/b!1/root:/Sites/x/drives/y.txt:/content', 'drives/b!1'], ["drives('b!1')/items/i1", 'drives/b!1'], ['groups/g1/drives/b!1/root/children', 'drives/b!1'],
    ['sites/h,1,2/lists/l1/items', 'sites/h,1,2'], ['sites/h,1,2/lists/Drives/items', 'sites/h,1,2'], ['sites/h,1,2/drives/b!1/root', 'sites/h,1,2 drives/b!1'], ['sites/h,1,2/sites/h,1,3/lists', 'sites/h,1,2 sites/h,1,3'], ['groups/g1/planner/plans/p1/tasks/t1', 'planner/plans/p1 planner/tasks/t1'], ['drives/microsoft.graph.drive/b!1/root', 'drives/b!1'], ['drives/b!1/graph.drive/root', 'drives/b!1'],
    ['sites/corp-my.example:/personal/ana:/drive/root', 'sites/corp-my.example:/personal/ana'], ['sites/corp-my.example:/personal/ana', 'sites/corp-my.example:/personal/ana'],
    ["sites/root/getByPath(path='personal')/drive", "sites/root/getByPath(path='personal')"], ['shares/u!1/driveItem/content', 'shares/u!1'],
    ...['', '/messages', '/members', '/lastMessagePreview/body', '/microsoft.graph.chat/messages', '/messages/1615971548136/replies'].map((rest): [string, string] => [`chats/19:0a1b@thread.v2${rest}`, 'chats/19:0a1b@thread.v2']),
    ["chats('19:0a1b@thread.v2')/messages", 'chats/19%3A0a1b%40thread.v2'], ['chats/19%3A0a1b%40thread.v2/messages', 'chats/19%3A0a1b%40thread.v2'], ['planner/tasks/t1/details', 'planner/tasks/t1'], ['planner/plans/p1/tasks', 'planner/plans/p1'], ['planner/buckets/b1/tasks', 'planner/buckets/b1'], ['deviceManagement/comanagedDevices/d1/getFileVaultKey', 'deviceManagement/comanagedDevices/d1'], ['users/a1/followedSites/h,1,2/drive', 'sites/h,1,2'], ['users/a1/followedSites/h.example:/personal/x:/drive', 'users/a1/followedSites/h.example:/personal/x'], ['sites/bulk.sharepoint.example,1,2/lists', 'sites/bulk.sharepoint.example,1,2'], ['sites/getall.sharepoint.example,1,2/lists', 'sites/getall.sharepoint.example,1,2'],
    ["drives/b!1/root/getByPath(path='x')", "drives/b!1 drives/b!1/root/getByPath(path='x')"],
    ...['', '/credentials', '/microsoft.graph.deviceLocalCredentialInfo'].map((rest): [string, string] => [`directory/deviceLocalCredentials/d1${rest}`, 'directory/deviceLocalCredentials/d1']),
    ...['', '/key', '/key/$value', '/graph.bitlockerRecoveryKey'].map((rest): [string, string] => [`informationProtection/bitlocker/recoveryKeys/k1${rest}`, 'informationProtection/bitlocker/recoveryKeys/k1']),
    ...['getFileVaultKey', 'getFileVaultKey/value', 'activationLockBypassCode', 'retrieveDeviceLocalAdminAccountDetail', 'aNewOne'].map((rest): [string, string] => [`deviceManagement/managedDevices/d1/${rest}`, 'deviceManagement/managedDevices/d1']),
  ])('Microsoft: a read of %s asks whose %s is', (path, thing) => {
    const r = read(graph('GET', `v1.0/${path}`));
    expect([r.acts, r.refused, r.things.map((t) => t.path)]).toEqual([true, null, thing.split(' ').map((at) => `v1.0/${at}`)]);
  });
  it('Microsoft: what does not say whose it is, is for an owner', () => {
    const search = (...entityTypes: unknown[]) => read(graph('POST', 'v1.0/search/query', { body: { requests: [{ entityTypes, query: { queryString: 'x' } }] } })).ownersOnly;
    for (const kind of ['message', 'event', 'driveItem', 'listItem', 'drive', 'chatMessage', 'Message']) expect(search(kind)).toContain('only an owner');
    expect(search('site', 'person', 'list')).toBeNull();
    expect(search('site', 'message')).toContain('only an owner');
    expect(search()).toContain('only an owner');
    for (const path of ['Search/Query', 'search']) expect(read(graph('POST', `beta/${path}`, { body: {} })).ownersOnly).toContain('only an owner');
    for (const path of ['chats', 'chats/getAllMessages', 'communications/onlineMeetings/m1/transcripts', 'admin/exchange/mailboxes/m1/folders', 'copilot/users/a1/interactionHistory/getAllEnterpriseInteractions', 'security/cases/ediscoveryCases', 'workbooks/w1', 'planner/rosters/r1/plans', 'solutions/backupRestore/restoreSessions', 'teamwork/deletedChats', 'anew/area']) expect(read(graph('GET', `v1.0/${path}`)).ownersOnly).toContain('only an owner');
    for (const resource of ['chats', 'chats/getAllMessages', 'communications/onlineMeetings/getAllTranscripts']) expect(read(graph('POST', 'v1.0/subscriptions', { body: { resource } })).ownersOnly).toContain('only an owner');
    for (const resource of ['communications/presences/a1', 'teams/getAllMessages', 'groups']) expect(read(graph('POST', 'v1.0/subscriptions', { body: { resource } })).ownersOnly).toBeNull();
  });
  it('Microsoft: a secret of a device is read by whoever may, however it is asked for', () => {
    for (const path of ["directory/deviceLocalCredentials('d1')", "informationProtection/bitlocker/recoveryKeys('k1')/key", 'users/a1/managedDevices/d1/getFileVaultKey']) expect([path, read(graph('GET', `beta/${path}`)).things.length]).toEqual([path, 1]);
    const chosen = { query: { $select: 'id,activationLockBypassCode' } };
    expect(read(graph('GET', 'beta/deviceManagement/managedDevices/d1', chosen)).things.map((t) => t.id)).toEqual(['d1']);
    expect(read(graph('GET', 'beta/deviceManagement/managedDevices', chosen)).ownersOnly).toContain('only an owner');
    for (const [path, field] of [['directory/deviceLocalCredentials', 'credentials'], ['informationProtection/bitlocker/recoveryKeys', 'id,key']]) expect(read(graph('GET', `v1.0/${path}`, { query: { $select: field } })).ownersOnly).toContain('only an owner');
    expect(read(graph('GET', 'beta/deviceManagement/deviceShellScripts/s1/deviceRunStates/r1/managedDevice/getFileVaultKey')).ownersOnly).toContain('only an owner');
  });
  it.each<[string, string, string | null]>([
    ['users/{}/messages', 'a1', null], ['users/{}/people', 'a1', null], ['directoryObjects/{}/messages', 'a1', null], ['drives/{}/root', 'b!1', 'drives/b!1'], ['chats/{}/messages', '19:0a1b@thread.v2', 'chats/19%3A0a1b%40thread.v2'], ['planner/plans/{}/tasks', 'p1', 'planner/plans/p1'],
    ['deviceManagement/managedDevices/{}/getFileVaultKey', 'd1', 'deviceManagement/managedDevices/d1'], ['sites/{}/lists', 'h,1,2', 'sites/h%2C1%2C2'], ['directory/deviceLocalCredentials/{}', 'd1', 'directory/deviceLocalCredentials/d1'],
  ])('Microsoft: %s is the same with the id in brackets, after the collection or a type name', (path, id, thing) => {
    const [before, after] = path.split('/{}') as [string, string];
    for (const written of [`${before}/graph.aType('${id}')`, `${before}/microsoft.graph.aType(id='${id}')`, `${before}/microsoft.graph.aType(%27${encodeURIComponent(id)}%27)`, `${before}('${id}')`, `${before}/microsoft.graph.aType/graph.other('${id}')`]) {
      const r = read(graph('GET', `beta/${written}${after}`));
      expect([written, r.acts, r.refused, r.accounts.map((a) => a.key), r.things.map((t) => decodeURIComponent(t.path))]).toEqual([written, true, null, thing ? [] : [id], thing ? [`v1.0/${decodeURIComponent(thing)}`] : []]);
    }
    for (const written of [`${before}('${id}','x')`, `${before}/graph.aType(%20'${id}'%20)`, `${before}('${id}')/graph.aType('other')`, `${before}/${id}/microsoft.graph.aType(id='other')`, `${before}/graph.aType('o''x')`, `${before}/graph.count('other')/graph.aType('${id}')`]) expect([written, graph('GET', `beta/${written}${after}`).ok]).toEqual([written, false]);
  });
  it('Microsoft: a person or a group with the id in brackets after a type name is changed by the id', () => {
    const r = read(graph('POST', "v1.0/users/microsoft.graph.user('ana@corp.test')/sendMail", { body: {} }));
    expect([r.path, r.refused, r.user, r.accounts]).toEqual(['v1.0/users/ana%40corp.test/sendMail', null, 'ana@corp.test', [{ key: 'ana@corp.test', kind: 'user', segment: 2 }]]);
    expect(read(graph('DELETE', "v1.0/groups/graph.group('g1')/members/graph.user('a1')/$ref"))).toMatchObject({ path: 'v1.0/groups/g1/members/a1/$ref', group: 'g1', member: 'a1', refused: null });
    for (const path of ["devices/graph.device('d1')", "planner/plans/graph.plannerPlan('p1')", "chats/graph.chat('c1')", "drives/graph.drive('b1')/items/i1", "subscriptions/graph.subscription('s1')", "users/a1/managedDevices/graph.managedDevice('d1')"]) expect([path, read(graph('DELETE', `v1.0/${path}`)).things.map((t) => t.id)]).toEqual([path, [/\('(\w+)/.exec(path)![1]]]);
  });
  it('Microsoft: a function after a collection is not an id', () => {
    for (const path of ["users/microsoft.graph.delta(token='x')", "sites/graph.getAllSites(a='x')", "groups/graph.delta(token='x')"]) expect([path, read(graph('GET', `v1.0/${path}`))]).toEqual([path, expect.objectContaining({ acts: false, refused: null, ownersOnly: null, things: [] })]);
    expect(read(graph('GET', "v1.0/chats/microsoft.graph.getAllMessages(model='A')")).ownersOnly).toContain('only an owner');
  });
  it.each(['solutions/backupRestore', 'solutions/backupRestore/protectionPolicies', 'solutions/backupRestore/exchangeProtectionPolicies/p1/mailboxProtectionUnits', 'solutions/backupRestore/driveProtectionUnits', 'solutions/backupRestore/restorePoints', 'solutions/migrations/crossTenantMigrationJobs',
    'admin/cloudLicensing/allotments/a1/assignments', 'admin/appsAndServices/settings', 'copilot/admin/settings/limitedMode', "copilot/reports/getMicrosoft365CopilotUsageUserDetail(period='D7')", 'teamTemplates', 'planner/rosters/r1/members', 'governanceRoleAssignments', 'governanceResources/r1/roleDefinitions', 'programControlTypes',
    'users/a1/cloudLicensing/usageRights'])('Microsoft: %s is nobody\'s mail, chats, files or keys', (path) => {
    expect(read(graph('GET', `beta/${path}`))).toMatchObject({ acts: false, refused: null, ownersOnly: null, things: [] });
  });
  it('Microsoft: what is beneath those and names files, plans or messages is for an owner', () => {
    for (const path of ['solutions/backupRestore/oneDriveForBusinessBrowseSessions', 'solutions/backupRestore/oneDriveForBusinessRestoreSessions/s1', 'solutions/approval/approvalItems', 'admin/exchange/tracing/messageTraces', 'messageTraces', 'privilegedApproval', 'security/subjectRightsRequests', 'copilot/admin/catalog/packages', 'planner']) expect([path, read(graph('GET', `beta/${path}`)).ownersOnly]).toEqual([path, expect.stringContaining('only an owner')]);
    for (const [path, $expand] of [['solutions/backupRestore', 'restoreSessions'], ['teamwork', 'deletedChats'], ['planner/rosters/r1', 'plans($expand=tasks)']] as const) {
      expect([path, read(graph('GET', `beta/${path}`, { query: { $expand } })).ownersOnly]).toEqual([path, expect.stringContaining('only an owner')]);
      expect(read(graph('GET', `beta/${path}`)).ownersOnly).toBeNull();
    }
    for (const step of ['getCloudPcReviewStatus', 'getCloudPcRemoteActionResults']) expect(read(graph('GET', `beta/deviceManagement/managedDevices/d1/${step}`)).things).toEqual([]);
  });
  it('Microsoft: the name of a type before an id is not the id', () => {
    expect(read(graph('GET', 'v1.0/users/a1/todo/lists/l1/tasks/t1')).things).toEqual([]);
    expect(read(graph('GET', "users('a1')/contacts"))).toMatchObject({ acts: true, accounts: [{ key: 'a1' }] });
    for (const path of ['users/microsoft.graph.user/a1/messages', 'users/graph.user/a1/messages', 'directoryObjects/microsoft.graph.user/a1/messages', 'users/a1/graph.user/messages', 'users/a1/planner/tasks', 'users/a1/outlook/masterCategories', 'users/a1/teamwork/installedApps/i1/chat/messages', 'users/a1/aNewOne']) {
      expect([path, read(graph('GET', `v1.0/${path}`))]).toEqual([path, expect.objectContaining({ acts: true, refused: null, accounts: [expect.objectContaining({ key: 'a1' })] })]);
    }
  });
  it('Google: taking the administrator role away', () => {
    const role = (body: unknown) => read(readRelayed({ provider: 'google', method: 'POST', path: `${USER}/ana@corp.test/makeAdmin`, body })).removesAdmin;
    expect([role({ status: false }), role({}), role(undefined), role({ status: true }), role({ Status: 'true' })]).toEqual([true, true, true, false, false]);
  });
  it.each([
    "users('ana@corp.test')/authentication/methods", 'groups/g1/members/a1/authentication/methods', 'directoryObjects/a1/microsoft.graph.user/authentication',
    'users/a1/manager/authentication/methods', "users('a1')/oauth2PermissionGrants", 'groups/g1/members/a1/oauth2PermissionGrants', 'users/a1/drive/createdByUser/authentication/methods',
  ])('such a read of %s has to use the plain path', (path) => {
    expect(read(graph('GET', `v1.0/${path}`)).refused).toContain('/users/{id}/authentication');
  });
  it('Google: whatever else is beneath a person counts as theirs, and is not changed', () => {
    expect(read(google('GET', `${USER}/ana@corp.test/another`))).toMatchObject({ acts: true, refused: null, accounts: [{ key: 'ana@corp.test' }] });
    expect(read(google('POST', `${USER}/ana@corp.test/another`)).refused).toContain('cannot tell');
  });
  it('and one for everybody at once is not passed on', () => {
    expect(read(graph('GET', 'v1.0/users', { query: { $expand: 'authentication($expand=methods)' } })).refused).toContain('one person at a time');
    expect(read(graph('GET', 'v1.0/users', { query: { expand: ['oauth2PermissionGrants'] } })).refused).toContain('one person at a time');
  });

  it.each<['google' | 'microsoft', string, string, unknown, boolean]>([
    ['google', 'DELETE', `${USER}/a`, undefined, true], ['google', 'PATCH', `${USER}/a`, { suspended: true }, true], ['google', 'PUT', `${USER}/a`, { archived: 'true' }, true],
    ['google', 'PATCH', `${USER}/a`, { Suspended: true }, true], ['google', 'PATCH', `${USER}/a`, { suspended: false }, false], ['google', 'PATCH', `${USER}/a`, { orgUnitPath: '/' }, false],
    ['google', 'DELETE', `${USER}/a/aliases/b`, undefined, false],
    ['microsoft', 'DELETE', 'v1.0/users/a', undefined, true], ['microsoft', 'DELETE', 'v1.0/directoryObjects/a', undefined, true],
    ['microsoft', 'PATCH', 'v1.0/users/a', { AccountEnabled: false }, true], ['microsoft', 'PATCH', 'v1.0/users/a', { accountEnabled: true }, false],
    ['microsoft', 'DELETE', 'v1.0/users/a/manager/$ref', undefined, false],
  ])('%s %s %s %j takes access away: %s', (provider, method, path, body, expected) => {
    expect(read(readRelayed({ provider, method, path, body })).removesAccess).toBe(expected);
  });
});

describe('the addresses a call gives an account', () => {
  const upn = (issuerAssignedId: string) => ({ signInType: 'userPrincipalName', issuer: 'corp.test', issuerAssignedId });
  it.each<['google' | 'microsoft', string, string, unknown, Array<[string, string]>]>([
    ['google', 'PUT', `${USER}/a`, { primaryEmail: 'n@corp.test' }, [['sign_in', 'n@corp.test']]],
    ['google', 'PATCH', `${USER}/a`, { PrimaryEmail: 'n@corp.test', primary_email: 'm@corp.test' }, [['sign_in', 'n@corp.test'], ['sign_in', 'm@corp.test']]],
    ['google', 'PATCH', `${USER}/a`, { emails: [{ address: 'x@corp.test' }, { address: 'n@corp.test', primary: true }] }, [['sign_in', 'n@corp.test']]],
    ['google', 'PATCH', `${USER}/a`, { orgUnitPath: '/', recoveryEmail: 'n@else.test' }, []],
    ['microsoft', 'PATCH', 'v1.0/users/a', { USERPRINCIPALNAME: 'n@corp.test', Mail: null }, [['sign_in', 'n@corp.test'], ['main', '']]],
    ['microsoft', 'PATCH', 'beta/directoryObjects/a', { mail: 'n@corp.test' }, [['main', 'n@corp.test']]],
    ['microsoft', 'PATCH', 'v1.0/users/a', { identities: [upn('n@corp.test'), { signInType: 'federated', issuer: 'google.com', issuerAssignedId: '7' }, { signInType: 'emailAddress', issuerAssignedId: 'l@corp.test' }] },
      [['sign_in', 'n@corp.test'], ['local', 'l@corp.test']]],
    ['microsoft', 'PATCH', 'v1.0/users/a', { otherMails: ['n@corp.test'], jobTitle: 'x' }, []], // vocabulary-allow: Microsoft Graph user field
    ['microsoft', 'POST', 'beta/users/a/convertExternalToInternalMemberUser', { userPrincipalName: 'n@corp.test' }, [['sign_in', 'n@corp.test']]],
    ['microsoft', 'POST', 'v1.0/directory/deletedItems/a/restore', { newUserPrincipalName: 'n@corp.test' }, [['sign_in', 'n@corp.test']]],
    ['microsoft', 'POST', 'v1.0/directoryObjects/a/restore', { newUserPrincipalName: 'n@corp.test' }, [['sign_in', 'n@corp.test']]],
    ['microsoft', 'POST', 'v1.0/invitations', { invitedUserEmailAddress: 'n@else.test', invitedUser: { id: 'a' }, resetRedemption: true }, [['main', 'n@else.test']]],
    ['microsoft', 'POST', 'v1.0/invitations', { invitedUserEmailAddress: 'n@else.test' }, []],
  ])('%s %s %s %j', (provider, method, path, body, expected) => {
    const r = read(readRelayed({ provider, method, path, body }));
    expect(r.refused).toBeNull();
    expect(r.names.map(({ of, to }) => [of, to])).toEqual(expected);
  });
});

describe('what Helios keeps a copy of', () => {
  it.each<['google' | 'microsoft', string, string | null]>([
    ['google', USER, 'users'], ['google', `${USER}/a`, 'user'], ['google', `${USER}/a/aliases/b`, null],
    ['google', 'admin/directory/v1/groups', 'groups'], ['google', 'admin/directory/v1/groups/g', 'group'], ['google', 'admin/directory/v1/groups/g/members', 'members'],
    ['google', 'admin/directory/v1/groups/g/members/a', 'member'], ['google', 'gmail/v1/users/a/messages', null],
    ['microsoft', 'v1.0/users', 'users'], ['microsoft', 'beta/users/delta', 'users'], ['microsoft', 'v1.0/users/a', 'user'], ['microsoft', 'v1.0/users/a/messages', null],
    ['microsoft', 'v1.0/users/a/memberOf', null], ['microsoft', 'v1.0/groups', 'groups'], ['microsoft', 'v1.0/groups/g', 'group'], ['microsoft', 'v1.0/groups/g/members', null],
    ['microsoft', 'v1.0/groups/g/members/a/$ref', 'member'], ['microsoft', 'v1.0/groups/g/members/$ref', 'members'], ['microsoft', 'v1.0/groups/g/owners/a/$ref', null],
  ])('%s %s is about %s', (provider, path, about) => {
    expect(read(readRelayed({ provider, method: 'GET', path })).about).toBe(about);
  });
});

describe('withIds', () => {
  it('puts the id in the path where the vendor takes one, and in a reference', () => {
    const r = read(graph('DELETE', 'v1.0/groups/g1/members/ana@corp.test/$ref'));
    expect(withIds(r, undefined, new Map([[r.accounts[0]!, GUID]])).path).toBe(`v1.0/groups/g1/members/${GUID}/$ref`);
    const body = { '@odata.id': 'https://graph.microsoft.com/v1.0/users/ana@corp.test' };
    const add = read(graph('POST', 'v1.0/groups/g1/members/$ref', { body }));
    expect(withIds(add, body, new Map([[add.accounts[0]!, GUID]]))).toEqual({
      path: 'v1.0/groups/g1/members/$ref', body: { '@odata.id': `https://graph.microsoft.com/v1.0/directoryObjects/${GUID}` },
    });
    const change = read(google('PATCH', `${USER}/ana%40corp.test/`, { body: {} }));
    expect(withIds(change, {}, new Map([[change.accounts[0]!, '101']])).path).toBe(`${USER}/101/`);
  });
  it('leaves an address where only an address is taken, and an id as it was typed', () => {
    for (const path of ['gmail/v1/users/ana@corp.test/settings/vacation', 'apps/licensing/v1/product/p/sku/s/user/ana@corp.test', 'calendar/v3/calendars/ana@corp.test']) {
      const r = read(google('PUT', path, { body: {} }));
      expect(withIds(r, {}, new Map([[r.accounts[0]!, '101']])).path).toBe(path);
    }
    const typed = read(graph('PATCH', `v1.0/users/${GUID.toUpperCase()}`, { body: {} }));
    expect(withIds(typed, {}, new Map([[typed.accounts[0]!, GUID]])).path).toBe(`v1.0/users/${GUID.toUpperCase()}`);
  });
});

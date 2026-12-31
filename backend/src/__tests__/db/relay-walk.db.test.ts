/**
 * Every family the relays pass on (middleware/relay-families.ts), and what
 * the vendors document beneath a person, a drive, a site, a file, a chat, a
 * plan and a device, sent through the relays: once about an owner, once about
 * a colleague. A call about an owner is answered by Helios; the same one
 * about a colleague goes on. Whatever is added to a path stays its holder's,
 * so the walk adds steps, type names and unknown words too.
 *
 * Against a real database (CI "Seed Schema Contract" job). Skipped unless
 * HELIOS_DB_TESTS=1 and DB_* name that database.
 */
import { jest, describe, it, expect, beforeAll, beforeEach, afterAll } from '@jest/globals';
import { relayApp, type RelayPerson } from '../helpers/relay-app.js';
import { withRealIds } from '../helpers/relay-ids.js';
import { GOOGLE_FAMILIES, GRAPH_FAMILIES, type RelayFamily, type RelayProvider } from '../../middleware/relay-families.js';

const run = process.env['HELIOS_DB_TESTS'] === '1' ? describe : describe.skip;
jest.setTimeout(600_000);

type Call = { to: 'google' | 'microsoft/graph'; call: string; body?: object; as?: string };
/** `owner` or `member`: the things of each have names that start with it. */
type Whose = 'owner' | 'member';

const GROUP = '11111111-0000-4000-8000-000000000001', MESSAGE = 'AAMkAGI2THVSAAA=', SOME = '22222222-0000-4000-8000-000000000002';
const DIR = 'admin/directory/v1';

/** What Graph documents beneath a person that is their own. */
const OF_A_PERSON = [
  'messages', 'mailFolders', 'mailboxSettings', 'inferenceClassification/overrides', 'outlook/masterCategories', 'calendar', 'calendars', 'calendarGroups', 'calendarView', 'events', 'reminderView(StartDateTime=\'x\')',
  'contacts', 'contactFolders', 'people', 'onlineMeetings', 'chats', 'drive', 'drives', 'onenote/pages', 'todo/lists', 'planner/tasks', 'planner/plans', 'insights/used', 'activities/recent', 'analytics/activityStatistics',
  'teamwork/installedApps/x1/chat/messages', 'authentication/methods', 'informationProtection/bitlocker', 'oauth2PermissionGrants', 'somethingNew',
];
/** What the vendors document beneath each thing, and a word they do not. */
const BENEATH: Record<string, string[]> = {
  drives: ['', '/root', '/root/children', `/items/plan-item`, '/items/plan-item/content', '/items/plan-item/permissions', '/items/plan-item/versions/1.0/content', '/root:/Members/list.xlsx', '/root:/Members/list.xlsx:/content', "/root/search(q='x')",
    '/root/delta', '/recent', '/special/documents', '/sharedWithMe', '/following', '/list/items', '/bundles', '/activities', '/items/plan-item/workbook/worksheets', '/somethingNew'],
  sites: ['', '/drive', '/drive/root/children', '/drives', '/lists', `/lists/${SOME}/items`, '/lists/Drives/items', '/pages', '/onenote/pages', '/permissions', '/columns', '/analytics', '/getActivitiesByInterval(x=1)', '/somethingNew'],
  shares: ['', '/driveItem', '/driveItem/content', '/driveItem/children', '/items', '/root', '/list', '/listItem', '/site', '/permission', '/somethingNew'],
  chats: ['', '/messages', '/messages/1616990032035', '/messages/1616990032035/hostedContents', '/messages/1616990032035/replies', '/messages/delta', '/members', '/pinnedMessages', '/tabs', '/installedApps', '/permissionGrants', '/lastMessagePreview',
    '/lastMessagePreview/body', '/operations', '/somethingNew'],
  'planner/plans': ['', '/details', '/tasks', '/buckets', '/somethingNew'], 'planner/tasks': ['', '/details', '/assignedToTaskBoardFormat', '/somethingNew'], 'planner/buckets': ['', '/tasks', '/somethingNew'],
  'directory/deviceLocalCredentials': ['', '/credentials', '/somethingNew'], 'informationProtection/bitlocker/recoveryKeys': ['', '/key', '/key/$value', '/somethingNew'],
  'deviceManagement/managedDevices': ['/getFileVaultKey', '/activationLockBypassCode', '/retrieveDeviceLocalAdminAccountDetail', '/somethingNew'],
};
const THINGS: Record<string, string> = {
  drives: 'onedrive', sites: 'site', shares: 'share', chats: 'chat', 'planner/plans': 'plan', 'planner/tasks': 'task', 'planner/buckets': 'bucket', 'directory/deviceLocalCredentials': 'pc', 'informationProtection/bitlocker/recoveryKeys': 'key', 'deviceManagement/managedDevices': 'pc',
};
/** The areas of Graph that show many people's data at once. */
const OF_EVERYONE = ['chats', 'chats/getAllMessages', 'chats/getAllRetainedMessages', 'communications/onlineMeetings', 'communications/onlineMeetings/getAllTranscripts', `communications/onlineMeetings/${SOME}/recordings`, 'admin/exchange/mailboxes', `admin/exchange/mailboxes/${SOME}/folders`,
  'admin/exchange/tracing/messageTraces', 'solutions/backupRestore/oneDriveForBusinessRestoreSessions', 'solutions/backupRestore?$expand=browseSessions', 'solutions/approval/approvalItems', `copilot/users/${SOME}/interactionHistory/getAllEnterpriseInteractions`, 'security/cases/ediscoveryCases', 'compliance/ediscovery/cases', 'privacy/subjectRightsRequests', 'teamwork/deletedChats', 'planner/buckets', `communications/calls/${SOME}/transcripts`, 'sites?$expand=drive', 'sites/getAllSites?$expand=drives($expand=root)', 'workbooks', 'somethingNew'];
/** What an administrator reads about anyone, an owner too: the directory. */
const OPEN = ['', '?$select=id,displayName,assignedLicenses', '/manager', '/directReports', '/memberOf', '/transitiveMemberOf', '/licenseDetails', '/photo/$value', '/ownedDevices', '/registeredDevices', '/managedDevices', '/ownedObjects', '/joinedTeams', '/appRoleAssignments', '/presence', '/extensions'];

run('Every family, about an owner and about a colleague (real database)', () => {
  let relay: Awaited<ReturnType<typeof relayApp>>;
  let people: Record<Whose, RelayPerson>;

  beforeAll(async () => {
    relay = await relayApp();
    people = { owner: relay.owner, member: relay.member };
    const { files, mobile } = relay.vendors;
    for (const whose of ['owner', 'member'] as const) {
      const { microsoft: id, email } = people[whose];
      relay.vendors.microsoft.find((u) => u.id === id)!.proxyAddresses.push(`smtp:${whose}.other@${relay.domain}`);
      files.set(`drives/${whose}-onedrive`, { driveType: 'business', owner: { user: { id } } }).set(`sites/${whose}-site`, { id: `${whose}-site`, webUrl: `https://corp-my.sharepoint.example/personal/${whose}` })
        .set(`sites/${whose}-site/drive`, { driveType: 'business', owner: { user: { id } } }).set(`shares/${whose}-share/driveItem`, { id: 'plan-item', parentReference: { driveId: `${whose}-onedrive` } })
        .set(`chats/${whose}-chat/members`, { value: [{ userId: id }] }).set(`planner/plans/${whose}-plan`, { id: `${whose}-plan`, container: { type: 'user', containerId: id } }).set(`planner/tasks/${whose}-task`, { id: `${whose}-task`, planId: `${whose}-plan` }).set(`planner/buckets/${whose}-bucket`, { id: `${whose}-bucket`, planId: `${whose}-plan` })
        .set(`devices/${whose}-pc/registeredOwners`, { value: [{ id }] }).set(`devices(deviceId='${whose}-pc')/registeredOwners`, { value: [{ id }] }).set(`directoryObjects/${whose}-pc`, { '@odata.type': '#microsoft.graph.device', id: `${whose}-pc` })
        .set(`informationProtection/bitlocker/recoveryKeys/${whose}-key`, { id: `${whose}-key`, deviceId: `${whose}-pc` })
        .set(`deviceManagement/managedDevices/${whose}-pc`, { id: `${whose}-pc`, userId: id }).set(`subscriptions/${whose}-event`, { id: `${whose}-event`, resource: `users/${id}/messages` })
        .set(`drive/v3/files/${whose}-file`, { id: `${whose}-file`, owners: [{ emailAddress: email }] })
        .set(`${DIR}/customer/my_customer/devices/chromeos/${whose}-book`, { deviceId: `${whose}-book`, annotatedUser: email });
      mobile.set(`${whose}-phone`, [email]);
    }
  });
  beforeEach(() => relay.vendors.clear());
  afterAll(async () => { await relay.db.close(); });

  const graph = (call: string, body?: object): Call => ({ to: 'microsoft/graph', call, ...(body ? { body } : {}) });
  const google = (call: string, body?: object, as?: string): Call => ({ to: 'google', call, ...(body ? { body } : {}), ...(as ? { as } : {}) });
  /** Sends each call as an administrator: those Helios did not answer itself, and those it did. */
  async function sendAll(calls: Call[]) {
    const [went, kept]: [string[], string[]] = [[], []];
    const { google: atGoogle, microsoft: atMicrosoft } = relay.vendors;
    const before = structuredClone([atGoogle, atMicrosoft]) as [typeof atGoogle, typeof atMicrosoft];
    for (const call of calls) {
      const r = await relay.send(relay.admin, call);
      // Whoever was changed or deleted is as before for the next call.
      if (!/^GET/.test(call.call)) { atGoogle.splice(0, Infinity, ...structuredClone(before[0])); atMicrosoft.splice(0, Infinity, ...structuredClone(before[1])); }
      const byHelios = (r.status === 403 && r.body.error.code === 'owner_only') || (r.status === 400 && r.body.error.code === 'refused_shape');
      const line = `${call.call}${call.body ? ` ${JSON.stringify(call.body)}` : ''}${call.as ? ` as ${call.as}` : ''}: ${r.status} ${r.body?.error?.code ?? ''}`;
      if (byHelios && r.sent.every(({ method }) => method === 'GET')) kept.push(line); else went.push(line);
    }
    return { went, kept };
  }
  /** What is an owner's stays, and the same of a colleague goes on. */
  async function walk(calls: (whose: Whose) => Call[]) {
    const theirs = calls('owner');
    expect(theirs.length).toBeGreaterThan(0);
    expect((await sendAll(theirs)).went).toEqual([]);
    expect((await sendAll(calls('member'))).kept).toEqual([]);
  }

  describe('Microsoft', () => {
    it('what is beneath a person, however the person is written', async () => {
      await walk((whose) => {
        const { microsoft: id, upn } = people[whose];
        const persons = [`users/${id}`, `users/${upn}`, `users('${id}')`, `users(id='${id}')`, `users/microsoft.graph.user/${id}`, `users/graph.user/${id}`, `users/${id}/graph.user`, `users/${id}/microsoft.graph.user`, `directoryObjects/${id}/microsoft.graph.user`,
          `directoryObjects/microsoft.graph.user/${id}`, `directoryObjects('${id}')/graph.user`,
          `users/microsoft.graph.user('${id}')`, `users/graph.user(id='${upn}')`, `directoryObjects/microsoft.graph.user('${id}')`, `users/graph.user('${id}')/graph.user`];
        return persons.flatMap((person, i) => OF_A_PERSON.filter((_own, j) => (whose === 'owner' ? i < 2 || (i + j) % 3 === 0 : j < 4)).map((own) => graph(`GET v1.0/${person}/${own}`)));
      });
    });
    it('and what is beneath that', async () => {
      await walk((whose) => OF_A_PERSON.filter((own) => whose === 'owner' || /messages|calendar$|drive$|somethingNew/.test(own)).flatMap((own) => [`/${MESSAGE}`, `/${MESSAGE}/attachments/${MESSAGE}/$value`, '/$count', '/delta', '/microsoft.graph.aType', '/graph.anAction()'].map((more) => graph(`GET beta/users/${people[whose].microsoft}/${own}${more}`))));
    });
    it('and what is named through someone, or through $expand and $select', async () => {
      const calls = (whose: Whose) => {
        const id = people[whose].microsoft;
        return [...['drive', 'messages', 'calendar', 'events', 'mailboxSettings', 'drives($select=id)', 'chats'].flatMap((own) => [graph(`GET v1.0/users/${id}?$expand=${own}`), graph(`GET v1.0/users/${id}?$select=id,${own.split('(')[0]}`)])];
      };
      await walk(calls);
      const past = [`groups/${GROUP}/members/{id}/messages`, `users/${relay.member.microsoft}/manager/drive`, `users/${relay.member.microsoft}/directReports/{id}/graph.user/events`, `groups/${GROUP}/owners/graph.user/{id}/calendar`, `users/${relay.member.microsoft}?$expand=manager($expand=drive)`,
        `devices/member-pc/registeredOwners/{id}/graph.user/messages`, 'users?$expand=drive', `groups/${GROUP}?$expand=members($expand=drive)`, `drives/sales-library/items/plan-item/createdByUser/messages`];
      expect((await sendAll(past.map((path) => graph(`GET v1.0/${path.replace('{id}', relay.owner.microsoft)}`)))).went).toEqual([]);
    });
    it.each(Object.keys(BENEATH))('what is beneath %s/{id}, however it is reached', async (area) => {
      await walk((whose) => {
        const id = `${whose}-${THINGS[area]}`, word = area.split('/').at(-1)!, before = area.slice(0, -word.length);
        const plain = BENEATH[area]!.map((more) => graph(`GET v1.0/${area}/${id}${more}`));
        const real = withRealIds(id);
        const encoded = [`${area}/${encodeURIComponent(real)}`, `${area}('${real}')`, `${before}${word}/microsoft.graph.aType/${id}`, `${before}${word}/microsoft.graph.aType('${real}')`, `${before}${word}/graph.aType(id='${encodeURIComponent(real)}')`, `${area}/${id}/graph.aType`];
        const within = area === 'drives' ? [`groups/${GROUP}/drives/${id}`, `sites/team-site/drives/${id}`, `users/${relay.member.microsoft}/drives/${id}`, `sites/team-site/drives('${real}')`, `sites/team-site/drives/microsoft.graph.drive('${real}')`]
          : area === 'sites' ? [`groups/${GROUP}/sites/${id}`, `sites/team-site/sites/${id}`] : area === 'chats' ? [`users/${relay.member.microsoft}/chats/${id}`, `users/${relay.member.microsoft}/chats/microsoft.graph.chat('${real}')`]
            : area === 'deviceManagement/managedDevices' ? [`users/${relay.member.microsoft}/managedDevices/${id}`, `users/${relay.member.microsoft}/managedDevices/microsoft.graph.managedDevice('${real}')`] : area === 'planner/tasks' ? ['planner/buckets/member-bucket/tasks/', 'planner/plans/member-plan/tasks/'].map((at) => `${at}${id}`) : [];
        const last = BENEATH[area]!.at(-1)!;
        return [...plain, ...[...encoded, ...within].flatMap((at) => [last, BENEATH[area]![2]!].map((more) => graph(`GET beta/${at}${more}`)))];
      });
    });
    it('a secret of a device that $select asks for', async () => {
      await walk((whose) => [graph(`GET beta/deviceManagement/managedDevices/${whose}-pc?$select=id,activationLockBypassCode`), graph(`GET v1.0/directory/deviceLocalCredentials/${whose}-pc?$select=credentials`)]);
      expect((await sendAll([graph('GET beta/deviceManagement/managedDevices?$select=activationLockBypassCode')])).went).toEqual([]);
    });
    it('changes beneath a drive, a site, a chat, a plan and a device', async () => {
      const AREAS: Record<string, string[]> = {
        drives: ['/items/plan-item', '/items/plan-item/copy', '/items/plan-item/invite', '/root/children', '/items/plan-item/permissions/p1', '/root:/Members/list.xlsx:/content', '/somethingNew'], sites: ['/lists', `/lists/${SOME}/items`, '/permissions', '/drive/root/children', '/pages'],
        chats: ['', '/messages', '/messages/1616990032035/softDelete', '/members/m1', '/tabs', '/installedApps/a1', '/pinnedMessages'], 'planner/plans': ['', '/details'], 'planner/tasks': ['', '/details'],
        'deviceManagement/managedDevices': ['', '/wipe', '/retire', '/somethingNew'],
      };
      await walk((whose) => Object.entries(AREAS).flatMap(([area, more]) => more.flatMap((rest) => ['POST', 'PATCH', 'DELETE'].map((method) => graph(`${method} v1.0/${area}/${whose}-${THINGS[area]}${rest}`, method === 'DELETE' ? undefined : {})))));
      await walk((whose) => [graph(`POST v1.0/chats/${whose}-chat/members`, { 'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${relay.member.microsoft}')` }), graph(`DELETE v1.0/users/${relay.member.microsoft}/drives/${whose}-onedrive/items/plan-item`),
        graph(`POST v1.0/users/${relay.member.microsoft}/managedDevices/${whose}-pc/wipe`, {}), graph(`DELETE v1.0/directoryObjects/${whose}-pc`), graph('POST v1.0/planner/tasks', { planId: `${whose}-plan`, title: 'x' }), graph(`DELETE v1.0/devices/${whose}-pc`),
        graph(`POST v1.0/users/${relay.member.microsoft}/calendar/getSchedule`, { schedules: [relay.member.upn, people[whose].upn] }), graph(`POST v1.0/groups/${GROUP}/calendar/getSchedule`, { Schedules: [people[whose].upn] }),
        graph(`POST v1.0/users/${relay.member.microsoft}/findMeetingTimes`, { attendees: [{ emailAddress: { address: people[whose].upn } }] }), graph(`POST v1.0/users/${relay.member.microsoft}/managedDevices/executeAction`, { actionName: 'wipe', deviceIds: [`${whose}-pc`] }),
        graph(`POST v1.0/users/${relay.member.microsoft}/getMailTips`, { EmailAddresses: [people[whose].upn], MailTipsOptions: 'automaticReplies' }),
        graph('POST v1.0/deviceManagement/managedDevices/microsoft.graph.executeAction', { actionName: 'wipe', deviceIds: [`${whose}-pc`] }), graph(`GET v1.0/users/${relay.member.microsoft}/followedSites/${whose}-site/drive/root/children`)]);
      await walk((whose) => {
        const real = (kind: string) => withRealIds(`${whose}-${kind}`);
        return [graph(`DELETE v1.0/devices/microsoft.graph.device('${real('pc')}')`), graph(`PATCH v1.0/planner/plans/microsoft.graph.plannerPlan('${real('plan')}')`, { title: 'x' }), graph(`POST v1.0/chats/graph.chat('${real('chat')}')/messages`, {}), graph(`DELETE v1.0/drives/graph.drive('${real('onedrive')}')/items/plan-item`),
          graph(`DELETE v1.0/subscriptions/graph.subscription('${real('event')}')`), graph(`POST v1.0/users/${relay.member.microsoft}/managedDevices/graph.managedDevice('${real('pc')}')/wipe`, {}), graph(`POST v1.0/users/graph.user('${people[whose].microsoft}')/sendMail`, {}), graph(`PATCH v1.0/users/graph.user('${people[whose].upn}')`, { department: 'x' })];
      });
    });
    it('whose calendar or mail settings are asked for, by any of their addresses', async () => {
      const at = relay.member.microsoft;
      await walk((whose) => {
        const other = `${whose}.other@${relay.domain}`;
        return [...[other, other.toUpperCase(), `smtp:${other}`, `SMTP:${other}`, `<${other}>`, `Someone <${other}>`, people[whose].microsoft].map((name) => graph(`POST v1.0/users/${at}/calendar/getSchedule`, { schedules: [relay.member.upn, name] })),
          graph(`POST v1.0/users/${at}/findMeetingTimes`, { attendees: [{ emailAddress: { address: other } }] }), graph(`POST v1.0/users/${at}/getMailTips`, { EmailAddresses: [`smtp:${other}`] })];
      });
      const outside = await sendAll([graph(`POST v1.0/users/${at}/calendar/getSchedule`, { schedules: ['someone@elsewhere.example', `team@${relay.domain}`] })]);
      expect(outside.kept).toEqual([]);
      expect((await sendAll([graph(`POST v1.0/users/${at}/calendar/getSchedule`, { schedules: ['two@corp.example three@corp.example'] })])).went).toEqual([]);
    });
    it('notifications about each of these', async () => {
      await walk((whose) => {
        const id = people[whose].microsoft;
        const paths = [...['messages', "mailFolders('inbox')/messages", 'events', 'contacts', 'drive/root', 'chats/getAllMessages', 'onlineMeetings/getAllTranscripts'].flatMap((own) => [`users/${id}/${own}`, `/users('${id}')/${own}`, `users/graph.user/${id}/${own}`, `users/graph.user('${id}')/${own}`]),
          `drives/${whose}-onedrive/root`, `/drives('${withRealIds(`${whose}-onedrive`)}')/root`, `users/${relay.member.microsoft}/drives/${whose}-onedrive/root`, `sites/${whose}-site/lists/${SOME}`, `chats/${whose}-chat/messages`, `chats('${withRealIds(`${whose}-chat`)}')/messages`, `chats/graph.chat('${withRealIds(`${whose}-chat`)}')/messages`, `drives/graph.drive('${withRealIds(`${whose}-onedrive`)}')/root`, `chats/${whose}-chat/members`];
        return [...paths.map((resource) => graph('POST v1.0/subscriptions', { resource, changeType: 'updated' })), graph(`PATCH v1.0/subscriptions/${whose}-event`, { expirationDateTime: 'x' }), graph(`DELETE v1.0/subscriptions/${whose}-event`)];
      });
      expect((await sendAll(['chats/getAllMessages', 'communications/onlineMeetings/getAllRecordings', 'chats', 'somethingNew', `groups/${GROUP}/members/${relay.owner.microsoft}/messages`].map((resource) => graph('POST v1.0/subscriptions', { resource, changeType: 'updated' })))).went).toEqual([]);
    });
    it('what shows everybody\'s is for an owner, and the directory is open', async () => {
      expect((await sendAll(OF_EVERYONE.map((path) => graph(`GET beta/${path}`)))).went).toEqual([]);
      const { kept } = await sendAll([...OPEN.map((more) => graph(`GET v1.0/users/${relay.owner.microsoft}${more}`)), ...[`groups/${GROUP}/drive/root/children`, `groups/${GROUP}/threads`, `teams/${GROUP}/channels/sales-channel/messages`, 'drives/sales-library/root', 'sites/team-site/lists', 'sites?search=x',
        'places/microsoft.graph.room', 'reports/getOffice365ActiveUserDetail(period=\'D7\')', 'auditLogs/directoryAudits', 'identity/conditionalAccess/policies', 'security/alerts_v2', 'devices/owner-pc', 'deviceManagement/managedDevices', 'deviceManagement/managedDevices/owner-pc',
        'directory/deviceLocalCredentials', 'informationProtection/bitlocker/recoveryKeys', 'solutions/bookingBusinesses', 'solutions/backupRestore/protectionPolicies', 'admin/cloudLicensing/allotments', 'copilot/admin/settings/limitedMode', 'governanceRoleAssignments', 'planner/rosters/x1/members', 'communications/callRecords', 'print/printers', 'education/classes', 'admin/sharepoint/settings', 'policies/authorizationPolicy'].map((path) => graph(`GET v1.0/${path}`))]);
      expect(kept).toEqual([]);
    });
  });

  describe('Google', () => {
    it('mail, calendars and files, however far beneath', async () => {
      await walk((whose) => {
        const { email } = people[whose];
        const mail = ['messages', `messages/${SOME}`, `messages/${SOME}/attachments/${SOME}`, 'threads', 'drafts', 'labels', 'history', 'profile', 'settings/filters', 'settings/delegates', 'settings/sendAs', 'settings/cse/identities', 'somethingNew'];
        const calendar = ['', '/events', '/events/moved-event', '/events/moved-event/instances', '/acl', '/acl/user:x@corp.example', '/somethingNew'];
        return [...mail.flatMap((own) => [google(`GET gmail/v1/users/${email}/${own}`), google(`GET gmail/v1/users/me/${own}`, undefined, email)]), ...calendar.map((own) => google(`GET calendar/v3/calendars/${encodeURIComponent(email)}${own}`)),
          google('GET calendar/v3/users/me/calendarList', undefined, email), google(`GET upload/gmail/v1/users/${email}/messages`), google('GET drive/v3/files', undefined, email), google('GET drive/v3/about', undefined, email), google('POST calendar/v3/freeBusy', { items: [{ id: email }] })];
      });
    });
    it('a file, whatever is done with it', async () => {
      const read = ['', '?alt=media', '/export?mimeType=x', '/permissions', '/permissions/p1', '/comments', '/comments/c1/replies', '/revisions', '/revisions/1?alt=media', '/listLabels', '/accessproposals', '/somethingNew'];
      const change = ['POST {}/copy', 'POST {}/permissions', 'PATCH {}/permissions/p1', 'DELETE {}/permissions/p1', 'POST {}/watch', 'POST {}/download', 'POST {}/comments', 'POST {}/modifyLabels', 'PATCH {}', 'DELETE {}', 'POST {}/somethingNew', 'PUT {}', 'POST {}/trash'];
      await walk((whose) => ['v2', 'v3'].flatMap((version) => {
        const at = `drive/${version}/files/${whose}-file`;
        return [...read.map((more) => google(`GET ${at}${more}`)), ...change.map((call) => google(call.replace('{}', at), call.startsWith('DELETE') ? undefined : {})), google(`GET ${at}/permissions`, undefined, relay.member.email), google(`PATCH ${at}`, {}, relay.member.email)];
      }));
    });
    it('what does not name anyone', async () => {
      expect((await sendAll(['v1/matters', 'v1/spaces', 'v1/people/me/connections', 'tasks/v1/users/@me/lists', 'somethingNew/v1/x'].map((path) => google(`GET ${path}`)))).went).toEqual([]);
      expect((await sendAll([`${DIR}/users`, `${DIR}/users/${relay.owner.google}`, `${DIR}/users/${relay.owner.google}/aliases`, `${DIR}/groups`, 'drive/v3/files/generateIds', 'drive/v3/drives', 'calendar/v3/colors', 'v1/groups', 'apps/licensing/v1/product/p/users', 'admin/reports/v1/activity/users/all/applications/drive',
        'groups/v1/groups/x@corp.example', 'v1/policies', 'v1/customers/c/devices'].map((path) => google(`GET ${path}`)))).kept).toEqual([]);
    });
  });

  describe('the list of changes', () => {
    /** The field at `where` (a.b[].c), as the vendors write it. */
    const bodyWith = (where: string, value: string): object => where.split('.').reduceRight<unknown>((inner, part) => {
      const name = part.replace('[]', '').replace(/@bind$/, '@odata.bind').replace(/^@id$/, '@odata.id');
      return { [name]: part.endsWith('[]') ? [inner] : inner };
    }, value) as object;
    /** A family's calls, with the person or their thing in one place at a time and a colleague's in the others. */
    function callsOf(provider: RelayProvider, family: RelayFamily, whose: Whose): Call[] {
      const { email } = people[whose];
      const other = people.member;
      const byAddress = !family.path.startsWith('admin/');
      const key = (who: RelayPerson) => (provider === 'microsoft' ? who.microsoft : byAddress ? who.email : who.google);
      const thing = (before: string, whom: string) => (/chromeos/.test(before) ? `${whom}-book` : /mobile/.test(before) ? `${whom}-phone` : /drives$/.test(before) ? `${whom}-onedrive` : /sites$/.test(before) ? `${whom}-site` : /chats$/.test(before) ? `${whom}-chat`
        : /[dD]evices$/.test(before) ? `${whom}-pc` : /shares$/.test(before) ? `${whom}-share` : /subscriptions$/.test(before) ? `${whom}-event` : null);
      const parts = family.path.replace('/**', '').split('/').filter((part) => !part.includes('{deleted}'));
      const places = parts.flatMap((part, at) => (/^\{(user|member|calendar|entity)\}$/.test(part) || (part === '{any}' && thing(parts.slice(0, at).join('/'), whose)) ? [at] : []));
      const fields = family.path === 'subscriptions' ? [] : (family.body ?? []);
      const pathWith = (place: number | null, word: number) => parts.map((part, at) => {
        const before = parts.slice(0, at).join('/');
        const mine = at === place;
        if (part === '{group}') return provider === 'google' ? 'team@corp.example' : GROUP;
        if (/^\{(user|member|calendar)\}$/.test(part)) return part === '{calendar}' ? (mine ? email : other.email) : mine ? key(people[whose]) : key(other);
        if (parts[at - 1] === 'customer') return 'my_customer';
        if (part === '{entity}' || part === '{any}') return thing(before, mine ? whose : 'member') ?? (part === '{any}' ? 'x1' : `held-by-${mine ? whose : 'member'}`);
        const words = part.split('|');
        return words[word % words.length]!;
      }).join('/');
      // Each of the words a family lists, for an owner; the first of them for a colleague.
      const most = whose === 'owner' ? Math.max(...parts.map((part) => part.split('|').length)) : 1;
      const version = provider === 'microsoft' ? 'v1.0/' : '';
      const make = provider === 'microsoft' ? graph : google;
      const bodyFor = (who: RelayPerson) => (field: string) => bodyWith(field, field.includes('@') ? `https://graph.microsoft.com/v1.0/users${field.endsWith('bind') ? `('${who.microsoft}')` : `/${who.microsoft}`}` : field === 'items[].id' ? who.email : key(who));
      const devices = (whom: string) => (family.things ? { deviceIds: [/chromeos/.test(family.path) ? `${whom}-book` : `${whom}-pc`] } : {});
      const theirs = Object.assign(devices('member'), ...(family.required ? fields.slice(0, 1).map(bodyFor(other)) : []));
      const calls: Call[] = [];
      for (const place of places) {
        for (let word = 0; word < most; word++) {
          const path = `${version}${pathWith(place, word)}`;
          calls.push(make(`POST ${path}`, theirs));
          if (word > 0) continue;
          if (!family.required) calls.push(make(`DELETE ${path}`));
          if (family.path.endsWith('/**')) calls.push(make(`PATCH ${path}/x1`, theirs), make(`POST ${path}/x1/somethingNew`, theirs));
        }
      }
      for (const field of fields) for (let word = 0; word < most; word++) calls.push(make(`POST ${version}${pathWith(null, word)}`, bodyFor(people[whose])(field)));
      if (family.things) calls.push(make(`POST ${version}${pathWith(null, 0)}`, devices(whose)));
      return calls;
    }
    it.each<[RelayProvider, RelayFamily[]]>([['google', GOOGLE_FAMILIES], ['microsoft', GRAPH_FAMILIES]])('%s: every family that names a person or a thing of theirs', async (provider, families) => {
      for (const whose of ['owner', 'member'] as const) {
        const { google: gid, microsoft: mid, email } = people[whose];
        const id = provider === 'google' ? gid : mid;
        relay.vendors.instead.push({ when: new RegExp(`^GET [^?]*/held-by-${whose}(\\?|$)`), answer: { status: 200, data: { principalId: id, assignedTo: id, userId: id, email, roleMemberInfo: { id } } } });
      }
      const listed = families.filter((family) => !family.refused && !family.path.includes('{deleted}'));
      const calls = listed.map((family) => ({ family: family.path, owners: callsOf(provider, family, 'owner'), members: callsOf(provider, family, 'member') })).filter(({ owners }) => owners.length > 0);
      expect(calls.length).toBeGreaterThan(provider === 'google' ? 15 : 60);
      expect((await sendAll(calls.flatMap(({ owners }) => owners))).went).toEqual([]);
      expect((await sendAll(calls.flatMap(({ members }) => members))).kept).toEqual([]);
    });
  });
});

/**
 * Every family of Google Workspace and Microsoft Graph changes, and whom a
 * call to it names (middleware/relay-families.ts). The tables below are the
 * vendors' documented methods; one that has no line in the list fails here,
 * and so does a line that no method below uses.
 *
 * Google: the Directory, Data Transfer, Reports, Enterprise License Manager,
 * Gmail, Calendar, Drive and Groups Settings REST references
 * (developers.google.com/workspace/...). Microsoft: the Graph v1.0 REST
 * reference and its top-level names (learn.microsoft.com/graph/api/overview).
 */
import { describe, it, expect } from '@jest/globals';
import { FAMILIES, LEADS_TO_PEOPLE, NOT_LISTED, type RelayProvider } from '../middleware/relay-families.js';
import { readRelayed, type RelayReading } from '../middleware/relay-reading.js';

const REF = (id: string, set = 'directoryObjects') => ({ '@odata.id': `https://graph.microsoft.com/v1.0/${set}/${id}` });
const BIND = (id: string) => ({ '@odata.type': '#microsoft.graph.aadUserConversationMember', roles: ['owner'], 'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${id}')` });

/**
 * Whom a call names: the accounts, "me" for the account Google acts as,
 * "its owner" for something that is read first, or 'refused'.
 */
type Names = string[] | 'refused';
type Row = [call: string, names: Names, body?: unknown];

const DIR = 'admin/directory/v1';
const GOOGLE: Row[] = [
  // users
  [`POST ${DIR}/users`, [], { primaryEmail: 'new@corp.test' }],
  [`POST ${DIR}/users:createGuest`, [], { primaryGuestEmail: 'guest@else.test' }],
  [`POST ${DIR}/users/watch`, []],
  [`PUT ${DIR}/users/ana@corp.test`, ['ana@corp.test'], {}],
  [`PATCH ${DIR}/users/ana@corp.test`, ['ana@corp.test'], { suspended: true }],
  [`DELETE ${DIR}/users/ana@corp.test`, ['ana@corp.test']],
  [`POST ${DIR}/users/101/undelete`, ['101'], { orgUnitPath: '/' }],
  [`POST ${DIR}/users/ana@corp.test/makeAdmin`, ['ana@corp.test'], { status: true }],
  [`POST ${DIR}/users/ana@corp.test/signOut`, ['ana@corp.test']],
  [`POST ${DIR}/users/ana@corp.test/aliases`, ['ana@corp.test'], { alias: 'a@corp.test' }],
  [`POST ${DIR}/users/ana@corp.test/aliases/watch`, ['ana@corp.test']],
  [`DELETE ${DIR}/users/ana@corp.test/aliases/a@corp.test`, ['ana@corp.test']],
  [`PUT ${DIR}/users/ana@corp.test/photos/thumbnail`, ['ana@corp.test'], {}],
  [`DELETE ${DIR}/users/ana@corp.test/photos/thumbnail`, ['ana@corp.test']],
  [`POST ${DIR}/users/ana@corp.test/twoStepVerification/turnOff`, ['ana@corp.test']],
  [`GET ${DIR}/users/ana@corp.test/verificationCodes`, ['ana@corp.test']],
  [`POST ${DIR}/users/ana@corp.test/verificationCodes/generate`, ['ana@corp.test']],
  [`POST ${DIR}/users/ana@corp.test/verificationCodes/invalidate`, ['ana@corp.test']],
  [`GET ${DIR}/users/ana@corp.test/asps`, ['ana@corp.test']],
  [`GET ${DIR}/users/ana@corp.test/asps/7`, ['ana@corp.test']],
  [`DELETE ${DIR}/users/ana@corp.test/asps/7`, ['ana@corp.test']],
  [`GET ${DIR}/users/ana@corp.test/tokens`, ['ana@corp.test']],
  [`DELETE ${DIR}/users/ana@corp.test/tokens/client.apps.googleusercontent.com`, ['ana@corp.test']],
  [`GET ${DIR}/users/ana@corp.test/another`, ['ana@corp.test']],
  // groups and members
  [`POST ${DIR}/groups`, [], { email: 'team@corp.test' }],
  [`PUT ${DIR}/groups/team@corp.test`, [], {}],
  [`PATCH ${DIR}/groups/team@corp.test`, [], {}],
  [`DELETE ${DIR}/groups/team@corp.test`, []],
  [`POST ${DIR}/groups/team@corp.test/aliases`, [], { alias: 't@corp.test' }],
  [`DELETE ${DIR}/groups/team@corp.test/aliases/t@corp.test`, []],
  [`POST ${DIR}/groups/team@corp.test/members`, ['ana@corp.test'], { email: 'ana@corp.test', role: 'MEMBER' }],
  [`POST ${DIR}/groups/team@corp.test/members`, ['ana@corp.test', '102'], { email: 'ana@corp.test', id: '102' }],
  [`PUT ${DIR}/groups/team@corp.test/members/ana@corp.test`, ['ana@corp.test'], { role: 'OWNER' }],
  [`PATCH ${DIR}/groups/team@corp.test/members/ana@corp.test`, ['ana@corp.test', '102'], { id: '102' }],
  [`DELETE ${DIR}/groups/team@corp.test/members/ana@corp.test`, ['ana@corp.test']],
  // the customer
  [`PUT ${DIR}/customers/my_customer`, [], {}],
  [`PATCH ${DIR}/customers/my_customer`, [], {}],
  [`POST ${DIR}/customers/C01/chrome/printers`, [], {}],
  [`POST ${DIR}/customers/C01/chrome/printServers:batchDeletePrintServers`, [], {}],
  [`POST ${DIR}/customer/my_customer/orgunits`, [], {}],
  [`PUT ${DIR}/customer/my_customer/orgunits/Staff/Sales`, [], {}],
  [`DELETE ${DIR}/customer/my_customer/orgunits/Staff`, []],
  [`POST ${DIR}/customer/my_customer/schemas`, [], {}],
  [`POST ${DIR}/customer/my_customer/domains`, [], {}],
  [`DELETE ${DIR}/customer/my_customer/domainaliases/x.test`, []],
  [`POST ${DIR}/customer/my_customer/resources/calendars`, [], {}],
  [`PATCH ${DIR}/customer/my_customer/resources/buildings/hq`, [], {}],
  [`PATCH ${DIR}/customer/my_customer/devices/chromeos/d1`, ['its owner'], {}],
  [`POST ${DIR}/customer/my_customer/devices/chromeos/d1/action`, ['its owner'], {}],
  [`POST ${DIR}/customer/my_customer/devices/chromeos/d1:issueCommand`, ['its owner'], {}],
  [`POST ${DIR}/customer/my_customer/devices/chromeos/moveDevicesToOu`, ['its owner', 'its owner'], { deviceIds: ['d1', 'd2'] }],
  [`POST ${DIR}/customer/my_customer/devices/chromeos/moveDevicesToOu`, 'refused', {}],
  [`POST ${DIR}/customer/my_customer/devices/chromeos:batchChangeStatus`, ['its owner'], { deviceIds: ['d1'] }],
  [`POST ${DIR}/customer/my_customer/devices/mobile/m1/action`, ['its owner'], { action: 'admin_account_wipe' }],
  [`DELETE ${DIR}/customer/my_customer/devices/mobile/m1`, ['its owner']],
  [`POST ${DIR}/customer/my_customer/roles`, [], {}],
  [`DELETE ${DIR}/customer/my_customer/roles/9`, []],
  [`POST ${DIR}/customer/my_customer/roleassignments`, ['102'], { roleId: '9', assignedTo: '102', scopeType: 'CUSTOMER' }],
  [`DELETE ${DIR}/customer/my_customer/roleassignments/5`, ['its owner']],
  ['POST admin/directory_v1/channels/stop', [], {}],
  ['POST admin/reports_v1/channels/stop', [], {}],
  ['POST admin/reports/v1/activity/users/all/applications/login/watch', [], {}],
  // data transfer and licences
  ['POST admin/datatransfer/v1/transfers', ['102'], { oldOwnerUserId: '102', newOwnerUserId: '103' }],
  ['POST apps/licensing/v1/product/Google-Apps/sku/1/user', ['ana@corp.test'], { userId: 'ana@corp.test' }],
  ['PUT apps/licensing/v1/product/Google-Apps/sku/1/user/ana@corp.test', ['ana@corp.test'], {}],
  ['PATCH apps/licensing/v1/product/Google-Apps/sku/1/user/ana@corp.test', ['ana@corp.test', 'bo@corp.test'], { userId: 'bo@corp.test' }],
  ['DELETE apps/licensing/v1/product/Google-Apps/sku/1/user/ana@corp.test', ['ana@corp.test']],
  // mail
  ['GET gmail/v1/users/ana@corp.test/messages', ['ana@corp.test']],
  ['GET gmail/v1/users/me/settings/delegates', ['me']],
  ['PUT gmail/v1/users/me/settings/vacation', ['me'], {}],
  ['POST gmail/v1/users/ana@corp.test/settings/delegates', ['ana@corp.test'], { delegateEmail: 'bo@corp.test' }],
  ['POST gmail/v1/users/ME/messages/send', ['me'], { raw: '' }],
  ['POST upload/gmail/v1/users/ana@corp.test/messages/send', ['ana@corp.test']],
  ['PUT upload/gmail/v1/users/me/drafts/d1', ['me']],
  // calendars
  ['POST calendar/v3/calendars', [], {}],
  ['PATCH calendar/v3/calendars/ana@corp.test', ['ana@corp.test'], {}],
  ['POST calendar/v3/calendars/ana@corp.test/acl', ['ana@corp.test'], { role: 'reader' }],
  ['POST calendar/v3/calendars/primary/events', ['me'], {}],
  ['POST calendar/v3/calendars/primary/clear', ['me']],
  ['POST calendar/v3/users/me/calendarList', ['me'], { id: 'team@corp.test' }],
  ['POST calendar/v3/freeBusy', [], {}],
  ['POST calendar/v3/freeBusy', ['ana@corp.test', 'me', 'c_1@group.calendar.google.com'], { items: [{ id: 'ana@corp.test' }, { id: 'primary' }, { id: 'c_1@group.calendar.google.com' }] }],
  ['GET calendar/v3/colors', []],
  ['GET calendar/v3/calendars/ana@corp.test/events', ['ana@corp.test']],
  ['GET calendar/v3/users/me/settings', ['me']],
  ['POST calendar/v3/channels/stop', [], {}],
  // files
  ['POST drive/v3/files', [], {}],
  ['POST drive/v3/files/f1/permissions', ['its owner'], { emailAddress: 'bo@corp.test' }],
  ['DELETE drive/v2/files/f1', ['its owner']],
  ['POST drive/v3/files/f1/copy', ['its owner'], {}],
  ['DELETE drive/v3/files/trash', []],
  // group settings
  ['PATCH groups/v1/groups/team@corp.test', [], {}],
  ['PUT apps/groupssettings/v1/groups/team@corp.test', [], {}],
  // not passed on
  ['POST batch/admin/directory_v1', 'refused'],
  ['POST v1/matters/1/holds', 'refused', {}],
  ['POST v1/groups/1/memberships', 'refused', {}],
];

const GRAPH: Row[] = [
  // people
  ['POST users', [], { userPrincipalName: 'new@corp.test' }],
  ['POST users/validatePassword', [], { password: 'x' }],
  ['PATCH users/ana@corp.test', ['ana@corp.test'], { department: 'Sales' }],
  ['DELETE users/ana@corp.test', ['ana@corp.test']],
  ['POST users/ana@corp.test/assignLicense', ['ana@corp.test'], { addLicenses: [], removeLicenses: [] }],
  ['POST users/ana@corp.test/microsoft.graph.revokeSignInSessions', ['ana@corp.test']],
  ['POST users/ana@corp.test/changePassword', ['ana@corp.test'], {}],
  ['POST users/ana@corp.test/exportPersonalData', ['ana@corp.test'], {}],
  ['POST users/ana@corp.test/sendMail', ['ana@corp.test'], {}],
  ['PATCH users/ana@corp.test/mailboxSettings', ['ana@corp.test'], {}],
  ['POST users/ana@corp.test/mailFolders/inbox/messageRules', ['ana@corp.test'], {}],
  ['POST users/ana@corp.test/events', ['ana@corp.test'], {}],
  ['DELETE users/ana@corp.test/drive/root:/members/list.txt', ['ana@corp.test']],
  ['PUT users/ana@corp.test/photo/$value', ['ana@corp.test'], {}],
  ['PUT users/ana@corp.test/manager/$ref', ['ana@corp.test'], REF('b2')],
  ['DELETE users/ana@corp.test/manager/$ref', ['ana@corp.test']],
  ['POST users/ana@corp.test/sponsors/$ref', ['ana@corp.test'], REF('b2')],
  ['DELETE users/ana@corp.test/sponsors/b2/$ref', ['ana@corp.test']],
  ['POST users/ana@corp.test/appRoleAssignments', ['ana@corp.test', 'b2'], { principalId: 'b2', resourceId: 's1', appRoleId: 'r1' }],
  ['DELETE users/ana@corp.test/appRoleAssignments/as1', ['ana@corp.test']],
  ['GET users/ana@corp.test/authentication/methods', ['ana@corp.test']],
  ['POST users/ana@corp.test/authentication/temporaryAccessPassMethods', ['ana@corp.test'], {}],
  ['POST users/ana@corp.test/authentication/methods/m1/resetPassword', ['ana@corp.test'], {}],
  ['DELETE users/ana@corp.test/authentication/phoneMethods/p1', ['ana@corp.test']],
  ['GET users/ana@corp.test/oauth2PermissionGrants', ['ana@corp.test']],
  ['GET users/ana@corp.test/informationProtection/policy/labels', ['ana@corp.test']],
  // groups
  ['POST groups', [], { displayName: 'Team' }],
  ['POST groups/validateProperties', [], {}],
  ['PATCH groups/g1', [], { description: 'x' }],
  ['DELETE groups/g1', []],
  ['POST groups/g1/assignLicense', [], {}],
  ['POST groups/g1/renew', []],
  ['POST groups/g1/members/$ref', ['a1'], REF('a1')],
  ['POST groups/g1/members/$ref', ['a1'], REF('a1', 'users')],
  ['POST groups/g1/owners/$ref', ['a1'], REF('a1')],
  ['DELETE groups/g1/members/a1/$ref', ['a1']],
  ['DELETE groups/g1/owners/a1/$ref', ['a1']],
  ['DELETE groups/g1/members/a1', 'refused'],
  ['POST groups/g1/team/members', ['a1'], BIND('a1')],
  ['DELETE groups/g1/team/members/m1', ['its owner']],
  ['POST groups/g1/appRoleAssignments', ['g1'], { principalId: 'g1' }],
  ['PUT groups/g1/team', [], {}],
  // directory objects and roles
  ['POST directoryObjects/getByIds', [], { ids: [] }],
  ['PATCH directoryObjects/a1', ['its owner', 'a1'], {}],
  ['DELETE directoryObjects/a1', ['its owner', 'a1']],
  ['POST directoryObjects/a1/restore', ['a1'], {}],
  ['POST users/ana@corp.test/convertExternalToInternalMemberUser', ['ana@corp.test'], {}],
  ['POST directoryObjects/a1/checkMemberGroups', ['a1'], { groupIds: [] }],
  ['POST directoryRoles', [], { roleTemplateId: 'r' }],
  ['PATCH directoryRoles/r1', [], {}],
  ['POST directoryRoles/r1/members/$ref', ['a1'], REF('a1')],
  ["POST directoryRoles(roleTemplateId='r1')/members/$ref", ['a1'], REF('a1')],
  ['DELETE directoryRoles/roleTemplateId=r1/members/a1/$ref', ['a1']],
  ['POST directoryRoles/r1/scopedMembers', ['a1'], { administrativeUnitId: 'u', roleMemberInfo: { id: 'a1' } }],
  ['POST roleManagement/directory/roleAssignments', ['a1'], { principalId: 'a1', roleDefinitionId: 'r', directoryScopeId: '/' }],
  ['POST roleManagement/directory/roleEligibilityScheduleRequests', ['a1'], { principalId: 'a1' }],
  ['DELETE roleManagement/directory/roleAssignments/as1', ['its owner']],
  ['POST roleManagement/directory/roleDefinitions', [], {}],
  ['POST roleManagement/entitlementManagement/roleAssignments', 'refused', { principalId: 'a1' }],
  ['DELETE scopedRoleMemberships/s1', ['its owner']],
  // administrative units and deleted items
  ['POST directory/administrativeUnits', [], {}],
  ['PATCH directory/administrativeUnits/u1', [], {}],
  ['POST directory/administrativeUnits/u1/members/$ref', ['a1'], REF('a1')],
  ['DELETE directory/administrativeUnits/u1/members/a1/$ref', ['a1']],
  ['POST directory/administrativeUnits/u1/scopedRoleMembers', ['a1'], { roleId: 'r', roleMemberInfo: { id: 'a1' } }],
  ['DELETE directory/administrativeUnits/u1/scopedRoleMembers/s1', ['its owner']],
  ['POST directory/administrativeUnits/u1/extensions', [], {}],
  ['POST directory/deletedItems/a1/restore', ['a1']],
  ['DELETE directory/deletedItems/a1', ['a1']],
  ['POST directory/customSecurityAttributeDefinitions', [], {}],
  ['DELETE directory/publicKeyInfrastructure/x', 'refused'],
  // apps, devices and consent
  ['POST applications', [], {}],
  ['PATCH applications/x1', [], {}],
  ["PATCH applications(appId='x1')", [], {}],
  ['PATCH servicePrincipals/s1', [], {}],
  ['PATCH devices/d1', ['its owner'], {}],
  ["DELETE devices(deviceId='d1')", ['its owner']],
  ['GET directory/deviceLocalCredentials/d1', ['its owner']],
  ['GET informationProtection/bitlocker/recoveryKeys/k1', ['its owner']],
  ['POST applications/x1/addPassword', [], {}],
  ['POST servicePrincipals/s1/addPassword', [], {}],
  ['POST applications/x1/owners/$ref', ['a1'], REF('a1')],
  ['DELETE servicePrincipals/s1/owners/a1/$ref', ['a1']],
  ['POST devices/d1/registeredOwners/$ref', ['its owner', 'a1'], REF('a1')],
  ['DELETE devices/d1/registeredUsers/a1/$ref', ['its owner', 'a1']],
  ['POST devices/d1/extensions', ['its owner'], {}],
  ['POST servicePrincipals/s1/appRoleAssignedTo', ['a1'], { principalId: 'a1' }],
  ['DELETE servicePrincipals/s1/appRoleAssignedTo/as1', ['its owner']],
  ["DELETE servicePrincipals(appId='x1')/appRoleAssignments/as1", ['its owner']],
  ['POST oauth2PermissionGrants', ['a1'], { consentType: 'Principal', principalId: 'a1' }],
  ['POST oauth2PermissionGrants', [], { consentType: 'AllPrincipals', principalId: null }],
  ['PATCH oauth2PermissionGrants/gr1', ['its owner'], { scope: 'User.Read' }],
  ['DELETE oauth2PermissionGrants/gr1', ['its owner']],
  ['POST invitations', [], { invitedUserEmailAddress: 'guest@else.test' }],
  ['POST invitations', ['a1'], { invitedUserEmailAddress: 'guest@else.test', invitedUser: { id: 'a1' }, resetRedemption: true }],
  // Teams and chats
  ['POST teams', ['a1'], { displayName: 'T', members: [BIND('a1')] }],
  ['PATCH teams/t1', [], {}],
  ['POST teams/t1/archive', [], {}],
  ['POST teams/t1/members', ['a1'], BIND('a1')],
  ['POST teams/t1/members/add', ['a1', 'b2'], { values: [BIND('a1'), BIND('b2')] }],
  ['PATCH teams/t1/members/m1', ['its owner'], { roles: ['owner'] }],
  ['DELETE teams/t1/members/m1', ['its owner']],
  ['POST teams/t1/channels', ['a1'], { displayName: 'C', membershipType: 'private', members: [BIND('a1')] }],
  ['PATCH teams/t1/channels/c1', [], {}],
  ['POST teams/t1/channels/c1/members', ['a1'], BIND('a1')],
  ['DELETE teams/t1/channels/c1/members/m1', ['its owner']],
  ['POST teams/t1/channels/c1/messages', [], {}],
  ['PATCH teams/t1/primaryChannel', [], {}],
  ['POST teams/t1/primaryChannel/messages', [], {}],
  ['POST teams/t1/primaryChannel/members', ['a1'], BIND('a1')],
  ['DELETE teams/t1/primaryChannel/members/m1', ['its owner']],
  ['POST users/ana@corp.test/chats', ['ana@corp.test', 'a1'], { chatType: 'oneOnOne', members: [BIND('a1')] }],
  ['PATCH users/ana@corp.test/chats/c1', ['its owner', 'ana@corp.test'], {}],
  ['POST users/ana@corp.test/chats/c1/members', ['its owner', 'ana@corp.test', 'a1'], BIND('a1')],
  ['POST users/ana@corp.test/chats/c1/members/add', ['its owner', 'ana@corp.test', 'a1'], { values: [BIND('a1')] }],
  ['POST chats/c1/members/add', ['its owner', 'a1'], { values: [BIND('a1')] }],
  ['DELETE users/ana@corp.test/chats/c1/members/m1', ['its owner', 'ana@corp.test']],
  ['POST users/ana@corp.test/chats/c1/messages', ['its owner', 'ana@corp.test'], {}],
  ['POST users/ana@corp.test/chats/c1/installedApps', ['its owner', 'ana@corp.test'], {}],
  ['POST chats/c1/tabs', ['its owner'], {}],
  ['POST chats', ['a1', 'b2'], { chatType: 'oneOnOne', members: [BIND('a1'), BIND('b2')] }],
  ['PATCH chats/c1', ['its owner'], {}],
  ['POST chats/19:0a1b@thread.v2/members', ['its owner', 'a1'], BIND('a1')],
  ['DELETE chats/c1/members/m1', ['its owner']],
  ['POST chats/c1/messages', ['its owner'], {}],
  // notifications
  ['POST subscriptions', ['ana@corp.test'], { resource: "users/ana@corp.test/mailFolders('Inbox')/messages", changeType: 'created' }],
  ['POST subscriptions', ['ana@corp.test'], { resource: "/users('ana@corp.test')/events", changeType: 'created' }],
  ['POST subscriptions', [], { resource: 'groups', changeType: 'updated' }],
  ['POST subscriptions', [], { resource: 'users', changeType: 'updated' }],
  ['POST subscriptions', ['its owner'], { resource: '/drives/b!1/root', changeType: 'updated' }],
  ['PATCH subscriptions/s1', ['its owner'], {}],
  ['POST subscriptions', ['its owner', 'ana@corp.test'], { resource: 'users/ana@corp.test/drives/b!1/root', changeType: 'updated' }],
  ['POST subscriptions', ['its owner'], { resource: "chats('19:0a1b@thread.v2')/messages", changeType: 'created' }],
  ['PATCH planner/tasks/t1', ['its owner'], {}],
  ['POST users/ana@corp.test/managedDevices/executeAction', ['its owner', 'ana@corp.test'], { actionName: 'syncDevice', deviceIds: ['d1'] }],
  ['POST planner/tasks', ['its owner'], { planId: 'p1', title: 'x' }],
  ['DELETE planner/plans/p1', ['its owner']],
  ['POST users/ana@corp.test/calendar/getSchedule', ['ana@corp.test', 'bo@corp.test', 'room@corp.test'], { schedules: ['bo@corp.test', 'room@corp.test'] }],
  ['POST groups/g1/calendar/getSchedule', ['bo@corp.test'], { Schedules: ['bo@corp.test'] }],
  ['POST groups/g1/calendar/getSchedule', ['bo@corp.test', 'cy@corp.test', 'di@corp.test'], { schedules: ['SMTP:bo@corp.test', 'Cy <cy@corp.test>', ' <smtp:di@corp.test> '] }],
  // Files and sites
  ['PATCH drives/b!1/items/i1', ['its owner'], { name: 'x' }],
  ['POST drives/b!1/items/i1/copy', ['its owner', 'its owner'], { parentReference: { driveId: 'b!2', id: 'f' } }],
  ['POST users/ana@corp.test/drive/items/i1/copy', ['its owner', 'ana@corp.test'], { parentReference: { driveId: 'b!2', id: 'f' } }],
  ['PATCH groups/g1/drive/items/i1', ['its owner'], { parentReference: { path: '/drives/b!2/root:/Reports' } }],
  ['PATCH groups/g1/drive/items/i1', [], { parentReference: { path: '/drive/root:/Reports' } }],
  ['PATCH drives/b!1/items/i1', ['its owner'], { parentReference: { driveId: 'b!1', id: 'f' } }],
  ['PATCH drives/b!1/items/i1', 'refused', { parentReference: { path: '/users/bo@corp.test/drive/root:/x' } }],
  ['PUT drives/b!1/root:/Members/Drives/list.xlsx:/content', ['its owner'], {}],
  ['DELETE users/ana@corp.test/drives/b!1/items/i1', ['its owner', 'ana@corp.test']],
  ['PUT users/ana@corp.test/drive/root:/Owners/list.xlsx:/content', ['ana@corp.test'], {}],
  ['POST groups/g1/drives/b!1/items/i1/invite', ['its owner'], {}],
  ['POST groups/g1/drive/root/children', [], {}],
  ['POST groups/g1/sites/root/lists', ['its owner'], {}],
  ['POST sites', [], {}],
  ['POST sites/h,1,2/lists/l1/items', ['its owner'], {}],
  ['PUT sites/h,1,2/drive/root:/Sites/list.xlsx:/content', ['its owner'], {}],
  ['PATCH sites/h,1,2/drives/b!1/items/i1', ['its owner', 'its owner'], {}],
  ['POST sites/h,1,2/sites/h,1,3/lists', 'refused', {}],
  ["POST sites/root/getByPath(path='x')/lists", 'refused', {}],
  ['POST sites/corp.example:/sites/sales:/lists', 'refused', {}],
  ['POST sites/corp.example:/teams/sales:/lists', 'refused', {}],
  ['POST admin/exchange/mailboxes/m1/exportItems', 'refused', {}],
  ['PATCH admin/sharepoint/settings', [], {}],
  ['POST shares/u!1/permission/grant', 'refused', {}],
  // Intune
  ['POST deviceManagement/managedDevices/d1/wipe', ['its owner'], {}],
  ['POST deviceManagement/managedDevices/executeAction', ['its owner', 'its owner'], { actionName: 'syncDevice', deviceIds: ['d1', 'd2'] }],
  ['POST deviceManagement/managedDevices/executeAction', 'refused', { actionName: 'syncDevice' }],
  ['POST deviceManagement/managedDevices/moveDevicesToOU', 'refused', {}],
  ['GET deviceManagement/managedDevices/d1/getFileVaultKey', ['its owner']],
  ['POST deviceManagement/deviceConfigurations', [], {}],
  ['POST deviceManagement/roleAssignments', 'refused', {}],
  ['POST $batch', 'refused', { requests: [] }],
];

/** Graph's other top-level names: whether a change there goes on, naming nobody. */
const GRAPH_TOP_LEVEL: Record<string, 'goes on' | 'refused'> = {
  me: 'goes on', contacts: 'goes on', contracts: 'goes on', organization: 'goes on', domains: 'goes on', subscribedSkus: 'goes on',
  schemaExtensions: 'goes on', groupSettings: 'goes on', groupSettingTemplates: 'goes on', groupLifecyclePolicies: 'goes on',
  drives: 'goes on', sites: 'goes on', shares: 'refused', places: 'goes on', planner: 'goes on', search: 'goes on', external: 'goes on',
  connections: 'goes on', storage: 'goes on', termStore: 'goes on',
  appCatalogs: 'goes on', deviceAppManagement: 'goes on', admin: 'goes on', print: 'goes on', policies: 'goes on', identityProviders: 'goes on',
  authenticationMethodsPolicy: 'goes on', certificateBasedAuthConfiguration: 'goes on', teamsTemplates: 'goes on',
  education: 'refused', identity: 'refused', identityGovernance: 'refused', identityProtection: 'refused', security: 'refused',
  compliance: 'refused', privacy: 'refused', agreements: 'refused', agreementAcceptances: 'refused', auditLogs: 'refused', reports: 'refused',
  communications: 'refused', solutions: 'refused', tenantRelationships: 'refused', informationProtection: 'refused', permissionGrants: 'refused',
  teamwork: 'refused', employeeExperience: 'refused', directoryRoleTemplates: 'refused', dataPolicyOperations: 'refused',
};

function reading(provider: RelayProvider, call: string, body?: unknown): RelayReading {
  const [method, path] = call.split(' ') as [string, string];
  const read = readRelayed({ provider, method, path: provider === 'microsoft' ? `v1.0/${path}` : path, body });
  if (read.ok === false) throw new Error(`${call}: ${read.message}`);
  return read;
}
const namesOf = (r: RelayReading): Names =>
  r.refused ? 'refused' : [...(r.things.map(() => 'its owner')), ...r.accounts.map((a) => a.key ?? 'me')];

describe.each([['google', GOOGLE], ['microsoft', GRAPH]] as const)('%s: whom a documented call names', (provider, rows) => {
  it.each(rows.map(([call, names, body]) => ({ call, names, body })))('$call', ({ call, names, body }) => {
    const r = reading(provider, call, body);
    expect(r.refused).not.toBe(NOT_LISTED);
    expect(r.family).not.toBeNull();
    expect(namesOf(r)).toEqual(names);
  });

  it('every line of the list is used by a call here', () => {
    const used = new Set(rows.map(([call, , body]) => reading(provider, call, body).family));
    if (provider === 'microsoft') for (const name of Object.keys(GRAPH_TOP_LEVEL)) used.add(reading(provider, `POST ${name}/x`).family);
    expect(FAMILIES[provider].filter((f) => !used.has(f)).map((f) => f.path)).toEqual([]);
  });

  it('a path that is on no line is not changed, and can be read', () => {
    const path = provider === 'google' ? 'admin/directory/v2/things/x' : 'things/x';
    expect(reading(provider, `POST ${path}`, {}).refused).toBe(NOT_LISTED);
    expect(reading(provider, `GET ${path}`).refused).toBeNull();
  });
});

it('Google: the address the relay rules are asked about is the one the caller wrote, to the letter', () => {
  const changed = GOOGLE.map(([call, , body]) => [call.split(' ')[1], reading('google', call, body).path]).filter(([wrote, read]) => wrote !== read);
  expect(changed).toEqual([]);
  // Another spelling of the first word is on no line, so a change that has it is not passed on.
  for (const [call] of GOOGLE.filter(([, names]) => names !== 'refused')) {
    const [method, path] = call.split(' ') as [string, string];
    const read = readRelayed({ provider: 'google', method, path: path[0]!.toUpperCase() + path.slice(1) });
    expect([call, read.ok && (method === 'GET' || read.refused === null) && read.family !== null]).toEqual([call, false]);
  }
});

describe('microsoft: the other top-level names', () => {
  it.each(Object.entries(GRAPH_TOP_LEVEL))('%s: a change %s', (name, outcome) => {
    const r = reading('microsoft', `POST ${name}/x`, {});
    expect(r.family).not.toBeNull();
    expect(r.refused === null ? 'goes on' : 'refused').toBe(outcome);
    expect(r.accounts).toEqual([]);
    expect(reading('microsoft', `GET ${name}/x`).refused).toBeNull();
  });
  it.each([...LEADS_TO_PEOPLE])('a change past "%s" is not passed on', (step) => {
    expect(reading('microsoft', `PATCH drives/d1/items/i1/${step}/x`, {}).refused).toBe(NOT_LISTED);
    expect(reading('microsoft', `GET drives/d1/items/i1/${step}/x`).refused).toBeNull();
  });
});

/**
 * The Google Workspace and Microsoft Graph calls the relays pass on, and whom
 * each one names. relay-reading.ts reads a request against this list, and the
 * target rule (lib/account-guard.ts) is asked about the accounts it finds.
 *
 * A change (POST, PUT, PATCH, DELETE) goes on only when its path is on the
 * list; a read of a path that is not on it goes on as it came. To add a
 * family, add its line here: relay-families.test.ts holds the families both
 * vendors document and fails for one that has no line.
 *
 * A path is written as the vendor documents it. In it:
 *   {user}      an account the call is about
 *   {member}    an account, or something else (a group, a device), named as a
 *               member, owner or similar
 *   {deleted}   an account deleted at Microsoft that can still be restored
 *   {calendar}  a calendar; a person's own has their address as its id
 *   {entity}    something that belongs to people: it is read first, to see
 *               whose it is (Belongs, below)
 *   {group}     a group
 *   {any}       anything else, naming nobody
 *   a|b         one of these words
 *   **          whatever follows (possibly nothing)
 */
export type RelayProvider = 'google' | 'microsoft';

/** What a vendor answered for something that belongs to people. */
type Read = Record<string, any>;

/** How to tell whose something is. Helios reads it from the vendor and looks here. */
export interface Belongs {
  /** What is read, where that is not the thing itself: made from its address and its id. */
  at?: (address: string, id: string) => string;
  query?: Record<string, string>;
  /** The fields that name accounts (`[]` for a list), or a function when it takes more; `undefined`: the answer does not say. */
  holds?: string[] | ((read: Read) => string[] | undefined);
  /**
   * Where some belong to nobody: whether this one does, from what was read.
   * `undefined` when that does not say.
   */
  nobodys?: (read: Read) => boolean | undefined;
  /** Where the answer leads to what says whose it is: that, to be read next. */
  next?: (read: Read) => { path: string; of: Belongs } | undefined;
  /** Where to look when the vendor does not have it there. */
  elsewhere?: { path: string; of: Belongs };
  /** Said when it is not known whose it is: then only an owner may. Without it such a thing is nobody's. */
  ownersOnly?: string;
}

export interface RelayFamily extends Belongs {
  path: string;
  /**
   * Where the body names an account: field names with a dot between levels and
   * `[]` for a list. `@id` is Graph's reference to an object. Letter case and
   * underscores do not matter in the body.
   */
  body?: string[];
  /** The body fields in `body` that must be there. */
  required?: true;
  /** The account itself: deleting it, or turning it off in the body, takes its access away. */
  itself?: true;
  /** Reading this shows a person's codes, passwords or grants: it is held to the rule like a change. */
  secret?: true;
  /** Reads name the person too (someone's mailbox). */
  reads?: true;
  /** Google acts as the account the token is for: that account is named as well. */
  asSubject?: true;
  /** The vendor not having the account is expected (it is being restored). */
  mayBeGone?: true;
  /** The body field with the ids of the things a call is about, each one an {entity}. */
  things?: string;
  /**
   * The body fields that set the account's own address, and what each one
   * holds: the address it signs in with, its main address, or a list or an
   * invitation that has one of them (relay-reading.ts, namesSet).
   */
  names?: Record<string, 'sign_in' | 'main' | 'emails' | 'identities' | 'invited'>;
  /** Changes are not passed on, and what to do instead. */
  refused?: string;
}

const DIRECTORY = 'admin/directory/v1';
const CUSTOMER = `${DIRECTORY}/customer/{any}`;

/**
 * A OneDrive is its owner's; a document library is a site's. Microsoft says
 * which in driveType.
 */
export const OF_A_DRIVE: Belongs = {
  holds: ['owner.user.id', 'owner.user.email'],
  nobodys: (drive) => (typeof drive['driveType'] === 'string' ? drive['driveType'] === 'documentLibrary' : undefined),
};
const driveAt = (id: unknown) => (typeof id === 'string' && id ? { path: `v1.0/drives/${encodeURIComponent(id)}`, of: OF_A_DRIVE } : undefined);
/** The site behind someone's OneDrive is theirs (isPersonalSite; its address is beneath /personal/): its drive says whose. */
export const OF_A_SITE: Belongs = {
  nobodys: (site) => {
    if (site['isPersonalSite'] === true) return false;
    const at = typeof site['webUrl'] === 'string' && URL.canParse(site['webUrl']) ? new URL(site['webUrl']) : null;
    return at ? !/^\/personal\//i.test(at.pathname) : undefined;
  },
  next: (site) => (typeof site['id'] === 'string' ? { path: `v1.0/sites/${encodeURIComponent(site['id'])}/drive`, of: { holds: OF_A_DRIVE.holds } } : undefined),
};

/** A sharing link: the file it leads to says which drive it is in. */
export const OF_A_SHARE: Belongs = {
  at: (link) => `${link}/driveItem`,
  next: (item) => driveAt(item['parentReference']?.driveId),
  ownersOnly: 'This sharing link does not say whose file it is, so only an owner can use it. Use /drives/{id}/items/{id}.',
};
/** The people in a chat. */
const OF_A_CHAT: Belongs = {
  at: (_chat, id) => `v1.0/chats/${encodeURIComponent(id)}/members`,
  holds: ['value[].userId'],
  ownersOnly: 'Microsoft does not say who is in this chat, so only an owner can use it.',
};
/** A device in Microsoft Entra: the people it is registered to. */
const OF_A_DEVICE: Belongs = { at: (device) => `${device}/registeredOwners`, holds: ['value[].id'] };
/** A directory object can be a device. A person is judged by the id itself. */
export const OF_AN_OBJECT: Belongs = {
  nobodys: (object) => (typeof object['@odata.type'] === 'string' ? !/\.device$/i.test(object['@odata.type']) : undefined),
  next: (object) => (object['id'] ? { path: `v1.0/devices/${encodeURIComponent(String(object['id']))}/registeredOwners`, of: { holds: ['value[].id'] } } : undefined),
};
/** A plan in Planner: a group's, or someone's own. */
export const OF_A_PLAN: Belongs = {
  nobodys: (plan) => (plan['container']?.type === 'group' ? true : undefined),
  holds: (plan) => (plan['container']?.type === 'user' ? [String(plan['container'].containerId)] : undefined),
  ownersOnly: 'Microsoft does not say whose plan this is, so only an owner can use it.',
};
const OF_A_TASK: Belongs = {
  next: (task) => (task['planId'] ? { path: `v1.0/planner/plans/${encodeURIComponent(String(task['planId']))}`, of: OF_A_PLAN } : undefined),
  ownersOnly: OF_A_PLAN.ownersOnly!,
};
const WHOSE_DEVICE = 'Microsoft does not say whose device this is, so only an owner can read this.';
const ofDevice = (deviceId: unknown) => ({
  path: `v1.0/devices(deviceId='${encodeURIComponent(String(deviceId ?? '').replace(/'/g, "''"))}')/registeredOwners`, of: { holds: ['value[].id'] },
});
/** A Chromebook: the person an administrator noted for it, or the one who used it last. */
const OF_A_CHROMEBOOK: Belongs = {
  query: { projection: 'FULL' },
  holds: (device) => {
    if (!device['deviceId']) return undefined;
    const noted = String(device['annotatedUser'] ?? '').trim();
    const latest = Array.isArray(device['recentUsers']) ? device['recentUsers'].find((user) => user?.email)?.email : undefined;
    return /^[^\s@]+@[^\s@]+$/.test(noted) ? [noted] : latest ? [String(latest)] : [];
  },
};
/** A shared drive is nobody's own. An administrator of the workspace can look at each of them. */
export const OF_A_SHARED_DRIVE: Belongs = { query: { useDomainAdminAccess: 'true', fields: 'id' }, nobodys: (drive) => (drive['id'] ? true : undefined) };
/** A file in Google Drive: in a shared drive, or its owner's. As an administrator, a call can give a shared drive's id for the file's. */
export const ofAFile = (id: string, asAdministrator: boolean): Belongs => ({
  at: () => `drive/v3/files/${encodeURIComponent(id)}`,
  query: { supportsAllDrives: 'true', fields: 'id,driveId,owners(emailAddress)' },
  nobodys: (file) => !!file['driveId'],
  holds: ['owners[].emailAddress'],
  ...(asAdministrator ? { elsewhere: { path: `drive/v3/drives/${encodeURIComponent(id)}`, of: OF_A_SHARED_DRIVE } } : {}),
});
const OF_AN_INTUNE_DEVICE: Belongs = { holds: ['userId', 'userPrincipalName'] };

/** Said for a change whose path is not on the list. */
export const NOT_LISTED = 'The relay does not pass on this change, because it cannot tell whose account it is for. Check the path against the vendor\'s reference.';

export const GOOGLE_FAMILIES: RelayFamily[] = [
  // Directory: people
  { path: `${DIRECTORY}/users` },
  { path: `${DIRECTORY}/users:createGuest` },
  { path: `${DIRECTORY}/users/watch` },
  { path: `${DIRECTORY}/users/{user}`, body: ['id'], itself: true, names: { primaryEmail: 'sign_in', emails: 'emails' } },
  { path: `${DIRECTORY}/users/{user}/undelete`, mayBeGone: true },
  { path: `${DIRECTORY}/users/{user}/verificationCodes|asps|tokens/**`, secret: true },
  { path: `${DIRECTORY}/users/{user}/aliases|photos|makeAdmin|signOut|twoStepVerification/**` },
  { path: `${DIRECTORY}/users/{user}/**`, secret: true, refused: NOT_LISTED },
  // Directory: groups
  { path: `${DIRECTORY}/groups` },
  { path: `${DIRECTORY}/groups/{group}` },
  { path: `${DIRECTORY}/groups/{group}/aliases/**` },
  { path: `${DIRECTORY}/groups/{group}/members`, body: ['email', 'id'] },
  { path: `${DIRECTORY}/groups/{group}/members/{member}`, body: ['email', 'id'] },
  // Directory: the customer
  { path: `${DIRECTORY}/customers/{any}` },
  { path: `${DIRECTORY}/customers/{any}/chrome/**` },
  { path: `${CUSTOMER}/orgunits|schemas|domains|domainaliases|resources|chrome/**` },
  { path: `${CUSTOMER}/devices/chromeos/moveDevicesToOu`, things: 'deviceIds[]', ...OF_A_CHROMEBOOK },
  { path: `${CUSTOMER}/devices/chromeos:batchChangeStatus`, things: 'deviceIds[]', ...OF_A_CHROMEBOOK },
  { path: `${CUSTOMER}/devices/chromeos/{entity}/**`, ...OF_A_CHROMEBOOK },
  { path: `${CUSTOMER}/devices/mobile/{entity}/**`, holds: ['email'] },
  { path: `${CUSTOMER}/roles/**` },
  { path: `${CUSTOMER}/roleassignments`, body: ['assignedTo'], required: true },
  { path: `${CUSTOMER}/roleassignments/{entity}`, body: ['assignedTo'], holds: ['assignedTo'] },
  { path: 'admin/directory_v1/channels/stop' },
  { path: 'admin/reports_v1/channels/stop' },
  { path: 'admin/reports/v1/activity/users/{any}/applications/{any}/watch' },
  // Data transfer: the account the files leave. Whoever receives them is given something, as in Helios's own transfer.
  { path: 'admin/datatransfer/v1/transfers', body: ['oldOwnerUserId'], required: true },
  // Licences: an account is named by its primary address only
  { path: 'apps/licensing/v1/product/{any}/sku/{any}/user', body: ['userId'], required: true },
  { path: 'apps/licensing/v1/product/{any}/sku/{any}/user/{user}', body: ['userId'] },
  // Mail, calendars and files
  { path: 'gmail/v1/users/{user}/**', reads: true, asSubject: true },
  { path: 'upload/gmail/v1/users/{user}/messages|drafts/**', asSubject: true },
  { path: 'calendar/v3/calendars', asSubject: true },
  { path: 'calendar/v3/calendars/{calendar}/**', reads: true, asSubject: true },
  { path: 'calendar/v3/users/{user}/**', asSubject: true },
  { path: 'calendar/v3/colors' },
  { path: 'calendar/v3/freeBusy', body: ['items[].id'] }, // a read, though it is a POST
  { path: 'calendar/v3/channels/stop', asSubject: true },
  { path: 'drive/v2|v3/**', asSubject: true },
  // Group settings, in both spellings the relay has been called with
  { path: 'groups/v1/groups/{group}' },
  { path: 'apps/groupssettings/v1/groups/{group}' },
  // Not passed on
  { path: 'batch/**', refused: 'A batch is not passed on. Send each call on its own.' },
  { path: 'v1/matters/**', refused: 'Vault is not changed through the relay. Use legal holds in Helios.' },
  { path: 'v1/policies|groups|devices|customers/**', refused: 'Cloud Identity is not changed through the relay.' },
];

/** What a user has of their own in Graph. */
const OF_A_USER = [
  // Actions on the account
  'assignLicense', 'reprocessLicenseAssignment', 'changePassword', 'revokeSignInSessions', 'invalidateAllRefreshTokens', 'retryServiceProvisioning',
  'exportPersonalData', 'wipeManagedAppRegistrationsByDeviceTag', 'removeAllDevicesFromManagement',
  'getMemberGroups', 'getMemberObjects', 'checkMemberGroups', 'checkMemberObjects',
  // Mail and calendars
  'sendMail', 'getMailTips', 'findMeetingTimes', 'translateExchangeIds', 'mailboxSettings', 'messages', 'mailFolders', 'inferenceClassification', 'outlook',
  'calendar', 'calendars', 'calendarGroups', 'calendarView', 'events', 'contacts', 'contactFolders',
  // Files, tasks, meetings and settings
  'drive', 'drives', 'onenote', 'todo', 'planner', 'onlineMeetings', 'presence', 'teamwork', 'settings', 'employeeExperience', 'activities',
  'profile', 'followedSites', 'photo', 'photos', 'extensions', 'onPremisesSyncBehavior', 'managedAppRegistrations', 'managedDevices', 'licenseDetails',
].join('|');

/** What a group has of its own in Graph. */
const OF_A_GROUP = [
  'assignLicense', 'renew', 'restore', 'retryServiceProvisioning', 'validateProperties', 'checkGrantedPermissionsForApp',
  'getMemberGroups', 'getMemberObjects', 'checkMemberGroups', 'checkMemberObjects',
  'addFavorite', 'removeFavorite', 'subscribeByMail', 'unsubscribeByMail', 'resetUnseenCount', 'acceptedSenders', 'rejectedSenders',
  'photo', 'photos', 'extensions', 'settings', 'groupLifecyclePolicies', 'permissionGrants', 'onPremisesSyncBehavior',
  'conversations', 'threads', 'calendar', 'calendarView', 'events', 'drive', 'drives', 'sites', 'onenote', 'planner', 'team',
].join('|');

/** An account's addresses in Graph. proxyAddresses is not one to set: Graph only reads it. */
const NAMES: RelayFamily['names'] = { userPrincipalName: 'sign_in', mail: 'main', identities: 'identities' }; // vocabulary-allow: Microsoft Graph user fields

const IN_ENTRA = 'Change this in the Microsoft Entra admin center.';

/** Written without the version (v1.0 or beta), which comes first. */
export const GRAPH_FAMILIES: RelayFamily[] = [
  // People
  { path: 'users' },
  { path: 'users/validateProperties|validatePassword' },
  { path: 'users/{user}', body: ['id'], itself: true, names: NAMES },
  { path: 'users/{user}/convertExternalToInternalMemberUser', names: NAMES },
  { path: 'users/{user}/chats', body: ['members[].user@bind'], required: true },
  { path: 'users/{user}/chats/{any}' },
  { path: 'users/{user}/chats/{any}/members', body: ['user@bind'], required: true },
  { path: 'users/{user}/chats/{any}/members/add|remove', body: ['values[].user@bind'], required: true },
  { path: 'users/{user}/chats/{any}/members/{any}' },
  { path: 'users/{user}/chats/{any}/messages|pinnedMessages|tabs|installedApps|sendActivityNotification/**' },
  { path: 'users/{user}/managedDevices/executeAction', things: 'deviceIds[]', ...OF_AN_INTUNE_DEVICE },
  { path: `users/{user}/${OF_A_USER}/**` },
  { path: 'users/{user}/manager|sponsors/$ref' },
  { path: 'users/{user}/sponsors/{any}/$ref' },
  { path: 'users/{user}/appRoleAssignments', body: ['principalId'] },
  { path: 'users/{user}/appRoleAssignments/{any}' },
  { path: 'users/{user}/authentication/**', secret: true },
  { path: 'users/{user}/informationProtection/**', secret: true },
  { path: 'users/{user}/oauth2PermissionGrants/**', secret: true },
  // Groups
  { path: 'groups' },
  { path: 'groups/validateProperties' },
  { path: 'groups/{group}' },
  { path: 'groups/{group}/members|owners/$ref', body: ['@id'], required: true },
  { path: 'groups/{group}/members|owners/{member}/$ref' },
  { path: 'groups/{group}/members|owners/{any}', refused: 'Remove someone from a group with DELETE /groups/{id}/members/{memberId}/$ref. Delete an account with DELETE /users/{id}.' },
  { path: 'groups/{group}/team/members', body: ['user@bind'], required: true },
  { path: 'groups/{group}/team/members/{entity}', holds: ['userId', 'email'] },
  { path: 'groups/{group}/appRoleAssignments/**', body: ['principalId'] },
  { path: `groups/{group}/${OF_A_GROUP}/**` },
  // Directory objects, whatever their kind
  { path: 'directoryObjects/getByIds|validateProperties|getAvailableExtensionProperties' },
  { path: 'directoryObjects/{member}', itself: true, names: NAMES },
  { path: 'directoryObjects/{member}/getMemberGroups|getMemberObjects|checkMemberGroups|checkMemberObjects' },
  { path: 'directoryObjects/{deleted}/restore', names: { newUserPrincipalName: 'sign_in' } },
  // Roles
  { path: 'directoryRoles' },
  { path: 'directoryRoles/{any}' },
  { path: 'directoryRoles/{any}/members/$ref', body: ['@id'], required: true },
  { path: 'directoryRoles/{any}/members/{member}/$ref' },
  { path: 'directoryRoles/{any}/scopedMembers', body: ['roleMemberInfo.id'], required: true },
  { path: 'roleManagement/directory/roleAssignments|roleAssignmentScheduleRequests|roleEligibilityScheduleRequests', body: ['principalId'], required: true },
  { path: 'roleManagement/directory/roleAssignments/{entity}', body: ['principalId'], holds: ['principalId'] },
  { path: 'roleManagement/directory/roleDefinitions/**' },
  { path: 'roleManagement/**', refused: IN_ENTRA },
  { path: 'scopedRoleMemberships/{entity}', holds: ['roleMemberInfo.id'] },
  // Administrative units and deleted items
  { path: 'directory/administrativeUnits' },
  { path: 'directory/administrativeUnits/{any}' },
  { path: 'directory/administrativeUnits/{any}/members/$ref', body: ['@id'], required: true },
  { path: 'directory/administrativeUnits/{any}/members/{member}/$ref' },
  { path: 'directory/administrativeUnits/{any}/scopedRoleMembers', body: ['roleMemberInfo.id'], required: true },
  { path: 'directory/administrativeUnits/{any}/scopedRoleMembers/{entity}', holds: ['roleMemberInfo.id'] },
  { path: 'directory/administrativeUnits/{any}/extensions/**' },
  { path: 'directory/deletedItems/{deleted}' },
  { path: 'directory/deletedItems/{deleted}/restore', names: { newUserPrincipalName: 'sign_in' } },
  { path: 'directory/customSecurityAttributeDefinitions|attributeSets|onPremisesSynchronization/**' },
  { path: 'directory/**', refused: IN_ENTRA },
  // Apps, devices and consent
  { path: 'applications|servicePrincipals|devices' },
  { path: 'applications|servicePrincipals/{any}' },
  { path: 'devices/{any}' },
  { path: 'applications|servicePrincipals/{any}/owners/$ref', body: ['@id'], required: true },
  { path: 'applications|servicePrincipals/{any}/owners/{member}/$ref' },
  { path: 'devices/{any}/registeredOwners|registeredUsers/$ref', body: ['@id'], required: true },
  { path: 'devices/{any}/registeredOwners|registeredUsers/{member}/$ref' },
  { path: 'devices/{any}/extensions/**' },
  { path: 'servicePrincipals/{any}/appRoleAssignedTo|appRoleAssignments', body: ['principalId'], required: true },
  { path: 'servicePrincipals/{any}/appRoleAssignedTo|appRoleAssignments/{entity}', body: ['principalId'], holds: ['principalId'] },
  { path: 'applications/{any}/addPassword|removePassword|addKey|removeKey|extensionProperties|federatedIdentityCredentials|logo|restore|setVerifiedPublisher|unsetVerifiedPublisher/**' },
  { path: 'servicePrincipals/{any}/addPassword|removePassword|addKey|removeKey|addTokenSigningCertificate|claimsMappingPolicies|tokenIssuancePolicies|tokenLifetimePolicies|homeRealmDiscoveryPolicies|delegatedPermissionClassifications/**' },
  { path: 'oauth2PermissionGrants', body: ['principalId'] },
  // One for everybody (AllPrincipals) names nobody.
  { path: 'oauth2PermissionGrants/{entity}', body: ['principalId'], holds: ['principalId'] },
  // Inviting someone again can change the address they sign in with.
  { path: 'invitations', body: ['invitedUser.id'], names: { invitedUserEmailAddress: 'invited' } },
  // Teams and chats
  { path: 'teams', body: ['members[].user@bind'] },
  { path: 'teams/{any}' },
  { path: 'teams/{any}/members', body: ['user@bind'], required: true },
  { path: 'teams/{any}/members/add|remove', body: ['values[].user@bind'], required: true },
  { path: 'teams/{any}/members/{entity}', holds: ['userId', 'email'] },
  { path: 'teams/{any}/channels', body: ['members[].user@bind'] },
  { path: 'teams/{any}/channels/{any}' },
  { path: 'teams/{any}/channels/{any}/members', body: ['user@bind'], required: true },
  { path: 'teams/{any}/channels/{any}/members/{entity}', holds: ['userId', 'email'] },
  { path: 'teams/{any}/channels/{any}/messages|tabs|provisionEmail|removeEmail|archive|unarchive/**' },
  { path: 'teams/{any}/primaryChannel' },
  { path: 'teams/{any}/primaryChannel/members', body: ['user@bind'], required: true },
  { path: 'teams/{any}/primaryChannel/members/{entity}', holds: ['userId', 'email'] },
  { path: 'teams/{any}/primaryChannel/messages|tabs|provisionEmail|removeEmail|archive|unarchive/**' },
  { path: 'teams/{any}/archive|unarchive|clone|completeMigration|schedule|tags|installedApps|photo|sendActivityNotification|operations/**' },
  { path: 'chats', body: ['members[].user@bind'], required: true },
  { path: 'chats/{any}' },
  { path: 'chats/{any}/members', body: ['user@bind'], required: true },
  { path: 'chats/{any}/members/add|remove', body: ['values[].user@bind'], required: true },
  { path: 'chats/{any}/members/{any}' },
  { path: 'chats/{any}/messages|pinnedMessages|tabs|installedApps|sendActivityNotification/**' },
  // Notifications about someone's data
  { path: 'subscriptions', body: ['resource'], required: true },
  { path: 'subscriptions/{any}/**' },
  // Devices in Intune
  { path: 'deviceManagement/managedDevices/executeAction', things: 'deviceIds[]', ...OF_AN_INTUNE_DEVICE },
  { path: 'deviceManagement/managedDevices/bulkReprovisionCloudPc|bulkRestoreCloudPc|bulkSetCloudPcReviewStatus|moveDevicesToOU', refused: 'Change this in the Microsoft Intune admin center.' },
  { path: 'deviceManagement/managedDevices/{any}/**' },
  { path: 'deviceManagement/deviceConfigurations|deviceCompliancePolicies|deviceCategories|configurationPolicies|deviceManagementScripts/**' },
  { path: 'deviceManagement/**', refused: 'Change this in the Microsoft Intune admin center.' },
  // Files and sites
  { path: 'drives/{any}/**' },
  { path: 'sites' },
  { path: 'sites/{any}/**' },
  { path: 'shares/**', refused: 'A sharing link does not say whose file it is. Use /drives/{id}/items/{id}; reading /shares/{id}/driveItem gives both.' },
  { path: 'admin/exchange/**', refused: 'A mailbox id does not say whose it is. Use /users/{id}/messages or /users/{id}/mailFolders.' },
  // Naming nobody
  { path: 'me/**' },
  { path: 'contacts|contracts|organization|domains|subscribedSkus|schemaExtensions|groupSettings|groupSettingTemplates|groupLifecyclePolicies/**' },
  { path: 'places|planner|search|external|connections|storage|termStore/**' },
  { path: 'appCatalogs|deviceAppManagement|admin|print|policies|identityProviders|authenticationMethodsPolicy|certificateBasedAuthConfiguration|teamsTemplates/**' },
  // Not passed on
  { path: '$batch', refused: 'Microsoft Graph $batch is not passed on. Send each call on its own.' },
  { path: 'education|identity|identityGovernance|identityProtection|security|compliance|privacy|agreements|agreementAcceptances|auditLogs|reports|communications|solutions|tenantRelationships|informationProtection|permissionGrants|teamwork|employeeExperience|directoryRoleTemplates|dataPolicyOperations/**',
    refused: 'The Microsoft Graph relay does not pass on changes here. Use the Microsoft admin centers.' },
];

export const FAMILIES: Record<RelayProvider, RelayFamily[]> = { google: GOOGLE_FAMILIES, microsoft: GRAPH_FAMILIES };

/**
 * In Graph, steps from one object to the people it belongs to. After them a
 * path is about someone else, so a change does not go through one unless a
 * line above says so.
 */
export const LEADS_TO_PEOPLE = new Set([
  'createdbyuser', 'lastmodifiedbyuser', 'manager', 'directreports', 'transitivereports', 'sponsors', 'memberof', 'transitivememberof',
  'members', 'transitivemembers', 'owners', 'ownedobjects', 'createdobjects', 'registeredowners', 'registeredusers', 'joinedteams',
]);

/** Lists of people a Graph body can set, which the relay cannot follow one by one. */
export const PEOPLE_IN_BODY = new Set(['members', 'owners', 'directreports', 'memberof', 'transitivememberof', 'registeredowners', 'registeredusers', 'scopedrolemembers']);

/**
 * Steps of a Graph path that name something of a person's by the id after
 * them. Whatever follows the id, however many steps, belongs to whoever has
 * it. `root` is where it is read by its id.
 */
export const HELD: Record<string, {
  root: string;
  of: Belongs;
  /** Reads are held to the rule too: all of them, or those of its recovery secrets. */
  reads?: 'all' | 'secrets';
}> = {
  drives: { root: 'drives', of: OF_A_DRIVE, reads: 'all' },
  sites: { root: 'sites', of: OF_A_SITE, reads: 'all' },
  followedsites: { root: 'sites', of: OF_A_SITE, reads: 'all' },
  shares: { root: 'shares', of: OF_A_SHARE, reads: 'all' },
  chats: { root: 'chats', of: OF_A_CHAT, reads: 'all' },
  plans: { root: 'planner/plans', of: OF_A_PLAN, reads: 'all' },
  tasks: { root: 'planner/tasks', of: OF_A_TASK, reads: 'all' },
  buckets: { root: 'planner/buckets', of: OF_A_TASK, reads: 'all' },
  devices: { root: 'devices', of: OF_A_DEVICE },
  manageddevices: { root: 'deviceManagement/managedDevices', of: OF_AN_INTUNE_DEVICE, reads: 'secrets' },
  comanageddevices: { root: 'deviceManagement/comanagedDevices', of: OF_AN_INTUNE_DEVICE, reads: 'secrets' },
  devicelocalcredentials: {
    root: 'directory/deviceLocalCredentials', of: { at: (_info, id) => ofDevice(id).path, ...ofDevice('').of, ownersOnly: WHOSE_DEVICE }, reads: 'all',
  },
  recoverykeys: {
    root: 'informationProtection/bitlocker/recoveryKeys',
    of: { next: (key) => (key['deviceId'] ? ofDevice(key['deviceId']) : undefined), ownersOnly: WHOSE_DEVICE }, reads: 'all',
  },
};
/** The secrets of a device nobody has are for an owner; such a device can be changed. */
export const secretsOf = (of: Belongs): Belongs => ({ ...of, ownersOnly: WHOSE_DEVICE });

/** Words that name a recovery secret of a device, in a path or in $select. */
export const SECRET_OF_A_DEVICE = /filevaultkey|localadminaccount|activationlockbypass|recoverykey|localcredential/i;
/** What is read beneath an Intune device that is no secret of it. */
export const OPEN_OF_A_DEVICE = new Set([
  'devicecategory', 'devicecompliancepolicystates', 'deviceconfigurationstates', 'devicehealthscriptstates', 'windowsprotectionstate', 'users', 'detectedapps',
  'assignmentfilterevaluationstatusdetails', 'manageddevicemobileappconfigurationstates', 'securitybaselinestates', 'logcollectionrequests', 'cloudpcremoteactionresults',
  'getcloudpcremoteactionresults', 'getcloudpcreviewstatus',
]);

/**
 * What is read beneath a person in Graph as part of the directory: their
 * profile, groups, licences and devices. Everything else beneath a person is
 * held to the target rule, as in Gmail.
 */
export const OPEN_OF_A_PERSON = new Set([
  'manager', 'directreports', 'transitivereports', 'sponsors', 'invitedby', 'memberof', 'transitivememberof', 'joinedteams', 'scopedrolememberof',
  'owneddevices', 'registereddevices', 'devices', 'manageddevices', 'cloudpcs', 'ownedobjects', 'createdobjects', 'licensedetails', 'usagerights', 'cloudlicensing',
  'approleassignments', 'approleassignedresources', 'approleassignedto', 'getmembergroups', 'getmemberobjects', 'checkmembergroups', 'checkmemberobjects',
  'photo', 'photos', 'profile', 'extensions', 'presence', 'settings', 'followedsites', 'teamwork', 'employeeexperience', 'agreementacceptances',
  'manageddeviceappregistrations', 'managedappregistrations', 'mobileappintentandstates', 'mobileapptroubleshootingevents', 'devicemanagementtroubleshootingevents',
  'windowsinformationprotectiondeviceregistrations', 'deviceenrollmentconfigurations', 'onpremisessyncbehavior', 'approvals', 'pendingaccessreviewinstances',
]);

/** What a person has of their own in Graph, as named past someone else or in $expand and $select. */
export const THEIR_OWN = new Set([
  'messages', 'mailfolders', 'inferenceclassification', 'mailboxsettings', 'outlook', 'calendar', 'calendars', 'calendargroups', 'calendarview', 'reminderview',
  'events', 'contacts', 'contactfolders', 'people', 'onlinemeetings', 'chats', 'chat', 'lastmessagepreview', 'drive', 'drives', 'onenote', 'todo', 'planner', 'insights', 'activities', 'analytics',
]);

/**
 * The areas of Graph that are nobody's own mail, calendar, contacts, chats,
 * notes, tasks, files or recovery secrets: the directory, groups, teams,
 * SharePoint and the settings and reports of the organization. A read in an
 * area that is not here, and that does not name whose it is, is for an owner.
 * An entry that ends with a slash is that address alone, without what is beneath it.
 */
export const NOBODYS = new Set([
  // Directory
  'users', 'groups', 'directoryobjects', 'directoryroles', 'directoryroletemplates', 'directory', 'devices', 'contacts', 'contracts', 'organization', 'domains', 'domaindnsrecords',
  'subscribedskus', 'schemaextensions', 'groupsettings', 'groupsettingtemplates', 'settings', 'settingtemplates', 'directorysettings', 'directorysettingtemplates',
  'grouplifecyclepolicies', 'rolemanagement', 'scopedrolememberships', 'invitations', 'subscriptions', 'administrativeunits', 'me', '$metadata',
  // Apps, sign-in and policies
  'applications', 'applicationtemplates', 'serviceprincipals', 'oauth2permissiongrants', 'permissiongrants', 'approleassignments', 'policies', 'identity', 'identitygovernance',
  'identityprotection', 'identityproviders', 'riskdetections', 'riskyusers', 'authenticationmethodspolicy', 'authenticationmethodconfigurations', 'certificatebasedauthconfiguration',
  'agreements', 'agreementacceptances', 'auditlogs', 'reports', 'networkaccess', 'onpremisespublishingprofiles', 'privilegedaccess', 'privilegedroles', 'privilegedroleassignments',
  'privilegedoperationevents', 'governanceresources', 'governanceroleassignments', 'governanceroleassignmentrequests', 'governanceroledefinitions', 'governancerolesettings', 'governancesubjects',
  'programs', 'programcontrols', 'programcontroltypes', 'accessreviews', 'accessreviewdecisions', 'businessflowtemplates', 'trustframework', 'tenantrelationships', 'monitoring',
  'mobilitymanagementpolicies', 'datapolicyoperations', 'dataclassification', 'allowedvalues', 'functions', 'filteroperators',
  // Teams, SharePoint and what the organization shares
  'teams', 'teamstemplates', 'teamtemplates', 'teamtemplatedefinition', 'appcatalogs', 'sites', 'drive', 'termstore', 'storage', 'external', 'connections', 'places', 'print', 'education', 'employeeexperience',
  'search', 'bookingbusinesses', 'bookingcurrencies',
  // Devices
  'devicemanagement', 'deviceappmanagement',
  // Of these, only what is named
  'admin/sharepoint', 'admin/serviceannouncement', 'admin/people', 'admin/reportsettings', 'admin/edge', 'admin/microsoft365apps', 'admin/forms', 'admin/todo', 'admin/dynamics',
  'admin/windows', 'admin/teams', 'admin/entra', 'admin/configurationmanagement', 'admin/cloudlicensing', 'admin/appsandservices', 'copilot/admin/settings', 'copilot/reports',
  'communications/callrecords', 'communications/presences',
  'informationprotection/bitlocker', 'informationprotection/policy', 'informationprotection/sensitivitylabels', 'informationprotection/datalossprevention',
  'security/alerts', 'security/alerts_v2', 'security/incidents', 'security/securescores', 'security/securescorecontrolprofiles', 'security/identities', 'security/attacksimulation',
  'security/threatintelligence', 'security/labels', 'security/triggers', 'security/triggertypes', 'security/partner', 'security/rules', 'security/tiindicators', 'security/securityactions',
  'security/hostsecurityprofiles', 'security/usersecurityprofiles', 'security/domainsecurityprofiles', 'security/ipsecurityprofiles', 'security/filesecurityprofiles',
  'security/cloudappsecurityprofiles', 'security/informationprotection', 'security/datasecurityandgovernance', 'security/auditlog',
  'planner/rosters',
  'solutions/bookingbusinesses', 'solutions/bookingcurrencies', 'solutions/businessscenarios', 'solutions/migrations',
  // Backup: what is protected and until when. The sessions that browse or restore name files.
  'solutions/backuprestore/', 'solutions/backuprestore/protectionpolicies', 'solutions/backuprestore/exchangeprotectionpolicies', 'solutions/backuprestore/onedriveforbusinessprotectionpolicies',
  'solutions/backuprestore/sharepointprotectionpolicies', 'solutions/backuprestore/protectionunits', 'solutions/backuprestore/driveprotectionunits', 'solutions/backuprestore/mailboxprotectionunits',
  'solutions/backuprestore/siteprotectionunits', 'solutions/backuprestore/driveinclusionrules', 'solutions/backuprestore/mailboxinclusionrules', 'solutions/backuprestore/siteinclusionrules',
  'solutions/backuprestore/restorepoints', 'solutions/backuprestore/serviceapps', 'solutions/backuprestore/emailnotificationssetting',
  'teamwork/', 'teamwork/deletedteams', 'teamwork/teamsappsettings', 'teamwork/workforceintegrations', 'teamwork/devices', 'teamwork/teamtemplates',
]);

/** What a Microsoft search can look for that is nobody's mail, chats or files. */
export const SEARCHED_BY_ANYONE = new Set(['externalitem', 'acronym', 'bookmark', 'qna', 'person', 'site', 'list']);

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
 *   {entity}    something that belongs to people: it is read first, and
 *               `holds` names the fields that say whose it is (a dot between
 *               levels)
 *   {group}     a group
 *   {any}       anything else, naming nobody
 *   a|b         one of these words
 *   **          whatever follows (possibly nothing)
 */
export type RelayProvider = 'google' | 'microsoft';

export interface RelayFamily {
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
  /** For {entity}: its fields that name accounts. */
  holds?: string[];
  /**
   * For {entity}, where some belong to nobody: whether this one does, from what
   * was read. `undefined` when that does not say.
   */
  nobodys?: (read: Record<string, unknown>) => boolean | undefined;
  /** For {entity}: said for one that is someone's when `holds` cannot say whose. */
  someones?: string;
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
  { path: `${CUSTOMER}/devices/chromeos/**` },
  { path: `${CUSTOMER}/devices/chromeos:batchChangeStatus` },
  { path: `${CUSTOMER}/devices/mobile/{entity}/**`, holds: ['email'] },
  { path: `${CUSTOMER}/roles/**` },
  { path: `${CUSTOMER}/roleassignments`, body: ['assignedTo'], required: true },
  { path: `${CUSTOMER}/roleassignments/{any}`, refused: 'A role assignment does not say whose it is. Take the role away in the Google Admin console.' },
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
  { path: 'calendar/v3/calendars', asSubject: true },
  { path: 'calendar/v3/calendars/{calendar}/**', asSubject: true },
  { path: 'calendar/v3/users/{user}/**', asSubject: true },
  { path: 'calendar/v3/freeBusy' }, // a read, though it is a POST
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

const REMOVE_A_ROLE = 'A role assignment does not say whose it is. Take the role away with DELETE /directoryRoles/{id}/members/{user}/$ref.';
const BY_GRANT = 'This does not say whose access it is. Use /users/{id}/appRoleAssignments/{id}, or the Microsoft Entra admin center.';

/**
 * A OneDrive is its owner's; a document library is a site's. Microsoft says
 * which in driveType.
 */
const OF_A_DRIVE: Pick<RelayFamily, 'holds' | 'nobodys'> = {
  holds: ['owner.user.id', 'owner.user.email'],
  nobodys: (drive) => (typeof drive['driveType'] === 'string' ? drive['driveType'] === 'documentLibrary' : undefined),
};
/** The site behind someone's OneDrive is theirs (isPersonalSite; its address is beneath /personal/). */
const OF_A_SITE: Pick<RelayFamily, 'nobodys' | 'someones'> = {
  nobodys: (site) => {
    if (site['isPersonalSite'] === true) return false;
    const at = typeof site['webUrl'] === 'string' && URL.canParse(site['webUrl']) ? new URL(site['webUrl']) : null;
    return at ? !/^\/personal\//i.test(at.pathname) : undefined;
  },
  someones: 'This site is someone\'s OneDrive. Use /users/{id}/drive.',
};

/** An account's addresses in Graph. proxyAddresses is not one to set: Graph only reads it. */
const NAMES: RelayFamily['names'] = { userPrincipalName: 'sign_in', mail: 'main', identities: 'identities' }; // vocabulary-allow: Microsoft Graph user fields

/** Written without the version (v1.0 or beta), which comes first. */
export const GRAPH_FAMILIES: RelayFamily[] = [
  // People
  { path: 'users' },
  { path: 'users/validateProperties|validatePassword' },
  { path: 'users/{user}', body: ['id'], itself: true, names: NAMES },
  { path: 'users/{user}/convertExternalToInternalMemberUser', names: NAMES },
  { path: 'users/{user}/drives/{entity}/**', ...OF_A_DRIVE },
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
  { path: 'groups/{group}/drives/{entity}/**', ...OF_A_DRIVE },
  { path: 'groups/{group}/sites/{entity}/**', ...OF_A_SITE },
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
  { path: 'roleManagement/directory/roleAssignments/{any}', refused: REMOVE_A_ROLE },
  { path: 'roleManagement/directory/roleDefinitions/**' },
  { path: 'roleManagement/**', refused: 'Change this in the Microsoft Entra admin center.' },
  { path: 'scopedRoleMemberships/**', refused: REMOVE_A_ROLE },
  // Administrative units and deleted items
  { path: 'directory/administrativeUnits' },
  { path: 'directory/administrativeUnits/{any}' },
  { path: 'directory/administrativeUnits/{any}/members/$ref', body: ['@id'], required: true },
  { path: 'directory/administrativeUnits/{any}/members/{member}/$ref' },
  { path: 'directory/administrativeUnits/{any}/scopedRoleMembers', body: ['roleMemberInfo.id'], required: true },
  { path: 'directory/administrativeUnits/{any}/extensions/**' },
  { path: 'directory/deletedItems/{deleted}' },
  { path: 'directory/deletedItems/{deleted}/restore', names: { newUserPrincipalName: 'sign_in' } },
  { path: 'directory/customSecurityAttributeDefinitions|attributeSets|onPremisesSynchronization/**' },
  { path: 'directory/**', refused: 'Change this in the Microsoft Entra admin center.' },
  // Apps, devices and consent
  { path: 'applications|servicePrincipals|devices' },
  { path: 'applications|servicePrincipals|devices/{any}' },
  { path: 'applications|servicePrincipals/{any}/owners/$ref', body: ['@id'], required: true },
  { path: 'applications|servicePrincipals/{any}/owners/{member}/$ref' },
  { path: 'devices/{any}/registeredOwners|registeredUsers/$ref', body: ['@id'], required: true },
  { path: 'devices/{any}/registeredOwners|registeredUsers/{member}/$ref' },
  { path: 'devices/{any}/extensions/**' },
  { path: 'servicePrincipals/{any}/appRoleAssignedTo|appRoleAssignments', body: ['principalId'], required: true },
  { path: 'servicePrincipals/{any}/appRoleAssignedTo|appRoleAssignments/{any}', refused: BY_GRANT },
  { path: 'applications/{any}/addPassword|removePassword|addKey|removeKey|extensionProperties|federatedIdentityCredentials|logo|restore|setVerifiedPublisher|unsetVerifiedPublisher/**' },
  { path: 'servicePrincipals/{any}/addPassword|removePassword|addKey|removeKey|addTokenSigningCertificate|claimsMappingPolicies|tokenIssuancePolicies|tokenLifetimePolicies|homeRealmDiscoveryPolicies|delegatedPermissionClassifications/**' },
  { path: 'oauth2PermissionGrants', body: ['principalId'] },
  { path: 'oauth2PermissionGrants/{any}', refused: BY_GRANT },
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
  { path: 'teams/{any}/archive|unarchive|clone|completeMigration|schedule|tags|installedApps|photo|sendActivityNotification|operations/**' },
  { path: 'chats', body: ['members[].user@bind'], required: true },
  { path: 'chats/{any}' },
  { path: 'chats/{any}/members', body: ['user@bind'], required: true },
  { path: 'chats/{any}/members/{entity}', holds: ['userId', 'email'] },
  { path: 'chats/{any}/messages|tabs|installedApps|sendActivityNotification|pinnedMessages/**' },
  // Notifications about someone's data
  { path: 'subscriptions', body: ['resource'], required: true },
  { path: 'subscriptions/{any}/**' },
  // Devices in Intune
  { path: 'deviceManagement/managedDevices/{entity}/**', holds: ['userId', 'userPrincipalName'] },
  { path: 'deviceManagement/deviceConfigurations|deviceCompliancePolicies|deviceCategories|configurationPolicies|deviceManagementScripts/**' },
  { path: 'deviceManagement/**', refused: 'Change this in the Microsoft Intune admin center.' },
  // Files and sites
  { path: 'drives/{entity}/**', ...OF_A_DRIVE },
  { path: 'sites' },
  { path: 'sites/{any}/drives/{entity}/**', ...OF_A_DRIVE },
  { path: 'sites/{entity}/**', ...OF_A_SITE },
  { path: 'shares/**', refused: 'A sharing link does not say whose file it is. Use /drives/{id}/items/{id}; reading /shares/{id}/driveItem gives both.' },
  { path: 'admin/exchange/**', refused: 'A mailbox id does not say whose it is. Use /users/{id}/messages or /users/{id}/mailFolders.' },
  // Naming nobody
  { path: 'me/**' },
  { path: 'contacts|contracts|organization|domains|subscribedSkus|schemaExtensions|groupSettings|groupSettingTemplates|groupLifecyclePolicies/**' },
  { path: 'places|planner|search|external|connections|workbooks|storage|termStore/**' },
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

/**
 * Pages and navigation — the single source for where every page lives, which
 * feature flag gates it, and where it appears in the sidebar.
 *
 * Navigation, the URL -> page mapping, the "Page Not Found" check and the
 * "not enabled" gate all read these tables. Turning a flag off therefore
 * removes the page everywhere at once: sidebar, dashboard shortcuts, search
 * and direct URLs.
 *
 * Flags are defined (with their maturity) in
 * backend/src/config/feature-registry.ts; navigation.test.ts fails the build if
 * a page references a flag that is not registered there, or if two nav entries
 * point at the same page.
 */
import type { LucideIcon } from 'lucide-react';
import {
  Home,
  Users as UsersIcon,
  UsersRound,
  UserCheck,
  User,
  PenTool,
  AlertCircle,
  Settings as SettingsIcon,
  Network,
  MessageSquare,
  ClipboardList,
  FileText,
  Image,
  UserPlus,
  UserMinus,
  UserX,
  Clock,
  Share2,
  Search,
  CheckSquare,
  GraduationCap,
  LayoutDashboard,
  BarChart3,
  Zap,
  AppWindow,
  Key,
  Building2,
  Layers,
  ArrowRightLeft,
  MailPlus,
} from 'lucide-react';
import { ENTITIES, type EntityName } from './entities';
import { can, canUseAdminConsole } from '../lib/permissions';

export interface PageDef {
  /** Human title, used by the "not enabled" page. */
  title: string;
  /** Registered feature flag that gates this page. `core.*` flags are always on. */
  flag: string;
  /**
   * The permission (or all of the list) a session needs to open the page in
   * the admin console. A page with a userPath is open to everyone in the
   * employee view. Admin pages default to admin:full.
   */
  permission?: string | readonly string[];
  /** Route in the admin console. */
  adminPath?: string;
  /** Route in the employee view. */
  userPath?: string;
  /** Legacy/alternate URLs that resolve to this page (exact match or prefix). */
  aliases?: string[];
}

export const PAGES = {
  // Core
  'dashboard': { title: 'Home', flag: 'core.dashboard', adminPath: '/admin', userPath: '/', aliases: ['/admin/dashboard', '/home', '/dashboard', '/user/dashboard'] },
  'users': { title: 'Users', flag: 'core.users', permission: 'people:read', adminPath: '/admin/users', aliases: ['/users'] },
  'deleted-people': { title: 'Deleted people', flag: 'core.users', permission: 'admin:full', adminPath: '/admin/deleted-people' },
  'add-user': { title: 'Add user', flag: 'core.users', permission: ['people:write', 'passwords:write'], adminPath: '/add-user' },
  'settings': { title: 'Settings', flag: 'core.settings', permission: 'settings:read', adminPath: '/admin/settings', aliases: ['/settings', '/admin/administrators'] },
  'my-profile': { title: 'My Profile', flag: 'core.profile', userPath: '/my-profile' },
  'my-account': { title: 'My Account', flag: 'core.profile', userPath: '/my-account' },

  // Directory
  'groups': { title: 'Groups', flag: 'directory.groups', permission: 'groups:read', adminPath: '/admin/groups', aliases: ['/groups'] },
  'orgUnits': { title: 'Org Units', flag: 'directory.org_units', permission: 'organization:read', adminPath: '/admin/org-units' },
  'orgChart': { title: 'Org Chart', flag: 'directory.org_chart', permission: 'people:read', adminPath: '/admin/org-chart', userPath: '/org-chart' },
  'workspaces': { title: 'Spaces', flag: 'directory.workspaces', permission: 'groups:read', adminPath: '/admin/workspaces' },
  'bulk-operations': { title: 'Bulk Operations', flag: 'directory.bulk_operations', permission: 'admin:full', adminPath: '/admin/bulk-operations' },
  'migration': { title: 'Migration', flag: 'directory.migration', permission: 'admin:full', adminPath: '/admin/migration' },
  'delegations': { title: 'Delegations', flag: 'directory.delegations', permission: 'mail_delegates:write', adminPath: '/admin/delegations' },
  'signatures': { title: 'Signatures', flag: 'signatures', permission: 'signatures:read', adminPath: '/admin/signatures' },

  // Lifecycle
  'onboarding-templates': { title: 'Onboarding templates', flag: 'lifecycle.onboarding', permission: 'lifecycle:read', adminPath: '/admin/onboarding-templates' },
  'new-onboarding-template': { title: 'Onboarding templates', flag: 'lifecycle.onboarding', permission: 'admin:full', adminPath: '/admin/onboarding-templates/new' },
  'edit-onboarding-template': { title: 'Onboarding templates', flag: 'lifecycle.onboarding', permission: 'admin:full', adminPath: '/admin/onboarding-templates/edit' },
  'new-user-onboarding': { title: 'Onboard a user', flag: 'lifecycle.onboarding', permission: ['lifecycle:write', 'people:write', 'passwords:write'], adminPath: '/admin/onboarding/new', aliases: ['/new-user-onboarding'] },
  'offboarding-templates': { title: 'Offboarding templates', flag: 'lifecycle.offboarding', permission: 'lifecycle:read', adminPath: '/admin/offboarding-templates' },
  'new-offboarding-template': { title: 'Offboarding templates', flag: 'lifecycle.offboarding', permission: 'admin:full', adminPath: '/admin/offboarding-templates/new' },
  'edit-offboarding-template': { title: 'Offboarding templates', flag: 'lifecycle.offboarding', permission: 'admin:full', adminPath: '/admin/offboarding-templates/edit' },
  'user-offboarding': { title: 'Offboard a user', flag: 'lifecycle.offboarding', permission: 'people:offboard', adminPath: '/admin/offboarding/user', aliases: ['/user-offboarding'] },
  'scheduled-actions': { title: 'Scheduled Actions', flag: 'automation.scheduled_actions', permission: 'lifecycle:read', adminPath: '/admin/scheduled-actions' },
  'rules-engine': { title: 'Rules Engine', flag: 'automation.rules_engine', permission: 'admin:full', adminPath: '/admin/rules-engine' },
  'requests': { title: 'Requests', flag: 'lifecycle.requests', permission: 'lifecycle:read', adminPath: '/admin/requests' },
  'tasks': { title: 'My Tasks', flag: 'lifecycle.tasks', permission: 'lifecycle:read', adminPath: '/admin/tasks', userPath: '/my-tasks' },
  'training': { title: 'Training', flag: 'lifecycle.training', permission: 'admin:full', adminPath: '/admin/training' },

  // Security
  'security-events': { title: 'Security events', flag: 'security.events', permission: 'security:read', adminPath: '/admin/security-events' },
  'oauth-apps': { title: 'Connected apps', flag: 'security.connected_apps', permission: 'security:read', adminPath: '/admin/security/oauth-apps' },
  'external-sharing': { title: 'External sharing', flag: 'security.external_sharing', permission: 'security:read', adminPath: '/admin/external-sharing' },
  'audit-logs': { title: 'Audit log', flag: 'security.audit_logs', permission: 'audit:read', adminPath: '/admin/audit-logs' },
  'email-security': { title: 'Mail Search', flag: 'security.mail_search', permission: 'mail_messages:read', adminPath: '/admin/email-security' },
  'licenses': { title: 'Licenses', flag: 'security.licenses', permission: 'platform_licenses:read', adminPath: '/admin/licenses' },

  // Insights & media
  'hr-dashboard': { title: 'HR Dashboard', flag: 'insights.hr_dashboard', permission: 'lifecycle:read', adminPath: '/admin/hr-dashboard' },
  'manager-dashboard': { title: 'Manager Dashboard', flag: 'insights.manager_dashboard', permission: 'lifecycle:read', adminPath: '/admin/manager-dashboard', userPath: '/manager' },
  'lifecycle-analytics': { title: 'Analytics', flag: 'insights.lifecycle_analytics', permission: 'lifecycle:read', adminPath: '/admin/lifecycle-analytics' },
  'media-files': { title: 'Media Files', flag: 'media.files', permission: 'signatures:read', adminPath: '/admin/media-files' },

  // Platform
  'console': { title: 'Developer Console', flag: 'developer.tools', permission: 'admin:full', adminPath: '/admin/console' },

  // Employee view
  'people': { title: 'People', flag: 'employee_view', userPath: '/people' },
  'my-team': { title: 'My Team', flag: 'employee_view', userPath: '/my-team' },
  'my-groups': { title: 'My Groups', flag: 'employee_view', userPath: '/my-groups' },
  'my-onboarding': { title: 'My Onboarding', flag: 'employee.onboarding_portal', userPath: '/my-onboarding' },
  'user-settings': { title: 'Personal settings', flag: 'employee.settings', userPath: '/user-settings' },
} satisfies Record<string, PageDef>;

export type PageId = keyof typeof PAGES;

/** What universal search calls each entry; its route and flag are the page's own. */
const SEARCH_LABELS: Array<{ id: string; label: string; page: PageId }> = [
  { id: 'modules', label: 'Google Workspace connection', page: 'settings' },
  { id: 'organization', label: 'Organization Settings', page: 'settings' },
  { id: 'security', label: 'Security Settings', page: 'settings' },
  { id: 'email', label: 'Email settings', page: 'settings' },
  { id: 'advanced', label: 'Advanced - Sync, Features & API keys', page: 'settings' },
  { id: 'users-page', label: 'Users', page: 'users' },
  { id: 'groups-page', label: 'Groups', page: 'groups' },
  { id: 'org-chart', label: 'Org Chart', page: 'orgChart' },
  { id: 'audit-logs', label: 'Audit log', page: 'audit-logs' },
  { id: 'signatures', label: 'Email Signatures', page: 'signatures' },
];

/** The admin pages universal search offers. */
export const SEARCH_PAGES = SEARCH_LABELS.map(({ id, label, page }) => {
  const def: PageDef = PAGES[page];
  return { id, label, path: def.adminPath ?? '/admin', flag: def.flag };
});

/** Returned for a URL no page claims. */
export const NOT_FOUND_PAGE = 'not-found';

export function isKnownPage(page: string): page is PageId {
  return Object.prototype.hasOwnProperty.call(PAGES, page);
}

export function getPageDef(page: string): PageDef | undefined {
  return isKnownPage(page) ? PAGES[page] : undefined;
}

/** Roots only match exactly; everything else also claims its sub-paths. */
const EXACT_ONLY = new Set(['/', '/admin']);

const ROUTE_TABLE: Array<{ path: string; page: PageId }> = (Object.entries(PAGES) as Array<[PageId, PageDef]>)
  .flatMap(([page, def]) =>
    [def.adminPath, def.userPath, ...(def.aliases ?? [])]
      .filter((p): p is string => typeof p === 'string')
      .map((path) => ({ path, page })),
  );

/** Map a URL path to a page id: exact match first, then the longest prefix. */
export function getPageFromPath(pathname: string): string {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const exact = ROUTE_TABLE.find((r) => r.path === path);
  if (exact) return exact.page;
  let best: { path: string; page: PageId } | undefined;
  for (const r of ROUTE_TABLE) {
    if (EXACT_ONLY.has(r.path)) continue;
    if (path.startsWith(`${r.path}/`) && (!best || r.path.length > best.path.length)) best = r;
  }
  return best ? best.page : NOT_FOUND_PAGE;
}

/**
 * A short path typed without the /admin prefix (/onboarding-templates) goes to
 * the admin page of that name instead of "Page Not Found". Null when the path is
 * a page already, or no admin page has that name.
 */
export function adminPathForShortPath(pathname: string): string | null {
  if (getPageFromPath(pathname) !== NOT_FOUND_PAGE) return null;
  if (pathname.startsWith('/admin')) return null;
  const candidate = `/admin${pathname.length > 1 ? pathname.replace(/\/+$/, '') : ''}`;
  return getPageFromPath(candidate) !== NOT_FOUND_PAGE ? candidate : null;
}

/**
 * Who may open a page: a page with an employee-view path is for everyone; an
 * admin page needs its permission (admin:full when it names none). The server
 * refuses the data either way; this keeps people off screens they cannot use.
 */
export function canOpenPage(page: string, permissions: readonly string[] | undefined | null): boolean {
  const def: PageDef | undefined = getPageDef(page);
  if (!def) return false;
  if (def.userPath) return true;
  return can(permissions, def.permission ?? 'admin:full');
}

/** Whether the page is open in the admin console (ignores the employee view). */
export function canOpenAdminPage(page: string, permissions: readonly string[] | undefined | null): boolean {
  const def: PageDef | undefined = getPageDef(page);
  if (!def || !def.adminPath) return false;
  return can(permissions, def.permission ?? 'admin:full');
}

/** Where to send the browser for a page, preferring the current view's route. */
export function getPathForPage(page: string, view: 'admin' | 'user'): string | undefined {
  const def = getPageDef(page);
  if (!def) return undefined;
  return view === 'admin' ? def.adminPath ?? def.userPath : def.userPath ?? def.adminPath;
}

/**
 * Where to go right after signing in. A deep link (someone opened a page and
 * was asked to sign in first) is kept. Signing in from /login left the browser
 * on /login, which no page matches, so everyone landed on "Page Not Found"
 * (found on a real tenant, 2026-12-01); send them home instead.
 */
export function pathAfterSignIn(pathname: string, permissions: readonly string[] | undefined | null): string | null {
  const page = getPageFromPath(pathname);
  // A deep link is kept only when this person may open it: an employee who
  // signs in at an admin address goes home, not to a refusal.
  if (pathname !== '/login' && page !== NOT_FOUND_PAGE && canOpenPage(page, permissions)) return null;
  return getPathForPage('dashboard', canUseAdminConsole(permissions) ? 'admin' : 'user') ?? '/';
}

export interface NavItemDef {
  page: PageId;
  label: string;
  icon: LucideIcon;
  testId: string;
  /** Display label comes from the organization's custom entity labels. */
  labelEntity?: EntityName;
  /** Only shown when a connected module provides this entity. */
  requiresEntity?: EntityName;
}

export interface NavSectionDef {
  /** Null = an ungrouped top-level item. */
  title: string | null;
  items: NavItemDef[];
}

export const ADMIN_NAV: NavSectionDef[] = [
  { title: null, items: [
    { page: 'dashboard', label: 'Home', icon: Home, testId: 'nav-admin-dashboard' },
  ] },
  { title: 'Directory', items: [
    { page: 'users', label: 'Users', icon: UsersIcon, testId: 'nav-users', labelEntity: ENTITIES.USER },
    { page: 'groups', label: 'Groups', icon: UsersRound, testId: 'nav-access-groups', labelEntity: ENTITIES.ACCESS_GROUP, requiresEntity: ENTITIES.ACCESS_GROUP },
    { page: 'orgUnits', label: 'Org Units', icon: Building2, testId: 'nav-org-units', labelEntity: ENTITIES.POLICY_CONTAINER },
    { page: 'signatures', label: 'Signatures', icon: PenTool, testId: 'nav-signatures' },
    { page: 'orgChart', label: 'Org Chart', icon: Network, testId: 'nav-org-chart' },
    { page: 'workspaces', label: 'Spaces', icon: MessageSquare, testId: 'nav-workspaces', labelEntity: ENTITIES.WORKSPACE, requiresEntity: ENTITIES.WORKSPACE },
    { page: 'bulk-operations', label: 'Bulk Operations', icon: Layers, testId: 'nav-bulk-operations' },
    { page: 'migration', label: 'Migration', icon: ArrowRightLeft, testId: 'nav-migration' },
    { page: 'delegations', label: 'Delegations', icon: MailPlus, testId: 'nav-delegations' },
    { page: 'deleted-people', label: 'Deleted people', icon: UserX, testId: 'nav-deleted-people' },
  ] },
  { title: 'Lifecycle', items: [
    { page: 'onboarding-templates', label: 'Onboarding templates', icon: UserPlus, testId: 'nav-onboarding-templates' },
    { page: 'offboarding-templates', label: 'Offboarding templates', icon: UserMinus, testId: 'nav-offboarding-templates' },
    { page: 'scheduled-actions', label: 'Scheduled Actions', icon: Clock, testId: 'nav-scheduled-actions' },
    { page: 'rules-engine', label: 'Rules Engine', icon: Zap, testId: 'nav-rules-engine' },
    { page: 'requests', label: 'Requests', icon: FileText, testId: 'nav-requests' },
    { page: 'tasks', label: 'My Tasks', icon: CheckSquare, testId: 'nav-tasks' },
    { page: 'training', label: 'Training', icon: GraduationCap, testId: 'nav-training' },
  ] },
  { title: 'Security', items: [
    { page: 'security-events', label: 'Security events', icon: AlertCircle, testId: 'nav-security-events' },
    { page: 'oauth-apps', label: 'Connected apps', icon: AppWindow, testId: 'nav-oauth-apps' },
    { page: 'external-sharing', label: 'External sharing', icon: Share2, testId: 'nav-external-sharing' },
    { page: 'audit-logs', label: 'Audit log', icon: ClipboardList, testId: 'nav-audit-logs' },
    { page: 'email-security', label: 'Mail Search', icon: Search, testId: 'nav-email-security' },
    { page: 'licenses', label: 'Licenses', icon: Key, testId: 'nav-licenses' },
  ] },
  { title: 'Insights', items: [
    { page: 'hr-dashboard', label: 'HR Dashboard', icon: LayoutDashboard, testId: 'nav-hr-dashboard' },
    { page: 'manager-dashboard', label: 'Manager Dashboard', icon: UsersIcon, testId: 'nav-manager-dashboard' },
    { page: 'lifecycle-analytics', label: 'Analytics', icon: BarChart3, testId: 'nav-lifecycle-analytics' },
  ] },
  { title: 'Media', items: [
    { page: 'media-files', label: 'Media Files', icon: Image, testId: 'nav-media-files' },
  ] },
  { title: null, items: [
    { page: 'settings', label: 'Settings', icon: SettingsIcon, testId: 'nav-settings' },
  ] },
];

export const USER_NAV: NavSectionDef[] = [
  { title: null, items: [
    { page: 'dashboard', label: 'Home', icon: Home, testId: 'nav-user-home' },
  ] },
  { title: 'Directory', items: [
    { page: 'people', label: 'People', icon: UsersRound, testId: 'nav-people' },
    { page: 'my-team', label: 'My Team', icon: UserCheck, testId: 'nav-my-team' },
    { page: 'my-groups', label: 'My Groups', icon: UsersIcon, testId: 'nav-my-groups' },
    { page: 'orgChart', label: 'Org Chart', icon: Network, testId: 'nav-org-chart' },
  ] },
  { title: 'Profile', items: [
    { page: 'my-profile', label: 'My Profile', icon: User, testId: 'nav-my-profile' },
    { page: 'my-onboarding', label: 'My Onboarding', icon: GraduationCap, testId: 'nav-my-onboarding' },
  ] },
  // Managers and task assignees are not administrators; these were reachable
  // only by typing an admin address.
  { title: 'Work', items: [
    { page: 'tasks', label: 'My Tasks', icon: CheckSquare, testId: 'nav-user-tasks' },
    { page: 'manager-dashboard', label: 'My Team’s Onboarding', icon: UsersIcon, testId: 'nav-user-manager-dashboard' },
  ] },
  { title: null, items: [
    { page: 'user-settings', label: 'Settings', icon: SettingsIcon, testId: 'nav-user-settings' },
  ] },
];

/**
 * Access level of a third-party app, worked out from the permissions (OAuth
 * scopes) people granted it. The app's name plays no part.
 *
 * Every rating says where it comes from:
 * - google-restricted / google-sensitive / google-non-sensitive: the class Google
 *   publishes for that permission. Sources (checked 2026-11-29/30):
 *     https://support.google.com/cloud/answer/13464325  (restricted list)
 *     https://developers.google.com/workspace/gmail/api/auth/scopes
 *     https://developers.google.com/workspace/drive/api/guides/api-specific-auth
 *     https://developers.google.com/workspace/sheets/api/scopes
 *     https://developers.google.com/workspace/docs/api/auth
 *     https://developers.google.com/workspace/slides/api/scopes
 * - helios-default: Google does not publish a class for these permissions (it
 *   shows the class only in the app developer's Cloud console), so Helios sets one
 *   and says so.
 *
 * A permission that is in neither list is "not classified": an app holding one is
 * rated 'unknown' (for an admin to review) unless it also holds a high one.
 *
 * Levels: restricted and admin permissions are 'high'; sensitive, calendar,
 * contacts and document permissions are 'medium'; sign-in-only and Google's
 * non-sensitive permissions are 'low'.
 */

export type AccessLevel = 'low' | 'medium' | 'high';
export type AppAccessLevel = AccessLevel | 'unknown';
export type ScopeSource =
  | 'google-restricted'
  | 'google-sensitive'
  | 'google-non-sensitive'
  | 'helios-default';

export interface ScopeClass {
  level: AccessLevel;
  source: ScopeSource;
}

const G = 'https://www.googleapis.com/auth/';

function entries(scopes: string[], cls: ScopeClass): Array<[string, ScopeClass]> {
  return scopes.map((s) => [s, cls]);
}

const RESTRICTED: ScopeClass = { level: 'high', source: 'google-restricted' };
const SENSITIVE: ScopeClass = { level: 'medium', source: 'google-sensitive' };
const NON_SENSITIVE: ScopeClass = { level: 'low', source: 'google-non-sensitive' };
const SIGN_IN: ScopeClass = { level: 'low', source: 'helios-default' };

/** Exact permissions with a known class. Google's published classes first. */
export const SCOPE_CLASSES: Readonly<Record<string, ScopeClass>> = Object.freeze(
  Object.fromEntries<ScopeClass>([
    // Google: restricted (support.google.com/cloud/answer/13464325)
    ...entries(
      [
        'https://mail.google.com/',
        `${G}gmail.readonly`,
        `${G}gmail.metadata`,
        `${G}gmail.modify`,
        `${G}gmail.insert`,
        `${G}gmail.compose`,
        `${G}gmail.settings.basic`,
        `${G}gmail.settings.sharing`,
        `${G}drive`,
        `${G}drive.readonly`,
        `${G}drive.activity`,
        `${G}drive.activity.readonly`,
        `${G}drive.metadata`,
        `${G}drive.metadata.readonly`,
        `${G}drive.scripts`,
        `${G}drive.meet.readonly`,
        `${G}chat.messages`,
        `${G}chat.messages.readonly`,
        `${G}chat.readonly`,
        `${G}chat.delete`,
        `${G}chat.import`,
      ],
      RESTRICTED,
    ),
    // Google: sensitive (Gmail and Drive scope pages)
    ...entries(
      [
        `${G}gmail.addons.current.message.metadata`,
        `${G}gmail.addons.current.message.readonly`,
        `${G}gmail.send`,
        `${G}drive.apps.readonly`,
        `${G}spreadsheets`,
        `${G}spreadsheets.readonly`,
        `${G}documents`,
        `${G}documents.readonly`,
        `${G}presentations`,
        `${G}presentations.readonly`,
      ],
      SENSITIVE,
    ),
    // Google: non-sensitive (Gmail and Drive scope pages)
    ...entries(
      [
        `${G}gmail.addons.current.action.compose`,
        `${G}gmail.addons.current.message.action`,
        `${G}gmail.labels`,
        `${G}drive.appdata`,
        `${G}drive.appfolder`,
        `${G}drive.install`,
        `${G}drive.file`,
      ],
      NON_SENSITIVE,
    ),
    // Helios default: sign-in only (who the person is, nothing in their data)
    ...entries(
      [
        'openid',
        'email',
        'profile',
        `${G}userinfo.email`,
        `${G}userinfo.profile`,
        `${G}userinfo#email`,
        `${G}plus.me`,
      ],
      SIGN_IN,
    ),
    // Helios default: base scopes of families Google does not classify publicly.
    ...entries(
      [`${G}calendar`, `${G}contacts`, `${G}directory.readonly`],
      { level: 'medium', source: 'helios-default' },
    ),
    // Helios default: older spellings of the same access.
    ...entries(
      [
        'https://www.google.com/m8/feeds', // contacts
        'https://www.google.com/calendar/feeds', // calendar
        'https://spreadsheets.google.com/feeds', // all spreadsheets
      ],
      { level: 'medium', source: 'helios-default' },
    ),
    ...entries(
      ['https://docs.google.com/feeds'], // all documents, like full Drive
      { level: 'high', source: 'helios-default' },
    ),
  ]),
);

/**
 * Helios defaults for whole families of permissions Google does not classify
 * publicly. Checked only when the exact table has no entry, so a class Google
 * publishes always wins.
 */
const FAMILY_DEFAULTS: ReadonlyArray<{ prefix: string; cls: ScopeClass }> = [
  // Families Google lists as restricted (fitness, health, data export, photos).
  // Google's list names many members; Helios treats every member the same.
  { prefix: `${G}fitness.`, cls: { level: 'high', source: 'helios-default' } },
  { prefix: `${G}googlehealth.`, cls: { level: 'high', source: 'helios-default' } },
  { prefix: `${G}dataportability.`, cls: { level: 'high', source: 'helios-default' } },
  { prefix: `${G}photosambient.`, cls: { level: 'high', source: 'helios-default' } },
  // Admin permissions manage the whole workspace.
  { prefix: `${G}admin.`, cls: { level: 'high', source: 'helios-default' } },
  // Sub-scopes of calendar, contacts and the document APIs. Each prefix ends at
  // a dot so it cannot catch a different API whose name merely starts the same.
  { prefix: `${G}calendar.`, cls: { level: 'medium', source: 'helios-default' } },
  { prefix: `${G}contacts.`, cls: { level: 'medium', source: 'helios-default' } },
  { prefix: `${G}spreadsheets.`, cls: { level: 'medium', source: 'helios-default' } },
  { prefix: `${G}documents.`, cls: { level: 'medium', source: 'helios-default' } },
  { prefix: `${G}presentations.`, cls: { level: 'medium', source: 'helios-default' } },
];

/** The class of one permission, or null when Helios does not know it. */
export function classifyScope(scope: string): ScopeClass | null {
  const s = scope.trim();
  if (!s) return null;
  // A trailing slash is not meaningful: https://mail.google.com and
  // https://mail.google.com/ are the same permission.
  const exact = SCOPE_CLASSES[s] ?? SCOPE_CLASSES[s.endsWith('/') ? s.slice(0, -1) : `${s}/`];
  if (exact) return exact;
  const family = FAMILY_DEFAULTS.find((f) => s.startsWith(f.prefix));
  return family ? family.cls : null;
}

const RANK: Record<AccessLevel, number> = { low: 1, medium: 2, high: 3 };

/**
 * An app's level: its highest permission. Any permission Helios does not know
 * makes it 'unknown' unless the app is already 'high'. No permissions: 'unknown'.
 */
export function computeAccessLevel(scopes: readonly string[]): AppAccessLevel {
  let highest: AccessLevel | null = null;
  let unclassified = false;
  for (const raw of new Set(scopes.map((s) => s.trim()).filter(Boolean))) {
    const cls = classifyScope(raw);
    if (!cls) {
      unclassified = true;
      continue;
    }
    if (!highest || RANK[cls.level] > RANK[highest]) highest = cls.level;
  }
  if (highest === 'high') return 'high';
  if (unclassified || !highest) return 'unknown';
  return highest;
}

/**
 * Directory sync settings: the single definition of what they are, their defaults,
 * how they are validated, and where they are stored.
 *
 * Until 2026-09-11 the Advanced settings card was decorative on three levels: there
 * was no route to load the values (the page always showed its built-in defaults),
 * saving wrote to a column that does not exist on organization_settings (a key/value
 * table), and no code read any of the values. The scheduler hard-coded 15 minutes for
 * Google and Microsoft 365 never synced on its own. This module is what the page, the
 * routes and the scheduler all read now.
 *
 * Storage: organization_settings is key/value (organization_id, key, value text), so
 * the settings live as one JSON document under the key `sync_settings`.
 */
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import {
  DEFAULT_FIELD_OWNERSHIP,
  FieldOwnershipError,
  validateFieldOwnership,
  type FieldOwner,
  type OwnedField,
} from './field-ownership.js';

export const SYNC_SETTINGS_KEY = 'sync_settings';

/** What happens in the platform when a user is deleted in Helios, preselected in the dialog. */
export const DELETION_DEFAULTS = ['delete', 'suspend', 'keep'] as const;
export type DeletionDefault = (typeof DELETION_DEFAULTS)[number];

/** The intervals the Advanced page offers, in seconds. Anything else is refused. */
export const SYNC_INTERVALS = [300, 900, 1800, 3600, 14400, 86400] as const;

export interface SyncSettings {
  /** Seconds between automatic syncs, for every connected platform. */
  interval_seconds: number;
  /** When false, nothing syncs on its own; admins sync from the header. */
  auto_sync_enabled: boolean;
  deletion_default: DeletionDefault;
  /** Which system wins, per profile field, when the sync finds a difference. */
  field_ownership: Record<OwnedField, FieldOwner>;
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  interval_seconds: 900,
  auto_sync_enabled: true,
  deletion_default: 'delete',
  field_ownership: { ...DEFAULT_FIELD_OWNERSHIP },
};

export class SyncSettingsError extends Error {}

/**
 * The Google action for a delete: the one the admin chose, else the organisation's
 * deletion default. A request without a choice used to mean "keep", whatever the
 * setting said, so a bulk delete left every account active in Google.
 */
export function resolveDeletionAction(requested: unknown, organisationDefault: DeletionDefault): DeletionDefault {
  if (requested === undefined || requested === null || requested === '') return organisationDefault;
  if (!DELETION_DEFAULTS.includes(requested as DeletionDefault)) {
    throw new SyncSettingsError(`google_action must be one of ${DELETION_DEFAULTS.join(', ')}`);
  }
  return requested as DeletionDefault;
}

/**
 * Validate a partial update. Refuses rather than coerces: a setting that silently
 * becomes something else is the failure this module exists to end.
 */
export function validateSyncSettingsPatch(input: unknown): Partial<SyncSettings> {
  if (!input || typeof input !== 'object') throw new SyncSettingsError('Settings must be an object');
  const body = input as Record<string, unknown>;
  const out: Partial<SyncSettings> = {};

  if (body.interval_seconds !== undefined) {
    const n = Number(body.interval_seconds);
    if (!SYNC_INTERVALS.includes(n as (typeof SYNC_INTERVALS)[number])) {
      throw new SyncSettingsError(`interval_seconds must be one of ${SYNC_INTERVALS.join(', ')}`);
    }
    out.interval_seconds = n;
  }
  if (body.auto_sync_enabled !== undefined) {
    if (typeof body.auto_sync_enabled !== 'boolean') throw new SyncSettingsError('auto_sync_enabled must be true or false');
    out.auto_sync_enabled = body.auto_sync_enabled;
  }
  if (body.deletion_default !== undefined) {
    if (!DELETION_DEFAULTS.includes(body.deletion_default as DeletionDefault)) {
      throw new SyncSettingsError(`deletion_default must be one of ${DELETION_DEFAULTS.join(', ')}`);
    }
    out.deletion_default = body.deletion_default as DeletionDefault;
  }
  if (body.field_ownership !== undefined) {
    try {
      out.field_ownership = validateFieldOwnership(body.field_ownership);
    } catch (e) {
      throw new SyncSettingsError(e instanceof FieldOwnershipError ? e.message : 'Invalid field_ownership');
    }
  }
  return out;
}

/**
 * What a read of the settings gives. `needs_saving` true means a row is stored but
 * cannot be read in full: every setting is null then, because none of them can be
 * presented as this organization's choice. Each reader has to decide what it does
 * in that state; nothing falls back to the defaults.
 */
export type SyncSettingsReply =
  | (SyncSettings & { needs_saving: false })
  | ({ [K in keyof SyncSettings]: null } & { needs_saving: true });

/** What a refused sync answers while the stored settings need saving again. */
export const SYNC_SETTINGS_NEED_SAVING =
  'The sync settings have to be saved again before a sync can run. Open Settings > Advanced, set every sync setting and save.';

/** The error code that goes with it. */
export const SYNC_SETTINGS_NEED_SAVING_CODE = 'sync_settings_need_saving';

/** A sync was asked for while the stored settings need saving again. */
export class SyncSettingsNeedSavingError extends Error {
  constructor() {
    super(SYNC_SETTINGS_NEED_SAVING);
  }
}

const isDocument = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every setting a document gives, a field owner as `field_ownership.<field>`. */
function settingNames(document: Record<string, unknown>): string[] {
  return Object.entries(document)
    .filter(([, value]) => value !== undefined && value !== null)
    .flatMap(([name, value]) => (name !== 'field_ownership' ? [name] : isDocument(value) ? settingNames(value).map((field) => `${name}.${field}`) : []));
}

const ALL_SETTINGS = settingNames({ ...DEFAULT_SYNC_SETTINGS });

/** The settings a document leaves out. */
function missingSettings(document: unknown): string[] {
  const given = isDocument(document) ? settingNames(document) : [];
  return ALL_SETTINGS.filter((name) => !given.includes(name));
}

/** A stored value as settings, or why it cannot be read in full. */
function readStored(value: unknown): { settings: SyncSettings } | { missing: string[]; unknown: string[]; reason: string } {
  let document: unknown;
  try {
    document = JSON.parse(String(value));
  } catch {
    return { missing: ALL_SETTINGS, unknown: [], reason: 'not a JSON document' };
  }
  const missing = missingSettings(document);
  const unknown = isDocument(document) ? settingNames(document).filter((name) => !ALL_SETTINGS.includes(name)) : [];
  if (missing.length > 0 || unknown.length > 0) return { missing, unknown, reason: 'not the known set of settings' };
  try {
    return { settings: validateSyncSettingsPatch(document) as SyncSettings };
  } catch (e) {
    return { missing, unknown, reason: e instanceof Error ? e.message : 'a value is not valid' };
  }
}

/**
 * The organization's sync settings: the defaults when nothing was ever stored, the
 * stored ones when the row holds exactly the known settings with valid values, and
 * the `needs_saving` state for any other row. The log names what could not be read.
 */
export async function loadSyncSettings(organizationId: string): Promise<SyncSettingsReply> {
  const res = await db.query(
    'SELECT value FROM organization_settings WHERE organization_id = $1 AND key = $2',
    [organizationId, SYNC_SETTINGS_KEY],
  );
  if (res.rows.length === 0) {
    return { ...DEFAULT_SYNC_SETTINGS, field_ownership: { ...DEFAULT_FIELD_OWNERSHIP }, needs_saving: false };
  }
  const stored = readStored(res.rows[0].value);
  if ('settings' in stored) return { ...stored.settings, needs_saving: false };
  logger.warn('The stored sync settings cannot be read in full; no sync runs until they are saved again', { organizationId, ...stored });
  return { interval_seconds: null, auto_sync_enabled: null, deletion_default: null, field_ownership: null, needs_saving: true };
}

/** Whether a sync has to be refused because the stored settings need saving again. */
export async function syncSettingsNeedSaving(organizationId: string): Promise<boolean> {
  return (await loadSyncSettings(organizationId)).needs_saving;
}

/**
 * Save the settings a request carries over the current ones. While the stored row
 * needs saving again there is nothing to save over, so the request has to carry
 * every setting; what it leaves out is named and nothing is stored.
 */
export async function saveSyncSettings(organizationId: string, input: unknown): Promise<SyncSettingsReply> {
  const patch = validateSyncSettingsPatch(input);
  const { needs_saving: needsSaving, ...current } = await loadSyncSettings(organizationId);
  if (needsSaving) {
    const missing = missingSettings(input);
    if (missing.length > 0) {
      throw new SyncSettingsError(`The sync settings have to be saved in full. Missing: ${missing.join(', ')}`);
    }
  }
  const next = { ...current, ...patch } as SyncSettings;
  await db.query(
    `INSERT INTO organization_settings (organization_id, key, value, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [organizationId, SYNC_SETTINGS_KEY, JSON.stringify(next)],
  );
  return { ...next, needs_saving: false };
}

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
 * Stored values merged over the defaults. A corrupt stored value falls back to
 * defaults, and so does each setting an earlier build stored under another
 * name; the log says so, and saving the Advanced page stores it again.
 */
export async function loadSyncSettings(organizationId: string): Promise<SyncSettings> {
  const res = await db.query(
    'SELECT value FROM organization_settings WHERE organization_id = $1 AND key = $2',
    [organizationId, SYNC_SETTINGS_KEY],
  );
  if (res.rows.length === 0 || !res.rows[0].value) return { ...DEFAULT_SYNC_SETTINGS };
  try {
    const document = JSON.parse(res.rows[0].value);
    const stored = validateSyncSettingsPatch(document);
    const unread = Object.keys(document).filter((key) => !Object.hasOwn(DEFAULT_SYNC_SETTINGS, key));
    if (unread.length > 0) logger.warn('Stored sync settings are not read under these names; the defaults apply', { unread });
    return { ...DEFAULT_SYNC_SETTINGS, ...stored, field_ownership: { ...DEFAULT_FIELD_OWNERSHIP, ...(stored.field_ownership ?? {}) } };
  } catch {
    return { ...DEFAULT_SYNC_SETTINGS };
  }
}

export async function saveSyncSettings(organizationId: string, patch: Partial<SyncSettings>): Promise<SyncSettings> {
  const next = { ...(await loadSyncSettings(organizationId)), ...patch };
  await db.query(
    `INSERT INTO organization_settings (organization_id, key, value, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (organization_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [organizationId, SYNC_SETTINGS_KEY, JSON.stringify(next)],
  );
  return next;
}

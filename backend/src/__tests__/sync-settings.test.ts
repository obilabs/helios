/**
 * The Advanced sync settings were decorative until 2026-09-11: never loaded, never
 * saved (wrong column), never read. These pin the contract the page, the routes and
 * the scheduler now share, and that bad input is refused rather than coerced.
 */
import { describe, it, expect } from '@jest/globals';
import {
  DEFAULT_SYNC_SETTINGS,
  SYNC_INTERVALS,
  validateSyncSettingsPatch,
  SyncSettingsError,
} from '../lib/sync-settings.js';

describe('sync settings', () => {
  it('defaults to every 15 minutes, automatic, delete in the platform, Google owning every field', () => {
    expect(DEFAULT_SYNC_SETTINGS).toEqual({
      interval_seconds: 900,
      auto_sync_enabled: true,
      deletion_default: 'delete',
      field_ownership: { job_title: 'google', department: 'google', manager: 'google', mobile_phone: 'google', work_phone: 'google', location: 'google' },
    });
  });

  it('refuses an ownership map with an unknown owner', () => {
    expect(() => validateSyncSettingsPatch({ field_ownership: { job_title: 'both' } })).toThrow(SyncSettingsError);
  });

  it('accepts exactly the intervals the page offers', () => {
    expect(SYNC_INTERVALS).toEqual([300, 900, 1800, 3600, 14400, 86400]);
    for (const n of SYNC_INTERVALS) expect(validateSyncSettingsPatch({ interval_seconds: n })).toEqual({ interval_seconds: n });
  });

  it('refuses an interval the page does not offer, rather than rounding it', () => {
    expect(() => validateSyncSettingsPatch({ interval_seconds: 60 })).toThrow(SyncSettingsError);
    expect(() => validateSyncSettingsPatch({ interval_seconds: 'soon' })).toThrow(SyncSettingsError);
  });

  it('refuses a non-boolean for automatic sync', () => {
    expect(() => validateSyncSettingsPatch({ auto_sync_enabled: 'false' })).toThrow(SyncSettingsError);
  });

  it('refuses an unknown deletion default', () => {
    expect(() => validateSyncSettingsPatch({ deletion_default: 'archive' })).toThrow(SyncSettingsError);
    expect(validateSyncSettingsPatch({ deletion_default: 'suspend' })).toEqual({ deletion_default: 'suspend' });
  });

  it('keeps only known fields, so the retired syncDirection cannot be stored', () => {
    expect(validateSyncSettingsPatch({ syncDirection: 'bidirectional', auto_sync_enabled: false })).toEqual({ auto_sync_enabled: false });
  });
});

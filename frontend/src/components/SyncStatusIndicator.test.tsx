/** The header's sync stamp: what its details say about the schedule. */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { SyncStatusIndicator } from './SyncStatusIndicator';
import { fakeApi, ok, renderPage } from '../test/renderPage';

const NEEDS_SAVING = { needs_saving: true, interval_seconds: null, auto_sync_enabled: null, deletion_default: null, field_ownership: null, scheduled: false, next_sync_at: null };
const SAVED = { needs_saving: false, interval_seconds: 900, auto_sync_enabled: true, scheduled: true, next_sync_at: null };
const google = { last_sync: new Date().toISOString(), platform_account_count: 3, state: 'completed', error: null };

async function open(schedule: object) {
  fakeApi({ 'GET /api/v1/organization/sync-status': ok({ google, microsoft: null, schedule }) });
  const { user } = renderPage(<SyncStatusIndicator isAdmin />, { permissions: ['admin:full'] });
  await user.click(await screen.findByRole('button', { name: /Google Workspace/ }));
}

describe('the sync stamp', () => {
  it('says sync is paused while the settings need saving again', async () => {
    await open(NEEDS_SAVING);
    expect(screen.getByText('Sync is paused until the sync settings are saved again in Settings > Advanced.')).toBeInTheDocument();
  });

  it('says how often it runs otherwise', async () => {
    await open(SAVED);
    expect(screen.getByText('Sync interval: 15 min')).toBeInTheDocument();
  });
});

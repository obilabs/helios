import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { googleLicenseChoices, type LicenseRow } from './microsoftApi';

const row = (over: Partial<LicenseRow>): LicenseRow => ({
  id: 'g1',
  source: 'google_workspace',
  external_id: 'Google-Apps/1010020027',
  name: 'Google Workspace Business Starter',
  sku_code: null,
  seat_unit: 'seat',
  seat_count: null,
  seats_assigned: 3,
  seats_available: null,
  seat_count_reported_on: null,
  last_synced_at: '2026-12-22T09:30:00.000Z',
  features: [],
  ...over,
});

describe('the Google licences offered in a picker', () => {
  it('offers each Google licence by its SKU and name', () => {
    expect(googleLicenseChoices([row({})])).toEqual([
      { skuId: '1010020027', displayName: 'Google Workspace Business Starter' },
    ]);
  });

  it('leaves out Microsoft licences and rows without a SKU', () => {
    const choices = googleLicenseChoices([
      row({ id: 'm1', source: 'microsoft_365', external_id: '6fd2c87f-b296-42f0-b197-1e91e994b900', name: 'Office 365 E3' }),
      row({ id: 'g2', external_id: 'Google-Apps' }),
      row({ id: 'g3', external_id: '101031/1010310008', name: 'Google Workspace Enterprise Plus' }),
    ]);
    expect(choices).toEqual([{ skuId: '1010310008', displayName: 'Google Workspace Enterprise Plus' }]);
  });

  it("the person slide-out's picker is filled by it, not by the older reply fields", () => {
    const source = readFileSync(
      fileURLToPath(new URL('../components/UserSlideOut.tsx', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('setGInventory(googleLicenseChoices(inv))');
    expect(source).not.toMatch(/l\.provider\s*===\s*'google'/);
  });
});

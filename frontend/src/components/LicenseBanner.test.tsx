import { describe, expect, it, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LicenseBanner } from './LicenseBanner';
import { licenseOptionText, type GoogleLicenseCard } from '../lib/licenseText';
import { formatDateOnly } from '../utils/dateOnly';

const CARD: GoogleLicenseCard = {
  used: 10, total: 10, seat_count_reported_on: '2026-12-19', sku_name: 'An edition', seats_assigned: 12, admin_limit: null,
  sync: { status: 'completed', last_synced_at: '2026-12-22T09:30:00.000Z', error: null },
};
const text = (over: Partial<GoogleLicenseCard>) => {
  const { container } = render(<LicenseBanner google={{ licenses: { ...CARD, ...over } }} microsoft={null} />);
  return container.textContent ?? '';
};

describe('the Google licence banner', () => {
  beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

  it("names Google's total and its date", () => {
    expect(text({})).toContain(`10 licenses assigned, which is the seats Google reported as of ${formatDateOnly('2026-12-19')} (10).`);
  });

  it('names an entered limit as the limit entered in Settings', () => {
    expect(text({ admin_limit: 11, total: null })).toContain('12 licenses assigned, more than the limit entered in Settings (11).');
  });

  it('says nothing when there is neither', () => {
    text({ total: null });
    expect(screen.queryByText(/licenses assigned/)).toBeNull();
  });
});

describe('the Microsoft 365 licence banner', () => {
  it('names the licence that is running out', () => {
    localStorage.clear();
    const licenses = { used: 10, total: 10, provider_total: 10, last_synced_at: '2026-12-22T09:30:00.000Z', sku_name: 'Business Standard' };
    const { container } = render(<LicenseBanner google={null} microsoft={{ connected: true, licenses }} />);
    expect(container.textContent).toContain('Microsoft 365 — Business Standard: all 10 licenses are in use.');
  });
});

describe('a licence in a picker', () => {
  const row = { name: 'An edition', source: 'google_workspace' as const, seats_available: 5, seat_count_reported_on: '2026-12-19' };
  it('dates the seats left, and leaves them out when not known', () => {
    expect(licenseOptionText(row)).toBe(`An edition (Google) - 5 available as of ${formatDateOnly('2026-12-19')}`);
    expect(licenseOptionText({ ...row, seats_available: null, seat_count_reported_on: null })).toBe('An edition (Google)');
  });
});

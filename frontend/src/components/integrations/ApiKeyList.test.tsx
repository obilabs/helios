/**
 * The API keys list, drawn: the status shown for each key. A key the server
 * refuses for what is stored with it says so and is not shown as active.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { ApiKeyList } from './ApiKeyList';
import { fakeApi, ok, renderPage } from '../../test/renderPage';

const KEYS = 'GET /api/v1/organization/api-keys';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NAMES = ['Good', 'Old configuration', 'Old configuration, expiring', 'Old permission', 'Revoked', 'Expired'];
const detail = (n: number, extra: object) => ({
  id: id(n), status: 'active', outdated_permissions: [], outdated_configuration: [], relay_patterns: [],
  vendor_config: null, service_config: null, rate_limit_config: null, ...extra,
});
const OLD = { outdated_configuration: ['vendor_config.contact'] };
const DETAILS = [
  detail(0, {}),
  detail(1, OLD),
  detail(2, { ...OLD, status: 'expiring_soon' }),
  detail(3, { outdated_permissions: ['old:name'] }),
  detail(4, { ...OLD, status: 'revoked' }),
  detail(5, { ...OLD, status: 'expired' }),
];

describe('API keys list', () => {
  it('marks a key that has to be created again, and says what to do', async () => {
    fakeApi({
      [KEYS]: ok(NAMES.map((name, n) => ({
        id: id(n), name, description: null, key_type: 'vendor', key_prefix: `helios_${n}`, scopes: ['people:read'],
        expires_at: null, last_used_at: null, created_at: '2026-12-01T00:00:00.000Z', revoked_at: null,
      }))),
      [`${KEYS}/details`]: ok(DETAILS),
    });
    renderPage(<ApiKeyList organizationId="org-1" onCreateKey={() => undefined} />, { permissions: ['admin:full'] });

    await screen.findByRole('heading', { name: 'Good' });
    const shown = NAMES.map((name) => {
      const card = screen.getByRole('heading', { name }).closest<HTMLElement>('.api-key-card')!;
      return [name, card.querySelector('.status-badge')!.textContent, within(card).queryByText(/Revoke it and create it again/) !== null];
    });
    expect(shown).toEqual([
      ['Good', 'Active', false],
      ['Old configuration', 'Create Again', true],
      ['Old configuration, expiring', 'Create Again', true],
      ['Old permission', 'Create Again', true],
      ['Revoked', 'Revoked', false],
      ['Expired', 'Expired', false],
    ]);
  });
});

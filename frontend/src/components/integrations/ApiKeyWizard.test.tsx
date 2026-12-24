/**
 * The API key wizard, drawn: what it sends to create a key. The request is
 * accepted by the server as sent here (backend small-areas-names.test.ts sends
 * the same bodies to the real route).
 */
import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { ApiKeyWizard } from './ApiKeyWizard';
import { fakeApi, ok, renderPage } from '../../test/renderPage';

const KEYS = 'POST /api/v1/organization/api-keys';
const created = {
  id: '00000000-0000-4000-8000-000000000001', name: 'Key', key_type: 'service', key_prefix: 'helios_1', scopes: ['people:read'],
  is_active: true, expires_at: null, last_used_at: null, created_at: '2026-12-01T00:00:00.000Z', key: 'helios_1_shown_once',
};

function openWizard() {
  const api = fakeApi({ [KEYS]: ok(created, 201) });
  const done = vi.fn();
  const { user } = renderPage(<ApiKeyWizard organizationId="org-1" onClose={() => undefined} onSuccess={done} />, { permissions: ['admin:full'] });
  const next = () => user.click(screen.getByRole('button', { name: /Next/ }));
  const finish = async () => {
    await next();
    await user.click(screen.getByRole('checkbox', { name: /Read People/ }));
    await user.click(screen.getByRole('button', { name: 'Create API Key' }));
    await vi.waitFor(() => expect(done).toHaveBeenCalled());
  };
  return { api, user, finish };
}

describe('API key wizard', () => {
  it('a service key: its expiry and its configuration', async () => {
    const { api, user, finish } = openWizard();
    await user.click(screen.getByRole('button', { name: /Service Key/ }));
    await user.type(screen.getByPlaceholderText(/Automated Daily Sync/), 'Nightly sync');
    await user.type(screen.getByPlaceholderText(/Monitoring System/), 'Payroll');
    await user.type(screen.getByPlaceholderText(/every 4 hours/), 'Sync people');
    await user.selectOptions(screen.getByRole('combobox'), '30');
    await finish();

    expect(api.calls.map((call) => [call.key, call.body])).toEqual([[KEYS, {
      name: 'Nightly sync',
      description: '',
      type: 'service',
      permissions: ['people:read'],
      expires_in_days: 30,
      service_config: { system_name: 'Payroll', purpose: 'Sync people' },
    }]]);
  });

  it('a vendor key: the vendor, its contact and what it must send', async () => {
    const { api, user, finish } = openWizard();
    await user.click(screen.getByRole('button', { name: /Vendor Key/ }));
    await user.type(screen.getByPlaceholderText(/MSP Access/), 'Support desk');
    await user.type(screen.getByPlaceholderText('e.g., ObiLabs MSP'), 'Example Support');
    await user.type(screen.getByPlaceholderText('support@vendor.com'), 'desk@example.com');
    await user.click(screen.getByRole('checkbox', { name: /Require ticket/ }));
    await finish();

    expect(api.calls[0].body).toEqual({
      name: 'Support desk',
      description: '',
      type: 'vendor',
      permissions: ['people:read'],
      expires_in_days: 90,
      vendor_config: {
        vendor_name: 'Example Support', vendor_contact: 'desk@example.com', requires_actor: true, requires_client_reference: true,
      },
    });
  });
});

/**
 * The directory lists show how many people hold each department, location and
 * cost center. The number comes from the `person_count` of the list's
 * `/details` reply and is carried on the row as `person_count` down to the
 * cell, so a rename that misses one step shows 0 here.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { MasterDataSection } from './MasterDataSection';
import { fakeApi, ok, page, renderPage } from '../../test/renderPage';

const T = '2026-12-01T00:00:00.000Z';
const BASE = '/api/v1/organization';

describe('Master data person counts', () => {
  it('shows each list entry with the person_count its details reply gives', async () => {
    const api = fakeApi({
      [`GET ${BASE}/departments`]: page([
        { id: 'd1', name: 'Sales', description: null, parent_id: null, is_active: true, created_at: T },
      ]),
      [`GET ${BASE}/departments/details`]: ok([
        { id: 'd1', org_unit_id: null, org_unit_path: null, auto_sync_to_ou: false, person_count: 7 },
      ]),
      [`GET ${BASE}/locations`]: page([
        {
          id: 'l1', name: 'Head office', code: 'HQ', parent_id: null, parent_name: null, address_line1: null,
          address_line2: null, postal_code: null, timezone: null, is_active: true, created_at: T,
        },
      ]),
      [`GET ${BASE}/locations/details`]: ok([{ id: 'l1', kind: 'headquarters', person_count: 5 }]),
      [`GET ${BASE}/cost-centers`]: page([
        { id: 'c1', code: 'CC-1', name: 'Operations', description: null, is_active: true, created_at: T },
      ]),
      [`GET ${BASE}/cost-centers/details`]: ok([{ id: 'c1', person_count: 3 }]),
    });
    const { user } = renderPage(<MasterDataSection organizationId="org-1" />, { permissions: ['admin:full'] });

    const department = (await screen.findByText('Sales')).closest('.tree-node') as HTMLElement;
    expect(within(department).getByText('7')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Locations' }));
    const location = (await screen.findByText('Head office')).closest('.tree-node') as HTMLElement;
    expect(within(location).getByText('5')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Cost Centers' }));
    const row = (await screen.findByText('Operations')).closest('tr') as HTMLElement;
    expect(within(row).getByText('3')).toBeInTheDocument();

    expect(api.unhandled).toEqual([]);
  });
});

describe('Master data quality list', () => {
  it('shows how many people hold an unmatched value and the suggested match, as the API names them', async () => {
    const api = fakeApi({
      [`GET ${BASE}/departments`]: page([]),
      [`GET ${BASE}/departments/details`]: ok([]),
      [`GET ${BASE}/data-quality/orphans`]: page([
        { field: 'department', value: 'Slaes', person_count: 4, suggested_match: 'Sales', users: [] },
      ]),
    });
    const { user } = renderPage(<MasterDataSection organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: /Data Quality/ }));
    const issue = (await screen.findByText('"Slaes"')).closest('.issue-card') as HTMLElement;
    expect(within(issue).getByText('4 users affected')).toBeInTheDocument();
    expect(within(issue).getByText('Sales')).toBeInTheDocument();
    expect(api.unhandled).toEqual([]);
  });
});

describe('Master data forms send the API\'s field names', () => {
  const body = (api: ReturnType<typeof fakeApi>, key: string) => api.calls.find((c) => c.key === key)?.body;

  it('a new department', async () => {
    const api = fakeApi({
      [`GET ${BASE}/departments`]: page([]),
      [`GET ${BASE}/departments/details`]: ok([]),
      [`POST ${BASE}/departments`]: ok({ id: 'd1' }, 201),
    });
    const { user } = renderPage(<MasterDataSection organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: 'Add Department' }));
    await user.type(screen.getByLabelText('Name *'), 'Engineering');
    await user.type(screen.getByLabelText('Google Org Unit Path'), '/Engineering');
    await user.click(screen.getByLabelText('Auto-sync to Google OU'));
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(body(api, `POST ${BASE}/departments`)).toEqual({
      name: 'Engineering', description: null, parent_id: null, org_unit_path: '/Engineering', auto_sync_to_ou: true,
    }));
  });

  it('an edited location, with its address filled in from the list', async () => {
    const site = {
      code: null, parent_name: null, address_line2: null, timezone: null, is_active: true, created_at: T,
    };
    const api = fakeApi({
      [`GET ${BASE}/departments`]: page([]),
      [`GET ${BASE}/departments/details`]: ok([]),
      [`GET ${BASE}/locations`]: page([
        { ...site, id: 'l1', name: 'East', parent_id: null, address_line1: null, postal_code: null },
        { ...site, id: 'l2', name: 'Tower', parent_id: 'l1', address_line1: '1 Main St', postal_code: 'K1A 0A1' },
      ]),
      [`GET ${BASE}/locations/details`]: ok([{ id: 'l2', kind: 'office', city: 'Ottawa', state_province: 'ON', person_count: 0 }]),
      [`PUT ${BASE}/locations/l2`]: ok({ id: 'l2' }),
    });
    const { user } = renderPage(<MasterDataSection organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: 'Locations' }));
    const parent = (await screen.findByText('East')).closest('.tree-node') as HTMLElement;
    await user.click(within(parent).getAllByRole('button')[0]);
    const row = (await screen.findByText('Tower')).closest('.tree-node') as HTMLElement;
    await user.click(within(row).getByTitle('Edit'));
    await user.click(screen.getByRole('button', { name: 'Update' }));

    await waitFor(() => expect(body(api, `PUT ${BASE}/locations/l2`)).toEqual({
      name: 'Tower', code: null, type: 'office', description: null, parent_id: 'l1', address_line1: '1 Main St',
      city: 'Ottawa', stateProvince: 'ON', postal_code: 'K1A 0A1', country: null, timezone: null,
    }));
  });

  it('a new cost center', async () => {
    const api = fakeApi({
      [`GET ${BASE}/departments`]: page([]),
      [`GET ${BASE}/departments/details`]: ok([]),
      [`GET ${BASE}/cost-centers`]: page([]),
      [`GET ${BASE}/cost-centers/details`]: ok([]),
      [`POST ${BASE}/cost-centers`]: ok({ id: 'c1' }, 201),
    });
    const { user } = renderPage(<MasterDataSection organizationId="org-1" />, { permissions: ['admin:full'] });

    await user.click(await screen.findByRole('button', { name: 'Cost Centers' }));
    await user.click(await screen.findByRole('button', { name: 'Add Cost Center' }));
    await user.type(screen.getByLabelText('Code *'), 'CC-1');
    await user.type(screen.getByLabelText('Name *'), 'Operations');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(body(api, `POST ${BASE}/cost-centers`)).toEqual({
      code: 'CC-1', name: 'Operations', description: null, department_id: null, is_active: true,
    }));
  });
});

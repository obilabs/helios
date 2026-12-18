/**
 * The Rules Engine page, drawn. Its lists need admin:full; a reader reaching
 * the page (the nav hides it, a typed URL does not) is refused by the server,
 * and the page must say so rather than show an empty list or go blank. The
 * fact catalogue is a helper read: its refusal must never take the page down.
 */
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import RulesEnginePage from './RulesEngine';
import { fakeApi, ok, page, refuse, renderPage } from '../test/renderPage';

const CONDITIONS = 'GET /api/v1/automation/conditions';
const RULES = 'GET /api/v1/automation/rules';
const FACTS = 'GET /api/v1/automation/facts';

const READER = ['people:read'];
const ADMIN = ['admin:full'];

const condition = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'is_engineering',
  displayName: 'Is in Engineering',
  description: null,
  conditions: { all: [{ fact: 'department', operator: 'equal', value: 'Engineering' }] },
  nestingDepth: 1,
  usageCount: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const rule = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Engineering group',
  description: null,
  ruleType: 'dynamic_group',
  conditions: { all: [{ condition: 'is_engineering' }] },
  priority: 1,
  isEnabled: true,
  nestingDepth: 1,
  conditionCount: 1,
  config: {},
  lastEvaluatedAt: null,
  lastMatchCount: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const facts = {
  facts: [{ name: 'department', label: 'Department', type: 'string', category: 'Organization' }],
  grouped: { Organization: [{ name: 'department', label: 'Department', type: 'string', category: 'Organization' }] },
  categories: ['Organization'],
};

const notAllowed = () => refuse(403, 'forbidden', 'You do not have permission to do this.');

describe('Rules Engine page', () => {
  it('an admin sees the conditions and, on the Rules tab, the rules', async () => {
    const api = fakeApi({ [CONDITIONS]: page([condition]), [RULES]: page([rule]), [FACTS]: ok(facts) });
    const { user } = renderPage(<RulesEnginePage />, { permissions: ADMIN });

    expect(await screen.findByRole('heading', { name: 'Rules Engine' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Is in Engineering' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Automation Rules/ }));
    expect(screen.getByText('Engineering group')).toBeInTheDocument();

    // Lists are read in pages to the end.
    const read = api.calls.find((c) => c.key === CONDITIONS);
    expect(read?.url).toContain('limit=500');
  });

  it('follows next_cursor so a long list is read to the end', async () => {
    const second = { ...condition, id: '00000000-0000-4000-8000-000000000003', name: 'is_sales', displayName: 'Is in Sales' };
    const api = fakeApi({
      [CONDITIONS]: (call) => (call.url.includes('cursor=') ? page([second]) : page([condition], 'next-page')),
      [RULES]: page([]),
      [FACTS]: ok(facts),
    });
    renderPage(<RulesEnginePage />, { permissions: ADMIN });

    expect(await screen.findByRole('heading', { name: 'Is in Sales' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Is in Engineering' })).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === CONDITIONS)).toHaveLength(2);
  });

  it('a reader is refused: the page stays up and says why, not an empty list', async () => {
    fakeApi({ [CONDITIONS]: notAllowed(), [RULES]: notAllowed(), [FACTS]: notAllowed() });
    const { user } = renderPage(<RulesEnginePage />, { permissions: READER });

    expect(await screen.findByRole('heading', { name: 'Rules Engine' })).toBeInTheDocument();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('The conditions could not be loaded: You do not have permission to do this.');
    expect(screen.queryByRole('heading', { name: 'No Named Conditions' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Automation Rules/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('The rules could not be loaded: You do not have permission to do this.');
  });

  it('a refused fact catalogue does not blank the page; the lists still show', async () => {
    fakeApi({ [CONDITIONS]: page([condition]), [RULES]: page([rule]), [FACTS]: notAllowed() });
    renderPage(<RulesEnginePage />, { permissions: ADMIN });

    expect(await screen.findByRole('heading', { name: 'Is in Engineering' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a failed rules read leaves the conditions on the page', async () => {
    fakeApi({ [CONDITIONS]: page([condition]), [RULES]: refuse(500, 'internal_error', 'Failed to list rules'), [FACTS]: ok(facts) });
    const { user } = renderPage(<RulesEnginePage />, { permissions: ADMIN });

    expect(await screen.findByRole('heading', { name: 'Is in Engineering' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Automation Rules/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('Failed to list rules');
  });

  it('an admin turns a rule off; a refused change is said and the rule stays on', async () => {
    let refuseChange = false;
    const api = fakeApi({
      [CONDITIONS]: page([]),
      [RULES]: page([rule]),
      [FACTS]: ok(facts),
      [`PUT /api/v1/automation/rules/${rule.id}`]: () =>
        refuseChange ? notAllowed() : ok({ rule: { ...rule, isEnabled: false }, validation: { valid: true, errors: [], warnings: [] } }),
    });
    const { user } = renderPage(<RulesEnginePage />, { permissions: ADMIN });

    await user.click(await screen.findByRole('button', { name: /Automation Rules/ }));
    await user.click(screen.getByTitle('Disable'));
    expect(await screen.findByTitle('Enable')).toBeInTheDocument();
    expect(api.calls.find((c) => c.key.startsWith('PUT'))?.body).toEqual({ isEnabled: false });

    refuseChange = true;
    await user.click(screen.getByTitle('Enable'));
    expect(await screen.findByText('You do not have permission to do this.')).toBeInTheDocument();
    expect(screen.getByTitle('Enable')).toBeInTheDocument();
  });

  it('deletes an unused condition after confirming', async () => {
    const api = fakeApi({
      [CONDITIONS]: page([{ ...condition, usageCount: 0 }]),
      [RULES]: page([]),
      [FACTS]: ok(facts),
      [`DELETE /api/v1/automation/conditions/${condition.id}`]: ok({ deleted: true, id: condition.id }),
    });
    const { user } = renderPage(<RulesEnginePage />, { permissions: ADMIN });

    const card = (await screen.findByRole('heading', { name: 'Is in Engineering' })).closest('.condition-card') as HTMLElement;
    await user.click(within(card).getByTitle('Delete'));
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(api.called(`DELETE /api/v1/automation/conditions/${condition.id}`)).toBe(true);
    await screen.findByRole('heading', { name: 'No Named Conditions' });
  });
});

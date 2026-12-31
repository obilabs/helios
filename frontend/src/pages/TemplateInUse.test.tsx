/** Deleting a template that something still needs: the page says what, and the template stays. */
import { expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import OffboardingTemplates from './OffboardingTemplates';
import OnboardingTemplates from './OnboardingTemplates';
import { fakeApi, page, renderPage } from '../test/renderPage';

it.each([['offboarding', OffboardingTemplates], ['onboarding', OnboardingTemplates]] as const)('%s', async (kind, Page) => {
  const TEMPLATES = `/api/v1/lifecycle/${kind}-templates`;
  const message = 'This template was not deleted, because something still needs it: the request for ann@example.com. Cancel that first, or let it finish.';
  const api = fakeApi({
    [`GET ${TEMPLATES}`]: page([{ id: 't1', name: 'Needed', is_active: true, is_default: false }]),
    'GET /api/v1/organization/departments': page([]), 'GET /api/v1/organization/departments/details': page([]),
    [`DELETE ${TEMPLATES}/t1`]: () => ({ status: 409, body: { error: { code: 'template_in_use', message, details: { waiting: [] } } } }),
  });
  const { user } = renderPage(<Page organizationId="org-1" />, { permissions: ['admin:full'] });
  await screen.findByText('Needed');
  await user.click(screen.getByTitle('Delete template'));
  await user.click(await screen.findByRole('button', { name: 'Delete' }));
  expect(await screen.findByText(message)).toBeInTheDocument();
  expect(screen.queryByText('Delete Template')).toBeNull();
  expect(screen.getByText('Needed')).toBeInTheDocument();
  expect(api.calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
});

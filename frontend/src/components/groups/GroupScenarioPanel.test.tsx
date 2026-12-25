/**
 * What a person reads about a group scenario, drawn: the explainer and the
 * technical details before the group is made, and the result after. Google's
 * own setting names are shown as they are.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { GroupScenarioPanel } from './GroupScenarioPanel';
import { GroupScenarioResult } from './GroupScenarioResult';
import type { GroupScenario } from '../../hooks/queries/useGroupScenarios';
import { fakeApi, renderPage } from '../../test/renderPage';

const scenario: GroupScenario = {
  key: 'inbox', name: 'Contact inbox', summary: '', user_story: 'As a team lead', what_happens: ['Mail arrives'], outside_senders_see: 'A bounce-free address',
  members_see: 'Every message', settings: { whoCanJoin: 'INVITED_CAN_JOIN' }, member_delivery: { MEMBER: 'DIGEST' }, suggested_aliases: ['hello'],
  manual_steps: ['Turn on the footer'], kb_api_notes: ['The API differs here'], email_checklist: ['Send a test'], accepts_external_mail: true,
  source: 'builtin', disabled: false, base_key: null, needs_settings_scope: true,
  settings_detail: [{ field: 'whoCanJoin', value: 'INVITED_CAN_JOIN', label: 'Who can join', value_label: 'Only invited people', location: 'Access' }],
  member_delivery_detail: [{ role: 'MEMBER', value: 'DIGEST', value_label: 'One daily summary' }],
};

describe('a group scenario', () => {
  it('is explained, with every setting it applies', async () => {
    fakeApi({});
    const scope = { canApplySettings: true, tone: 'success' as const, message: null };
    const { user } = renderPage(
      <GroupScenarioPanel scenarios={[scenario]} loading={false} loadError={null} scope={scope} selectedKey="inbox" onSelect={() => {}} />,
      { permissions: ['groups:write'] },
    );
    for (const text of ['As a team lead', 'Mail arrives', 'A bounce-free address', 'Every message']) expect(screen.getByText(text)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Technical details/ }));
    for (const text of ['Only invited people', 'whoCanJoin = INVITED_CAN_JOIN', 'Turn on the footer', 'The API differs here']) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.getByText(/One daily summary/)).toBeInTheDocument();
    expect(screen.getByText(/hello@/)).toBeInTheDocument();
  });

  it('the result lists what is left to do by hand', () => {
    renderPage(
      <GroupScenarioResult result={{
        outcome: 'verified', scenario_key: 'inbox', group: { id: 'g', email: 'team@example.com' }, steps: [], mismatches: [], warnings: [],
        manual_steps: ['Turn on the footer'], email_checklist: ['Send a test'],
      }} />,
      { permissions: ['groups:write'] },
    );
    expect(screen.getByText('Turn on the footer')).toBeInTheDocument();
    expect(screen.getByText('Send a test')).toBeInTheDocument();
  });
});

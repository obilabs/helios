/**
 * The campaign editor, drawn. A new campaign is created once: when a later
 * step fails (adding an assignment, the launch), pressing Save or Launch
 * again updates that campaign and adds only what was not added, instead of
 * creating a second campaign.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import CampaignEditor from './CampaignEditor';
import { fakeApi, ok, page, refuse, renderPage, type FakeCall, type FakeReply } from '../../test/renderPage';

const CAMPAIGN_ID = '00000000-0000-4000-8000-0000000000c1';
const CAMPAIGNS = 'POST /api/v1/signatures/campaigns';
const UPDATE = `PUT /api/v1/signatures/campaigns/${CAMPAIGN_ID}`;
const ASSIGN = `POST /api/v1/signatures/campaigns/${CAMPAIGN_ID}/assignments`;
const LAUNCH = `POST /api/v1/signatures/campaigns/${CAMPAIGN_ID}/launch`;

const TEMPLATE = {
  id: '00000000-0000-4000-8000-0000000000a1',
  name: 'Standard',
  description: 'The usual one',
  html_content: '<p>Pat</p>',
  is_active: true,
  is_default: true,
};

/** Answers `replies` in order, then the last one for every later call. */
function inTurn(...replies: FakeReply[]) {
  let n = 0;
  return (_call: FakeCall): FakeReply => replies[Math.min(n++, replies.length - 1)];
}

const count = (api: { calls: FakeCall[] }, key: string) => api.calls.filter((c) => c.key === key).length;

/** Fill in the details, pick the template and add the whole organization as the audience. */
async function fillIn(user: ReturnType<typeof renderPage>['user'], container: HTMLElement) {
  await user.type(screen.getByPlaceholderText('e.g., Holiday Promotion 2025'), 'Winter');
  const [start, end] = Array.from(container.querySelectorAll('input[type="date"]'));
  fireEvent.change(start, { target: { value: '2030-01-01' } });
  fireEvent.change(end, { target: { value: '2030-02-01' } });
  await user.click(screen.getByRole('button', { name: /Next/ }));
  await user.click(await screen.findByText('Standard'));
  await user.click(screen.getByRole('button', { name: /Next/ }));
  await user.click(await screen.findByRole('button', { name: /Entire Organization/ }));
  await user.click(await screen.findByRole('button', { name: /All Users in Organization/ }));
}

describe('CampaignEditor: a retry after a failed step', () => {
  it('Save Draft again updates the campaign it created and adds the assignment once', async () => {
    const api = fakeApi({
      'GET /api/v1/signatures/templates': page([TEMPLATE]),
      [CAMPAIGNS]: ok({ id: CAMPAIGN_ID }, 201),
      [UPDATE]: ok({ id: CAMPAIGN_ID }),
      [ASSIGN]: inTurn(refuse(500, 'internal_error', 'Failed to add campaign assignment'), ok({ id: 'asg-1' }, 201)),
    });
    const onSave = vi.fn();
    const { user, container } = renderPage(<CampaignEditor onClose={() => {}} onSave={onSave} />, {
      permissions: ['signatures:write'],
    });

    await fillIn(user, container);
    await user.click(screen.getByRole('button', { name: /Save Draft/ }));
    expect(await screen.findByText('Failed to add campaign assignment')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /Save Draft/ }));
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    expect(count(api, CAMPAIGNS)).toBe(1);
    expect(count(api, UPDATE)).toBe(1);
    expect(count(api, ASSIGN)).toBe(2);
  });

  it('Launch again does not create a second campaign or add the audience twice', async () => {
    const api = fakeApi({
      'GET /api/v1/signatures/templates': page([TEMPLATE]),
      [CAMPAIGNS]: ok({ id: CAMPAIGN_ID }, 201),
      [UPDATE]: ok({ id: CAMPAIGN_ID }),
      [ASSIGN]: ok({ id: 'asg-1' }, 201),
      [LAUNCH]: inTurn(
        refuse(409, 'invalid_status', 'Only a draft or scheduled campaign can be launched.'),
        ok({ campaign: { id: CAMPAIGN_ID, status: 'scheduled' }, queued_person_count: 0 }),
      ),
    });
    const onSave = vi.fn();
    const { user, container } = renderPage(<CampaignEditor onClose={() => {}} onSave={onSave} />, {
      permissions: ['signatures:write'],
    });

    await fillIn(user, container);
    await user.click(screen.getByRole('button', { name: /Next/ }));
    await user.click(await screen.findByRole('button', { name: /Launch Campaign/ }));
    expect(await screen.findByText('Only a draft or scheduled campaign can be launched.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Launch Campaign/ }));
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    expect(count(api, CAMPAIGNS)).toBe(1);
    expect(count(api, UPDATE)).toBe(1);
    expect(count(api, ASSIGN)).toBe(1);
    expect(count(api, LAUNCH)).toBe(2);
  });
});

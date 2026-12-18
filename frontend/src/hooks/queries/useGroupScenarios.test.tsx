/**
 * The group scenario calls on core's reply shapes: the list is read to the
 * end, a 207 is a result to show (not an error), and a validation refusal
 * names each field's problem.
 */
import { describe, expect, it } from 'vitest';
import { createGroupFromScenario, fetchGroupScenarios } from './useGroupScenarios';
import { fakeApi, page } from '../../test/renderPage';

const LIST = 'GET /api/v1/group-scenarios';
const CREATE = 'POST /api/v1/group-scenarios/team-mailbox/groups';

describe('group scenario calls', () => {
  it('reads every page of scenarios', async () => {
    const api = fakeApi({
      [LIST]: (call) => (call.url.includes('cursor=') ? page([{ key: 'b' }]) : page([{ key: 'a' }], 'next')),
    });
    expect((await fetchGroupScenarios()).map((s) => s.key)).toEqual(['a', 'b']);
    expect(api.calls).toHaveLength(2);
  });

  it('answers a 207 as a result whose outcome says what differed', async () => {
    fakeApi({ [CREATE]: { status: 207, body: { data: { outcome: 'mismatch', group: { email: 'x@example.com' }, mismatches: [{ field: 'whoCanJoin' }] } } } });
    const result = await createGroupFromScenario({ scenarioKey: 'team-mailbox', email: 'x@example.com', name: 'X' } as never);
    expect(result.outcome).toBe('mismatch');
  });

  it('a validation refusal throws one error naming each field problem', async () => {
    fakeApi({
      [CREATE]: {
        status: 400,
        body: { error: { code: 'validation_failed', message: 'The group could not be created.', details: { fields: [{ field: 'email', message: 'Email is required.' }] } } },
      },
    });
    await expect(createGroupFromScenario({ scenarioKey: 'team-mailbox' } as never)).rejects.toThrow(
      'The group could not be created. Email is required.',
    );
  });
});

/**
 * The group rule service on core groups. Rules are core group_rules with
 * Helios's options beside them; matching people and applying the rules is
 * done by the database (helios_group_rule_people, helios_evaluate_group), so
 * what is checked here is what the service sends. How each operator matches
 * is in db/groups-on-core.db.test.ts, against a real database.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';

const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({
  db: { query: mockQuery, inTransaction: (work: () => Promise<unknown>) => work() },
}));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { dynamicGroupService } = await import('../services/dynamic-group.service.js');

const GROUP = '22222222-2222-4222-8222-222222222222';
const rule = { id: 'rule-1', groupId: GROUP, field: 'department', operator: 'equals', value: 'Sales',
  caseSensitive: false, includeNested: false, sortOrder: 1 };
const calls = () => mockQuery.mock.calls.map(([text, params]) => ({ text: String(text), params: params as unknown[] }));

describe('dynamicGroupService', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('getRules reads core group_rules with the options, in order', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [rule] });
    expect(await dynamicGroupService.getRules(GROUP)).toEqual([rule]);
    const [q] = calls();
    expect(q!.text).toMatch(/FROM group_rules r LEFT JOIN helios_group_rule_options o/);
    expect(q!.text).toMatch(/ORDER BY r\.sort_order/);
    expect(q!.params).toEqual([GROUP]);
  });

  it('addRule writes the rule and its options, then reads it back', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'rule-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ ...rule, caseSensitive: true }] });
    const out = await dynamicGroupService.addRule(GROUP, { field: 'department', operator: 'equals', value: 'Sales', caseSensitive: true }, 'admin-1');
    expect(out.caseSensitive).toBe(true);
    const [insert, options] = calls();
    expect(insert!.text).toMatch(/INSERT INTO group_rules/);
    expect(insert!.params).toEqual([GROUP, 'department', 'equals', 'Sales', 'admin-1']);
    expect(options!.text).toMatch(/INSERT INTO helios_group_rule_options/);
    expect(options!.params).toEqual(['rule-1', true, false]);
  });

  it('addRule and updateRule refuse a field or operator not on the list, and write nothing', async () => {
    await expect(dynamicGroupService.addRule(GROUP, { field: 'password_hash' as any, operator: 'equals', value: 'x' }))
      .rejects.toThrow(/Unknown rule field/);
    await expect(dynamicGroupService.updateRule(GROUP, 'rule-1', { operator: 'drop' as any }))
      .rejects.toThrow(/Unknown rule field/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('updateRule changes only a rule of this group, and answers null for another', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await dynamicGroupService.updateRule(GROUP, 'rule-9', { value: 'Support' })).toBeNull();
    const [update] = calls();
    expect(update!.text).toMatch(/WHERE id = \$5 AND group_id = \$6/);
    expect(update!.params.slice(4)).toEqual(['rule-9', GROUP]);
    expect(calls()).toHaveLength(1);
  });

  it('deleteRule deletes only a rule of this group', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'rule-1' }] });
    expect(await dynamicGroupService.deleteRule(GROUP, 'rule-1')).toBe(true);
    expect(calls()[0]!.params).toEqual(['rule-1', GROUP]);
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await dynamicGroupService.deleteRule(GROUP, 'rule-2')).toBe(false);
  });

  it('evaluateRules asks the database who matches, and reads them only when asked', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ids: ['p1', 'p2'] }] });
    const counted = await dynamicGroupService.evaluateRules(GROUP);
    expect([counted.matchingUserCount, counted.matchingUsers]).toEqual([2, undefined]);
    expect(calls()[0]!.text).toMatch(/helios_group_rule_people\(\$1\)/);
    expect(calls()).toHaveLength(1);

    mockQuery.mockReset();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ ids: ['p1'] }] })
      .mockResolvedValueOnce({ rows: [{ id: 'p1', email: 'a@x.test', firstName: 'A', lastName: 'B' }] });
    const listed = await dynamicGroupService.evaluateRules(GROUP, { returnUsers: true, limit: 5 });
    expect(listed.matchingUsers).toHaveLength(1);
    expect(calls()[1]!.params).toEqual([['p1'], 5]);
  });

  it('evaluateRules with no rules matches nobody', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ids: [] }] });
    const out = await dynamicGroupService.evaluateRules(GROUP, { returnUsers: true });
    expect([out.matchingUserCount, out.matchingUsers]).toEqual([0, []]);
  });

  it('applyRules goes through the audited evaluation', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ added: 2, removed: 1, unchanged: 4 }] });
    const out = await dynamicGroupService.applyRules(GROUP, 'admin-1', { reason: 'test' });
    expect(out).toEqual({ added: 2, removed: 1, unchanged: 4 });
    expect(calls()[0]!.text).toMatch(/helios_evaluate_group\(\$1, \$2, \$3::jsonb\)/);
    expect(calls()[0]!.params.slice(0, 2)).toEqual([GROUP, 'admin-1']);
  });

  it('setMembershipType: assigned or dynamic, and/or, minutes (0 = only by hand)', async () => {
    await dynamicGroupService.setMembershipType(GROUP, 'dynamic', { ruleLogic: 'or', refreshIntervalMinutes: 0 });
    expect(calls()[0]!.text).toMatch(/UPDATE groups SET/);
    expect(calls()[0]!.params).toEqual(['dynamic', 'or', 0, GROUP]);
    await dynamicGroupService.setMembershipType(GROUP, 'assigned');
    expect(calls()[1]!.params).toEqual(['assigned', null, null, GROUP]);
  });
});

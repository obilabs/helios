import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { RULE_FIELD_COLUMNS, RULE_OPERATORS, isRuleField, isRuleOperator } from '../lib/group-rule-fields.js';

// A rule field becomes a column name in the query text, so only the listed
// fields may reach it, in the routes and in the service.

const mockQuery = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
const { dynamicGroupService } = await import('../services/dynamic-group.service.js');

describe('rule-based group fields', () => {
  it('accepts the listed fields and operators only', () => {
    expect(isRuleField('department')).toBe(true);
    expect(isRuleField('reports_to')).toBe(true);
    expect(isRuleField('custom_field')).toBe(false);
    expect(isRuleField('password_hash')).toBe(false);
    expect(isRuleField('department) OR (1=1')).toBe(false);
    expect(isRuleField('constructor')).toBe(false);
    expect(isRuleField(undefined)).toBe(false);
    expect(isRuleOperator('equals')).toBe(true);
    expect(isRuleOperator('drop')).toBe(false);
  });

  it('maps every field to a plain column name', () => {
    for (const column of Object.values(RULE_FIELD_COLUMNS)) {
      expect(column).toMatch(/^[a-z_]+$/);
    }
    expect(RULE_OPERATORS.length).toBe(13);
  });

  describe('evaluation', () => {
    beforeEach(() => mockQuery.mockReset());

    it('never puts an unlisted field into a query', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [
          { id: 'rule-1', accessGroupId: 'g', field: 'password_hash', operator: 'is_not_empty', value: '', caseSensitive: false, includeNested: false, sortOrder: 1 },
        ],
      });
      mockQuery.mockResolvedValue({ rows: [] });

      await dynamicGroupService.evaluateRules('g').catch((): void => undefined);

      const texts = mockQuery.mock.calls.map(call => String(call[0]));
      expect(texts.some(text => text.includes('password_hash'))).toBe(false);
    });
  });
});

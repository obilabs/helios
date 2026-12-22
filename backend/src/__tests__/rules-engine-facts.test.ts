/**
 * The facts an automation rule may name. A rule naming anything else is
 * refused when it is validated and fails when it is evaluated: a rule saved
 * with a retired fact must not quietly match nobody. The person facts are
 * `personType` (staff or contact) and `hasGuestAccount`.
 */
import { describe, it, expect, jest } from '@jest/globals';

const mockQuery = jest.fn<(text: string, params?: unknown[]) => Promise<{ rows: any[] }>>(async () => ({ rows: [] }));
jest.unstable_mockModule('../database/connection.js', () => ({ db: { query: mockQuery } }));
jest.unstable_mockModule('../utils/logger.js', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const { rulesEngineService, RULE_FACTS, isRuleFact, unknownRuleFacts } = await import('../services/rules-engine.service.js');

describe('rule facts', () => {
  it('every fact the rule editor offers is a rule fact', () => {
    const offered = rulesEngineService.getAvailableFacts().map((f) => f.fact);
    for (const fact of offered) expect(RULE_FACTS.has(fact)).toBe(true);
    expect(offered).toEqual(expect.arrayContaining(['personType', 'hasGuestAccount']));
  });

  it('the retired person fact is not one', () => {
    expect(isRuleFact('userType')).toBe(false); // vocabulary-allow: the retired fact must be refused
    expect(isRuleFact('custom_badge_colour')).toBe(true);
    expect(unknownRuleFacts({ any: [
      { fact: 'personType', operator: 'equal', value: 'contact' },
      { all: [{ fact: 'userType', operator: 'equal', value: 'guest' }] }, // vocabulary-allow
    ] } as any)).toEqual(['userType']); // vocabulary-allow
  });

  it('validation names the unknown field', async () => {
    const result = await rulesEngineService.validateConditions('org-1', {
      all: [{ fact: 'userType', operator: 'equal', value: 'guest' }], // vocabulary-allow
    } as any);
    expect(result.valid).toBe(false);
    expect(result.errors.join(' ')).toContain('Unknown field "userType"'); // vocabulary-allow
  });

  it('the new facts validate', async () => {
    const result = await rulesEngineService.validateConditions('org-1', { all: [
      { fact: 'personType', operator: 'equal', value: 'staff' },
      { fact: 'hasGuestAccount', operator: 'equal', value: false },
    ] } as any);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });
});

/**
 * The group rule allow-list is held twice: RULE_FIELD_COLUMNS and
 * RULE_OPERATORS in lib/group-rule-fields.ts (checked when a rule is saved)
 * and helios_group_rule_columns() / helios_group_rule_operators() in
 * init.sql (checked when a rule is evaluated). They must be the same.
 * The database refusing an unlisted field when it evaluates a rule is in
 * db/groups-on-core.db.test.ts.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { RULE_FIELD_COLUMNS, RULE_OPERATORS, isRuleField, isRuleOperator } from '../lib/group-rule-fields.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const INIT_SQL = readFileSync(join(HERE, '..', '..', 'database', 'init.sql'), 'utf8');

function functionBody(name: string): string {
  const m = new RegExp(`CREATE FUNCTION public\\.${name}\\(\\)[\\s\\S]*?AS (\\$\\w*\\$)([\\s\\S]*?)\\1`).exec(INIT_SQL);
  if (!m) throw new Error(`${name} not found in init.sql`);
  return m[2]!;
}

describe('Group rule fields and operators match the database', () => {
  it('fields and the column each matches', () => {
    const json = /'(\{[\s\S]*?\})'::jsonb/.exec(functionBody('helios_group_rule_columns'))?.[1];
    expect(json).toBeDefined();
    expect(JSON.parse(json!)).toEqual({ ...RULE_FIELD_COLUMNS });
  });

  it('operators', () => {
    const list = /ARRAY\[([\s\S]*?)\]/.exec(functionBody('helios_group_rule_operators'))?.[1] ?? '';
    const sqlOperators = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(sqlOperators).toEqual([...RULE_OPERATORS]);
  });

  it('refuses a field or operator not on the list', () => {
    expect(isRuleField('department_id')).toBe(true);
    expect(isRuleField('reports_to')).toBe(true);
    expect(isRuleField('person_type')).toBe(true);
    expect(isRuleField('has_guest_account')).toBe(true);
    // The retired four-value field is gone: a saved rule naming it is refused.
    expect(isRuleField('user_type')).toBe(false); // vocabulary-allow: the retired rule field
    expect(isRuleField('password_hash')).toBe(false);
    expect(isRuleField('custom_field')).toBe(false);
    expect(isRuleField('department) OR (1=1')).toBe(false);
    expect(isRuleField('constructor')).toBe(false);
    expect(isRuleField(undefined)).toBe(false);
    expect(isRuleOperator('regex')).toBe(true);
    expect(isRuleOperator('drop')).toBe(false);
  });

  it('maps every field to a plain column name', () => {
    for (const column of Object.values(RULE_FIELD_COLUMNS)) {
      expect(column).toMatch(/^[a-z_]+$/);
    }
  });
});

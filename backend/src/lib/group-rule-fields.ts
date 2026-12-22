// The fields and operators a group rule may use. A rule field names a column
// of the person_directory view and that column name goes into the query text,
// so only the fields listed here are accepted. The database holds the same
// lists, helios_group_rule_columns() and helios_group_rule_operators() in
// init.sql, and refuses any other field or operator when it evaluates a rule;
// src/__tests__/group-rule-fields.test.ts fails when the two differ.

import type { DynamicGroupField, DynamicGroupOperator } from '../services/dynamic-group.service.js';
/** The person attribute each rule field matches. Only these fields are accepted. */
export const RULE_FIELD_COLUMNS: Readonly<Record<string, string>> = Object.freeze({
  department: 'department',
  department_id: 'department_id',
  location: 'location',
  location_id: 'location_id',
  job_title: 'job_title_name',
  reports_to: 'reports_to_id',
  manager_id: 'reports_to_id',
  org_unit_path: 'organizational_unit',
  employee_type: 'employment_type_name',
  person_type: 'person_type',
  has_guest_account: 'has_guest_account',
  cost_center: 'cost_center_name',
  email: 'email',
});

export const RULE_OPERATORS: readonly DynamicGroupOperator[] = Object.freeze([
  'equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with',
  'regex', 'in_list', 'not_in_list', 'is_empty', 'is_not_empty', 'is_under', 'is_not_under',
]);

export function isRuleField(field: unknown): field is DynamicGroupField {
  return typeof field === 'string' && Object.prototype.hasOwnProperty.call(RULE_FIELD_COLUMNS, field);
}

export function isRuleOperator(operator: unknown): operator is DynamicGroupOperator {
  return typeof operator === 'string' && (RULE_OPERATORS as readonly string[]).includes(operator);
}

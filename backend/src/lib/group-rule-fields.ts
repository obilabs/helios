// The fields and operators a rule-based group rule may use. A rule field names
// a column of organization_users and that column name goes into the query
// text, so the service and the routes accept only the fields listed here.
// The database checks the same lists (migration 121).

import type { DynamicGroupField, DynamicGroupOperator } from '../services/dynamic-group.service.js';
/** The person attribute each rule field matches. Only these fields are accepted. */
export const RULE_FIELD_COLUMNS: Readonly<Record<string, string>> = Object.freeze({
  department: 'department',
  department_id: 'department_id',
  location: 'location',
  location_id: 'location_id',
  job_title: 'job_title',
  reports_to: 'reporting_manager_id',
  manager_id: 'reporting_manager_id',
  org_unit_path: 'organizational_unit',
  employee_type: 'employee_type',
  user_type: 'user_type',
  cost_center: 'cost_center',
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

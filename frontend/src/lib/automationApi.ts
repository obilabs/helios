/**
 * The automation routes (named conditions, rules, the fact catalogue) and the
 * data quality orphan list on core's reply shapes: `{ data }`,
 * `{ data, next_cursor }` and `{ error: { code, message, details? } }` (read
 * by `api()`, which throws ApiError on a refusal). The one place the screens
 * call them; lists are read to the end.
 */
import { api, apiAll } from '../config/api';

export const AUTOMATION_CONDITIONS_PATH = '/api/v1/automation/conditions';
export const AUTOMATION_RULES_PATH = '/api/v1/automation/rules';
export const AUTOMATION_FACTS_PATH = '/api/v1/automation/facts';
export const AUTOMATION_VALIDATE_PATH = '/api/v1/automation/validate';
export const DATA_QUALITY_ORPHANS_PATH = '/api/v1/organization/data-quality/orphans';

const PAGE = 500;

/** `path` with `limit=500` and the given query, for apiAll. */
function listPath(path: string, query: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams({ limit: String(PAGE) });
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, value);
  }
  return `${path}?${params}`;
}

const conditionPath = (id: string): string => `${AUTOMATION_CONDITIONS_PATH}/${encodeURIComponent(id)}`;
const rulePath = (id: string): string => `${AUTOMATION_RULES_PATH}/${encodeURIComponent(id)}`;

/** Every named condition, by display name. */
export const listNamedConditions = <T = unknown>(): Promise<T[]> =>
  apiAll<T>(listPath(AUTOMATION_CONDITIONS_PATH));

/** Every rule (of one type when `ruleType` is given), highest priority first. */
export const listAutomationRules = <T = unknown>(ruleType?: string): Promise<T[]> =>
  apiAll<T>(listPath(AUTOMATION_RULES_PATH, { ruleType }));

export interface FactCatalogue<F = unknown> {
  facts: F[];
  grouped: Record<string, F[]>;
  categories: string[];
}

/** The facts a condition may test, also grouped by category. One reply: a fixed catalogue, not a stored list. */
export const getAutomationFacts = <F = unknown>(): Promise<FactCatalogue<F>> =>
  api<FactCatalogue<F>>(AUTOMATION_FACTS_PATH);

export const deleteNamedCondition = (id: string): Promise<unknown> =>
  api(conditionPath(id), { method: 'DELETE' });

export const deleteAutomationRule = (id: string): Promise<unknown> =>
  api(rulePath(id), { method: 'DELETE' });

/** Turn a rule on or off; answers `{ rule, validation }`. */
export const setAutomationRuleEnabled = (id: string, isEnabled: boolean): Promise<unknown> =>
  api(rulePath(id), { method: 'PUT', json: { isEnabled } });

/** Run one rule against sample facts. */
export const testAutomationRule = (id: string, facts: unknown): Promise<{ matched: boolean; evaluationTimeMs: number; events: unknown[] }> =>
  api(`${rulePath(id)}/test`, { method: 'POST', json: { facts } });

export interface ConditionValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/** Check a condition tree without saving it. */
export const validateAutomationConditions = (conditions: unknown): Promise<ConditionValidation> =>
  api<ConditionValidation>(AUTOMATION_VALIDATE_PATH, { method: 'POST', json: { conditions } });

/** Every orphaned value (department, location, cost centre) people hold that master data does not. */
export const listDataQualityOrphans = <T = unknown>(): Promise<T[]> =>
  apiAll<T>(listPath(DATA_QUALITY_ORPHANS_PATH));

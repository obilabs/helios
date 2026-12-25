/**
 * TanStack Query hooks for group scenarios (D-048).
 *
 * Scenario definitions come from the API (backend/src/config/group-scenarios.ts
 * is the single source of truth); nothing here repeats them. Every hook is inert
 * while the `directory.group_scenarios` preview flag is off.
 *
 * Creating a group from a scenario answers 201 only when Google's read-back
 * matched. A 207 carries the created group plus the failed steps and mismatches
 * (`outcome` "partial" or "mismatch"); `createGroupFromScenario` returns it as a
 * result (not an exception) so the UI must show it, and throws only when
 * nothing was created. The routes answer core's reply shapes (`api()`).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api, apiAll, messageOf } from '../../config/api';
import { useFeatureFlags } from '../../contexts/FeatureFlagsContext';

export const GROUP_SCENARIOS_FLAG = 'directory.group_scenarios';

export type MemberRole = 'OWNER' | 'MANAGER' | 'MEMBER';

export interface ScenarioSettingRow {
  field: string;
  value: string;
  label: string;
  value_label: string;
  location: string;
}

export interface GroupScenario {
  key: string;
  name: string;
  summary: string;
  kb_recipe?: string;
  user_story: string;
  what_happens: string[];
  outside_senders_see: string;
  members_see: string;
  settings: Record<string, string>;
  member_delivery: Partial<Record<MemberRole, string>>;
  suggested_aliases: string[];
  manual_steps: string[];
  kb_api_notes: string[];
  email_checklist: string[];
  accepts_external_mail: boolean;
  source: 'builtin' | 'custom';
  disabled: boolean;
  base_key: string | null;
  settings_detail: ScenarioSettingRow[];
  member_delivery_detail: Array<{ role: MemberRole; value: string; value_label: string }>;
  needs_settings_scope: boolean;
}

export interface ScenarioStatus {
  google_configured: boolean;
  settings_scope: { state: 'authorised' | 'not_authorised' | 'unknown'; scope: string; message?: string } | null;
}

export interface ScenarioStep {
  step: 'create_group' | 'apply_settings' | 'add_aliases' | 'add_members' | 'read_back';
  status: 'ok' | 'failed' | 'skipped';
  detail?: string;
}

export interface ScenarioMismatch {
  area: 'settings' | 'alias' | 'member';
  field: string;
  expected: string;
  actual: string | null;
}

export interface CreateFromScenarioResult {
  outcome: 'verified' | 'mismatch' | 'partial';
  scenario_key: string;
  group: { id: string; email: string };
  steps: ScenarioStep[];
  mismatches: ScenarioMismatch[];
  warnings: string[];
  manual_steps: string[];
  email_checklist: string[];
}

export interface CreateFromScenarioInput {
  scenarioKey: string;
  email: string;
  name: string;
  description?: string;
  aliases?: string[];
  members?: Array<{ email: string; role: MemberRole }>;
}

const KEY = 'group-scenarios';
const PATH = '/api/v1/group-scenarios';

/**
 * A refusal as one Error whose message also lists each field's problem
 * (`details.fields`, core's validation shape), so the panel can show it as is.
 */
export function scenarioError(error: unknown, fallback: string): Error {
  const message = messageOf(error, fallback);
  const fields = error instanceof ApiError ? (error.details as { fields?: unknown } | undefined)?.fields : undefined;
  const problems = Array.isArray(fields)
    ? fields.map((f) => (f as { message?: unknown })?.message).filter((m): m is string => typeof m === 'string' && m !== '')
    : [];
  return new Error([message, ...problems].join(' '));
}

async function call<T>(run: () => Promise<T>, fallback: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw scenarioError(error, fallback);
  }
}

/** Every scenario (built-in, then custom), read to the end. */
export function fetchGroupScenarios(): Promise<GroupScenario[]> {
  return call(() => apiAll<GroupScenario>(`${PATH}?limit=500`), 'Failed to load group scenarios');
}

export function fetchGroupScenarioStatus(): Promise<ScenarioStatus> {
  return call(() => api<ScenarioStatus>(`${PATH}/status`), 'Failed to check the Groups Settings scope');
}

/** 201 verified, 207 created but not as asked: both answer the result, whose `outcome` says which. */
export function createGroupFromScenario(input: CreateFromScenarioInput): Promise<CreateFromScenarioResult> {
  const { scenarioKey, ...body } = input;
  return call(
    () => api<CreateFromScenarioResult>(`${PATH}/${encodeURIComponent(scenarioKey)}/groups`, { method: 'POST', json: body }),
    'Failed to create the group from the scenario',
  );
}

export function setScenarioDisabled(key: string, disabled: boolean): Promise<GroupScenario> {
  return call(
    () => api<GroupScenario>(`${PATH}/${encodeURIComponent(key)}`, { method: 'PATCH', json: { disabled } }),
    'Failed to update the scenario',
  );
}

export function useGroupScenarios() {
  const { isEnabled } = useFeatureFlags();
  return useQuery({
    queryKey: [KEY, 'list'],
    queryFn: fetchGroupScenarios,
    enabled: isEnabled(GROUP_SCENARIOS_FLAG),
    staleTime: 60_000,
  });
}

export function useGroupScenarioStatus() {
  const { isEnabled } = useFeatureFlags();
  return useQuery({
    queryKey: [KEY, 'status'],
    queryFn: fetchGroupScenarioStatus,
    enabled: isEnabled(GROUP_SCENARIOS_FLAG),
    staleTime: 60_000,
  });
}

export function useCreateGroupFromScenario() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: createGroupFromScenario,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['groups'] }),
  });
}

export function useSetScenarioDisabled() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ key, disabled }: { key: string; disabled: boolean }) => setScenarioDisabled(key, disabled),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [KEY] }),
  });
}

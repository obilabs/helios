/**
 * Lifecycle templates, requests, runs, scheduled actions, logs, tasks and
 * dashboards, on core's reply shapes: `{ data }`,
 * `{ data, next_cursor }` and `{ error: { code, message } }` (read by `api()`,
 * which throws ApiError on a refusal). The one place the screens call them.
 */
import { api, apiAll, apiPage } from '../config/api';
import {
  LIFECYCLE_ACTIVE_ONBOARDINGS_PATH,
  LIFECYCLE_ATTENTION_PATH,
  LIFECYCLE_DASHBOARD_METRICS_PATH,
  LIFECYCLE_DASHBOARD_PATH,
  LIFECYCLE_LOGS_PATH,
  LIFECYCLE_MANAGER_DASHBOARD_PATH,
  LIFECYCLE_MY_TASKS_PATH,
  LIFECYCLE_OFFBOARD_PATH,
  LIFECYCLE_ONBOARD_PATH,
  LIFECYCLE_REQUEST_COUNTS_PATH,
  LIFECYCLE_REQUESTS_PATH,
  LIFECYCLE_SCHEDULED_ACTIONS_PATH,
  LIFECYCLE_TASKS_PATH,
  lifecycleRequestPath,
  lifecycleTaskPath,
  offboardingTemplatesPath,
  onboardingTemplatesPath,
  scheduledActionPath,
} from '../config/apiPaths';

import type { OffboardOrchestratorConfig } from './offboardConfig';
import type { OffboardingTemplateFields, OnboardingTemplateFields } from './lifecycleTemplates';

export type TemplateKind = 'onboarding' | 'offboarding';

/** The largest page the server sends. */
const PAGE = 500;

const templatesPath = (kind: TemplateKind, id?: string) =>
  kind === 'onboarding' ? onboardingTemplatesPath(id) : offboardingTemplatesPath(id);

/** Every template of a kind, following the cursor. */
export function listTemplates<T = any>(kind: TemplateKind, opts: { is_active?: boolean } = {}): Promise<T[]> {
  const q = new URLSearchParams({ limit: String(PAGE) });
  if (opts.is_active !== undefined) q.set('is_active', String(opts.is_active));
  return apiAll<T>(`${templatesPath(kind)}?${q.toString()}`);
}

export function getTemplate<T = any>(kind: TemplateKind, id: string): Promise<T> {
  return api<T>(templatesPath(kind, id));
}

/** Create (no id) or change (id) a template; answers the saved template. */
export function saveTemplate<T = any>(kind: 'onboarding', body: Partial<OnboardingTemplateFields>, id?: string): Promise<T>;
export function saveTemplate<T = any>(kind: 'offboarding', body: Partial<OffboardingTemplateFields>, id?: string): Promise<T>;
export function saveTemplate<T = any>(kind: TemplateKind, body: unknown, id?: string): Promise<T> {
  return api<T>(templatesPath(kind, id), { method: id ? 'PUT' : 'POST', json: body });
}

/** 204 on success. */
export async function deleteTemplate(kind: TemplateKind, id: string): Promise<void> {
  await api(templatesPath(kind, id), { method: 'DELETE' });
}

export interface RequestFilter {
  status?: string;
  request_type?: string;
  search?: string;
  limit?: number;
  cursor?: string;
}

/** One page of requests, newest first, with the cursor of the next. */
export function listRequests<T = any>(filter: RequestFilter = {}): Promise<{ data: T[]; next_cursor: string | null }> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(filter)) if (v !== undefined && v !== '') q.set(k, String(v));
  const qs = q.toString();
  return apiPage<T>(qs ? `${LIFECYCLE_REQUESTS_PATH}?${qs}` : LIFECYCLE_REQUESTS_PATH);
}

export function requestCounts<T = Record<string, number>>(): Promise<T> {
  return api<T>(LIFECYCLE_REQUEST_COUNTS_PATH);
}

export function createRequest<T = any>(body: unknown): Promise<T> {
  return api<T>(LIFECYCLE_REQUESTS_PATH, { method: 'POST', json: body });
}

export function approveRequest<T = any>(id: string): Promise<T> {
  return api<T>(lifecycleRequestPath(id, 'approve'), { method: 'POST' });
}

export function rejectRequest<T = any>(id: string, reason?: string): Promise<T> {
  return api<T>(lifecycleRequestPath(id, 'reject'), { method: 'POST', json: { reason } });
}

export function cancelRequest<T = any>(id: string): Promise<T> {
  return api<T>(lifecycleRequestPath(id), { method: 'DELETE' });
}

/** Every request matching the filter, following the cursor (500 a page). */
export function listAllRequests<T = any>(filter: Omit<RequestFilter, 'limit' | 'cursor'> = {}): Promise<T[]> {
  const q = new URLSearchParams({ limit: String(PAGE) });
  for (const [k, v] of Object.entries(filter)) if (v !== undefined && v !== '') q.set(k, String(v));
  return apiAll<T>(`${LIFECYCLE_REQUESTS_PATH}?${q.toString()}`);
}

/** Query string of the set values, with the largest page. */
function query(filter: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams({ limit: String(PAGE) });
  for (const [k, v] of Object.entries(filter)) if (v !== undefined && v !== '') q.set(k, String(v));
  return q.toString();
}

// ---------------------------------------------------------------------------
// Runs. A run answers `{ data }` with what happened: 200/201 when every step
// went, 207 when any did not or the server refused it before the first step
// (`succeeded: false`, the reasons in `errors`). A scheduled run answers the
// scheduled action instead.
// ---------------------------------------------------------------------------

export interface RunResult {
  succeeded: boolean;
  steps_completed: string[];
  steps_failed: string[];
  steps_skipped: string[];
  errors: string[];
  person_id?: string;
  google_workspace_id?: string;
  welcome_email?: unknown;
}

/** What POST /lifecycle/onboard takes. */
export interface OnboardBody {
  email: string;
  first_name: string;
  last_name: string;
  personal_email?: string;
  job_title_name?: string;
  department_id?: string;
  reports_to_id?: string;
  template_id?: string;
  /** These win over the template's settings. */
  config_overrides?: Partial<Pick<OnboardingTemplateFields, 'department_id' | 'group_ids' | 'send_welcome_email'>> & {
    job_title_name?: string;
    reports_to_id?: string;
  };
  scheduled_for?: string;
}

/** What POST /lifecycle/offboard takes: a person and a template, or a whole `config` (the console). */
export type OffboardBody =
  | { config: OffboardOrchestratorConfig }
  | {
      person_id: string | null;
      template_id: string | null;
      scheduled_for?: string;
      last_day?: string;
      config_overrides?: Partial<Pick<OffboardingTemplateFields, 'notify_manager' | 'notification_message'>>;
    };

export function runOnboarding<T = RunResult>(body: OnboardBody): Promise<T> {
  return api<T>(LIFECYCLE_ONBOARD_PATH, { method: 'POST', json: body });
}

export function runOffboarding<T = RunResult>(body: OffboardBody): Promise<T> {
  return api<T>(LIFECYCLE_OFFBOARD_PATH, { method: 'POST', json: body });
}

// Scheduled actions and their logs.

export function listScheduledActions<T = any>(filter: { status?: string; action_type?: string } = {}): Promise<T[]> {
  return apiAll<T>(`${LIFECYCLE_SCHEDULED_ACTIONS_PATH}?${query(filter)}`);
}

/** The steps logged for one action. */
export function actionLogs<T = any>(actionId: string): Promise<T[]> {
  return apiAll<T>(`${LIFECYCLE_LOGS_PATH}?${query({ action_id: actionId })}`);
}

export function approveScheduledAction<T = any>(id: string, notes?: string): Promise<T> {
  return api<T>(scheduledActionPath(id, 'approve'), { method: 'POST', json: { notes } });
}

export function rejectScheduledAction<T = any>(id: string, reason: string): Promise<T> {
  return api<T>(scheduledActionPath(id, 'reject'), { method: 'POST', json: { reason } });
}

export function cancelScheduledAction<T = any>(id: string, reason?: string): Promise<T> {
  return api<T>(scheduledActionPath(id), { method: 'DELETE', json: { reason } });
}

// Tasks.

/** Every task matching the filter (for example one request's), following the cursor. */
export function listTasks<T = any>(filter: { request_id?: string; status?: string } = {}): Promise<T[]> {
  return apiAll<T>(`${LIFECYCLE_TASKS_PATH}?${query(filter)}`);
}

/** The signed-in person's tasks; `status` is a comma list (default: pending and in progress). */
export function myTasks<T = any>(status?: string): Promise<T[]> {
  return apiAll<T>(`${LIFECYCLE_MY_TASKS_PATH}?${query({ status })}`);
}

export function taskStep<T = any>(id: string, step: 'complete' | 'skip' | 'start', body: Record<string, unknown> = {}): Promise<T> {
  return api<T>(lifecycleTaskPath(id, step), { method: 'POST', json: body });
}

// Dashboards: each answers `{ data }` with its own object.

export function lifecycleDashboard<T = any>(): Promise<T> {
  return api<T>(LIFECYCLE_DASHBOARD_PATH);
}

export function dashboardMetrics<T = any>(): Promise<T> {
  return api<T>(LIFECYCLE_DASHBOARD_METRICS_PATH);
}

export function activeOnboardings<T = any>(): Promise<{ onboardings: T[] }> {
  return api<{ onboardings: T[] }>(LIFECYCLE_ACTIVE_ONBOARDINGS_PATH);
}

export function attentionItems<T = any>(): Promise<{ items: T[] }> {
  return api<{ items: T[] }>(LIFECYCLE_ATTENTION_PATH);
}

export function managerDashboard<T = any>(): Promise<T> {
  return api<T>(LIFECYCLE_MANAGER_DASHBOARD_PATH);
}

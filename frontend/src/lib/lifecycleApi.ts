/**
 * Lifecycle templates and requests, on core's reply shapes: `{ data }`,
 * `{ data, next_cursor }` and `{ error: { code, message } }` (read by `api()`,
 * which throws ApiError on a refusal). The one place the screens call them.
 */
import { api, apiAll, apiPage } from '../config/api';
import {
  LIFECYCLE_REQUEST_COUNTS_PATH,
  LIFECYCLE_REQUESTS_PATH,
  lifecycleRequestPath,
  offboardingTemplatesPath,
  onboardingTemplatesPath,
} from '../config/apiPaths';

export type TemplateKind = 'onboarding' | 'offboarding';

/** The largest page the server sends. */
const PAGE = 500;

const templatesPath = (kind: TemplateKind, id?: string) =>
  kind === 'onboarding' ? onboardingTemplatesPath(id) : offboardingTemplatesPath(id);

/** Every template of a kind, following the cursor. */
export function listTemplates<T = any>(kind: TemplateKind, opts: { isActive?: boolean } = {}): Promise<T[]> {
  const q = new URLSearchParams({ limit: String(PAGE) });
  if (opts.isActive !== undefined) q.set('isActive', String(opts.isActive));
  return apiAll<T>(`${templatesPath(kind)}?${q.toString()}`);
}

export function getTemplate<T = any>(kind: TemplateKind, id: string): Promise<T> {
  return api<T>(templatesPath(kind, id));
}

/** Create (no id) or change (id) a template; answers the saved template. */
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

/**
 * The signature routes (templates, merge fields, assignments, deployment and
 * campaigns) on core's reply shapes: `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message } }` (read by `api()`, which throws ApiError on a
 * refusal). The one place the screens call them; lists are read to the end.
 */
import { api, apiAll } from '../config/api';
import {
  SIGNATURE_ASSIGNMENTS_PATH,
  SIGNATURE_ASSIGNMENT_PREVIEW_PATH,
  SIGNATURE_CAMPAIGNS_PATH,
  SIGNATURE_DEPLOY_ALL_PATH,
  SIGNATURE_DEPLOY_PATH,
  SIGNATURE_MERGE_FIELDS_LIST_PATH,
  SIGNATURE_RETRY_PATH,
  SIGNATURE_SYNC_STATUS_PATH,
  SIGNATURE_TEMPLATES_PATH,
  SIGNATURE_TEMPLATE_PREVIEW_PATH,
  signatureAssignmentPath,
  signatureCampaignPath,
  signatureEffectivePath,
  signaturePersonPath,
  signatureResyncPath,
  signatureTargetsPath,
  signatureTemplatePath,
} from '../config/apiPaths';

const PAGE = 500;

/** `path` with `limit=500` and the given query, for apiAll. */
function listPath(path: string, query: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams({ limit: String(PAGE) });
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') params.set(key, value);
  }
  return `${path}?${params}`;
}

// ---- Templates and merge fields ----

/** Every template (archived ones only when `status` asks for them), default first. */
export const listSignatureTemplates = <T = unknown>(query: { status?: string; category?: string; search?: string } = {}): Promise<T[]> =>
  apiAll<T>(listPath(SIGNATURE_TEMPLATES_PATH, query));

/** Create (no id) or update a template; answers the template row. */
export const saveSignatureTemplate = <T = unknown>(fields: Record<string, unknown>, id?: string | null): Promise<T> =>
  id
    ? api<T>(signatureTemplatePath(id), { method: 'PUT', json: fields })
    : api<T>(SIGNATURE_TEMPLATES_PATH, { method: 'POST', json: fields });

/** Archive a template. Refused (`template_in_use`, `template_in_campaign`) while it is in use. */
export const deleteSignatureTemplate = (id: string): Promise<{ deleted: boolean; id: string }> =>
  api(signatureTemplatePath(id), { method: 'DELETE' });

/** Render template HTML with a person's data (or sample data). */
export const previewSignatureTemplate = <T = unknown>(htmlContent: string, userId?: string): Promise<T> =>
  api<T>(SIGNATURE_TEMPLATE_PREVIEW_PATH, { method: 'POST', json: { html_content: htmlContent, user_id: userId } });

/** Every merge field, as one list. */
export const listMergeFields = <T = unknown>(): Promise<T[]> => apiAll<T>(listPath(SIGNATURE_MERGE_FIELDS_LIST_PATH));

/** What the last sync deployed for one person. A 404 (`not_found`) means nothing yet. */
export const personSignature = <T = unknown>(userId: string): Promise<T> => api<T>(signaturePersonPath(userId));

// ---- Assignments ----

/** Every assignment of a template, with target names and the people each reaches. */
export const listTemplateAssignments = <T = unknown>(templateId: string): Promise<T[]> =>
  apiAll<T>(listPath(SIGNATURE_ASSIGNMENTS_PATH, { template_id: templateId, include_details: 'true' }));

/** Every target of one kind (people, groups, departments, units). */
export const listAssignmentTargets = <T = unknown>(type: string): Promise<T[]> =>
  apiAll<T>(listPath(signatureTargetsPath(type)));

/** Who an assignment would reach, before it is made. */
export const previewAssignment = <T = unknown>(body: { assignment_type: string; target_id?: string; target_value?: string }): Promise<{ users: T[]; count: number }> =>
  api(SIGNATURE_ASSIGNMENT_PREVIEW_PATH, { method: 'POST', json: body });

export const createAssignment = <T = unknown>(body: Record<string, unknown>): Promise<T> =>
  api<T>(SIGNATURE_ASSIGNMENTS_PATH, { method: 'POST', json: body });

export const updateAssignment = <T = unknown>(id: string, body: { priority?: number; is_active?: boolean }): Promise<T> =>
  api<T>(signatureAssignmentPath(id), { method: 'PUT', json: body });

export const deleteAssignment = (id: string): Promise<{ deleted: boolean; id: string }> =>
  api(signatureAssignmentPath(id), { method: 'DELETE' });

/** The signature that applies to one person, or null when no assignment reaches them. */
export const effectiveSignature = <T = unknown>(userId: string): Promise<T | null> =>
  api<T | null>(signatureEffectivePath(userId));

// ---- Deployment ----

export interface DeployResult {
  totalUsers: number;
  successCount: number;
  failureCount: number;
  skippedCount: number;
}

export const signatureSyncSummary = <T = unknown>(): Promise<T> => api<T>(SIGNATURE_SYNC_STATUS_PATH);

/** Deploy to the people whose signature is pending. */
export const deployPendingSignatures = (): Promise<DeployResult> => api<DeployResult>(SIGNATURE_DEPLOY_PATH, { method: 'POST' });

/** Deploy to everyone, pending or not. */
export const deployAllSignatures = (): Promise<DeployResult> => api<DeployResult>(SIGNATURE_DEPLOY_ALL_PATH, { method: 'POST' });

/** Queue the failed people again and deploy. */
export const retryFailedSignatures = (): Promise<{ retried: number; successCount: number; failureCount: number }> =>
  api(SIGNATURE_RETRY_PATH, { method: 'POST' });

/** Deploy one person's signature now. Refused with `sync_failed` and the reason. */
export const resyncPersonSignature = <T = unknown>(userId: string): Promise<T> =>
  api<T>(signatureResyncPath(userId), { method: 'POST' });

// ---- Campaigns ----

export type CampaignAction = 'launch' | 'pause' | 'resume' | 'cancel';

/** Every campaign, newest start first. */
export const listCampaigns = <T = unknown>(includeDetails = true): Promise<T[]> =>
  apiAll<T>(listPath(SIGNATURE_CAMPAIGNS_PATH, includeDetails ? { include_details: 'true' } : {}));

export const getCampaign = <T = unknown>(id: string, includeDetails = true): Promise<T> =>
  api<T>(`${signatureCampaignPath(id)}${includeDetails ? '?include_details=true' : ''}`);

/** Create (no id) or update a campaign; answers the campaign. */
export const saveCampaign = <T extends { id: string } = { id: string }>(fields: Record<string, unknown>, id?: string | null): Promise<T> =>
  id
    ? api<T>(signatureCampaignPath(id), { method: 'PUT', json: fields })
    : api<T>(SIGNATURE_CAMPAIGNS_PATH, { method: 'POST', json: fields });

export const deleteCampaign = (id: string): Promise<{ deleted: boolean; id: string }> =>
  api(signatureCampaignPath(id), { method: 'DELETE' });

/** Launch answers `{ campaign, queuedUsers }`; pause, resume and cancel answer the campaign. */
export async function runCampaignAction(id: string, action: CampaignAction): Promise<{ status?: string; queuedUsers?: number }> {
  if (action === 'launch') {
    const result = await api<{ campaign: { status?: string } | null; queuedUsers: number }>(`${signatureCampaignPath(id)}/launch`, { method: 'POST' });
    return { status: result.campaign?.status, queuedUsers: result.queuedUsers };
  }
  const campaign = await api<{ status?: string } | null>(`${signatureCampaignPath(id)}/${action}`, { method: 'POST' });
  return { status: campaign?.status };
}

/** The message to show after a campaign action went through. */
export function campaignActionMessage(action: CampaignAction, result: { status?: string; queuedUsers?: number }): string {
  switch (action) {
    case 'launch':
      return result.status === 'scheduled'
        ? 'Campaign scheduled. It starts on its start date.'
        : `Campaign launched. ${result.queuedUsers ?? 0} user signature(s) queued for the next sync.`;
    case 'pause': return 'Campaign paused successfully';
    case 'resume': return 'Campaign resumed successfully';
    case 'cancel': return 'Campaign cancelled successfully';
  }
}

export const listCampaignAssignments = <T = unknown>(id: string): Promise<T[]> =>
  apiAll<T>(listPath(`${signatureCampaignPath(id)}/assignments`));

export const addCampaignAssignment = <T = unknown>(id: string, body: { assignment_type: string; target_id?: string; target_value?: string }): Promise<T> =>
  api<T>(`${signatureCampaignPath(id)}/assignments`, { method: 'POST', json: body });

export const campaignStats = <T = unknown>(id: string): Promise<T> => api<T>(`${signatureCampaignPath(id)}/stats`);

/** Opens per day, within `start_date` and `end_date` when given. */
export const campaignOpensByDay = <T = unknown>(id: string, range: { start_date?: string; end_date?: string } = {}): Promise<T[]> =>
  apiAll<T>(listPath(`${signatureCampaignPath(id)}/opens-by-day`, range));

export const campaignGeoDistribution = <T = unknown>(id: string): Promise<T[]> =>
  apiAll<T>(listPath(`${signatureCampaignPath(id)}/geo-distribution`));

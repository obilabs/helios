/**
 * The signature routes (templates, merge fields, assignments, deployment,
 * campaigns, the media library and open tracking) on core's reply shapes: `{ data }`, `{ data, next_cursor }` and
 * `{ error: { code, message } }` (read by `api()`, which throws ApiError on a
 * refusal). The one place the screens call them; lists are read to the end.
 */
import { api, apiAll, messageOf } from '../config/api';
import {
  MEDIA_FILES_PATH,
  MEDIA_FOLDERS_PATH,
  MEDIA_SETTINGS_PATH,
  MEDIA_SETUP_PATH,
  MEDIA_STATUS_PATH,
  MEDIA_UPLOAD_PATH,
  TRACKING_MY_DAILY_PATH,
  TRACKING_MY_STATS_PATH,
  TRACKING_SETTINGS_PATH,
  mediaFilePath,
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
  api<T>(SIGNATURE_TEMPLATE_PREVIEW_PATH, { method: 'POST', json: { html_content: htmlContent, person_id: userId } });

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
export const previewAssignment = <T = unknown>(body: { assignment_type: string; target_id?: string; target_value?: string }): Promise<{ people: T[]; count: number }> =>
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
  person_count: number;
  success_count: number;
  failure_count: number;
  skipped_count: number;
}

export const signatureSyncSummary = <T = unknown>(): Promise<T> => api<T>(SIGNATURE_SYNC_STATUS_PATH);

/** Deploy to the people whose signature is pending. */
export const deployPendingSignatures = (): Promise<DeployResult> => api<DeployResult>(SIGNATURE_DEPLOY_PATH, { method: 'POST' });

/** Deploy to everyone, pending or not. */
export const deployAllSignatures = (): Promise<DeployResult> => api<DeployResult>(SIGNATURE_DEPLOY_ALL_PATH, { method: 'POST' });

/** Queue the failed people again and deploy. */
export const retryFailedSignatures = (): Promise<{ retried: number; success_count: number; failure_count: number }> =>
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

/** Launch answers `{ campaign, queued_person_count }`; pause, resume and cancel answer the campaign. */
export async function runCampaignAction(id: string, action: CampaignAction): Promise<{ status?: string; queuedUsers?: number }> {
  if (action === 'launch') {
    const result = await api<{ campaign: { status?: string } | null; queued_person_count: number }>(`${signatureCampaignPath(id)}/launch`, { method: 'POST' });
    return { status: result.campaign?.status, queuedUsers: result.queued_person_count };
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

// ---- Media library ----

/** Every file in the media library (newest first), narrowed by folder, category or a search. */
export const listMediaFiles = <T = unknown>(query: { folderId?: string | null; category?: string; search?: string } = {}): Promise<T[]> =>
  apiAll<T>(listPath(MEDIA_FILES_PATH, { folder_id: query.folderId ?? undefined, category: query.category, search: query.search }));

/**
 * Upload one file; answers the new file with its `public_url`. Refused with
 * `file_type_not_allowed` or `file_too_large` (the limit in `details`).
 */
export function uploadMediaFile<T = unknown>(file: File, fields: { name?: string; folderId?: string | null; category?: string } = {}): Promise<T> {
  const form = new FormData();
  form.append('file', file);
  if (fields.name) form.append('name', fields.name);
  if (fields.folderId) form.append('folder_id', fields.folderId);
  if (fields.category) form.append('category', fields.category);
  return api<T>(MEDIA_UPLOAD_PATH, { method: 'POST', body: form });
}

/** Delete a file from the library, and from storage when `deleteFile` is set. */
export const deleteMediaFile = (id: string, deleteFile = true): Promise<{ deleted: boolean; id: string }> =>
  api(`${mediaFilePath(id)}${deleteFile ? '?delete_file=true' : ''}`, { method: 'DELETE' });

/** The whole folder tree (one reply: a tree is not paged). */
export const listMediaFolders = <T = unknown>(): Promise<T[]> => api<T[]>(MEDIA_FOLDERS_PATH);

/** The path of the folder with `id` in a folder tree, or undefined (the top). */
export function mediaFolderPathOf(folders: Array<{ id: string; path: string; children?: unknown[] }>, id: string | null): string | undefined {
  if (!id) return undefined;
  for (const folder of folders) {
    if (folder.id === id) return folder.path;
    const inside = mediaFolderPathOf((folder.children ?? []) as typeof folders, id);
    if (inside) return inside;
  }
  return undefined;
}

/** A new folder, inside the folder at `parentPath` when given. Refused with `folder_exists`. */
export const createMediaFolder = <T = unknown>(name: string, parentPath?: string): Promise<T> =>
  api<T>(MEDIA_FOLDERS_PATH, { method: 'POST', json: { name, parent_path: parentPath } });

export const mediaStorageSettings = <T = unknown>(): Promise<T> => api<T>(MEDIA_SETTINGS_PATH);
export const mediaStorageStatus = <T = unknown>(): Promise<T> => api<T>(MEDIA_STATUS_PATH);

/** What the Media Files page loads first. */
export interface MediaStorageLoad<S, T> {
  status: S;
  /** Null when the person may not read the settings, or the read failed. */
  settings: T | null;
  /** Why the settings could not be read, when they were asked for and refused. */
  settingsError: string | null;
}

/**
 * The storage status and, for someone who holds `settings:read`, the storage
 * settings. The settings are extra: a refused or failed read leaves them null
 * (with the reason) and never stops the page. A failed status read throws.
 */
export async function loadMediaStorage<S = unknown, T = unknown>(canReadSettings: boolean): Promise<MediaStorageLoad<S, T>> {
  const settingsRead: Promise<{ settings: T | null; settingsError: string | null }> = canReadSettings
    ? mediaStorageSettings<T>().then(
      (settings) => ({ settings, settingsError: null }),
      (err) => ({ settings: null, settingsError: messageOf(err, 'Storage settings could not be loaded.') }),
    )
    : Promise.resolve({ settings: null, settingsError: null });
  const [status, read] = await Promise.all([mediaStorageStatus<S>(), settingsRead]);
  return { status, ...read };
}

/** Set up storage (a Shared Drive and its folders); answers the storage status. */
export const setupMediaStorage = <T = unknown>(backend = 'google_drive'): Promise<T> =>
  api<T>(MEDIA_SETUP_PATH, { method: 'POST', json: { backend } });

// ---- Open tracking ----

/** The signed-in person's own open figures. */
export const myTrackingStats = <T = unknown>(): Promise<T> => api<T>(TRACKING_MY_STATS_PATH);

/** The signed-in person's opens per day, newest first, for the last `days` days. */
export const myDailyTracking = <T = unknown>(days: number): Promise<T[]> =>
  apiAll<T>(listPath(TRACKING_MY_DAILY_PATH, { days: String(days) }));

export const trackingSettings = <T = unknown>(): Promise<T> => api<T>(TRACKING_SETTINGS_PATH);

/** Save tracking settings; answers them as stored. */
export const saveTrackingSettings = <T = unknown>(settings: Record<string, unknown>): Promise<T> =>
  api<T>(TRACKING_SETTINGS_PATH, { method: 'PUT', json: settings });

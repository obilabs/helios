/**
 * What the Signatures page shows for a campaign, from what the server sends.
 *
 * The page read fields the server never sent (`template_name`, `target_type`,
 * `start_date`, `applied_count`), so a campaign listed with a blank template
 * and target, "Invalid Date", and 0/0 progress; its buttons asked for statuses
 * the server does not have ("pending_approval", "approved"), and no button
 * could cancel or delete one. This reads the server's own shape and names the
 * actions the server supports for each status.
 */

export type CampaignStatus = 'draft' | 'scheduled' | 'active' | 'paused' | 'completed' | 'cancelled';

export interface CampaignView {
  id: string;
  name: string;
  description: string;
  status: CampaignStatus;
  templateId: string;
  /** Empty when the server did not send one. */
  templateName: string;
  startDate: string | null;
  endDate: string | null;
  /** How many assignment rules the campaign has (people, groups, departments, everyone). */
  assignmentCount: number;
  /** How many people the campaign has reached so far. */
  enrolledCount: number;
  bannerUrl?: string;
  bannerLink?: string;
  bannerAltText?: string;
  timezone?: string;
  trackingEnabled?: boolean;
  autoRevert?: boolean;
}

const STATUSES: CampaignStatus[] = ['draft', 'scheduled', 'active', 'paused', 'completed', 'cancelled'];

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const count = (v: unknown): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};
const date = (v: unknown): string | null => {
  if (typeof v !== 'string' || !v) return null;
  return Number.isNaN(new Date(v).getTime()) ? null : v;
};
const optional = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const flag = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

/** Reads either spelling of a field: the API's camelCase, or snake_case. */
export function toCampaignView(raw: unknown): CampaignView {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const status = text(r.status) as CampaignStatus;
  return {
    id: text(r.id),
    name: text(r.name),
    description: text(r.description),
    status: STATUSES.includes(status) ? status : 'draft',
    templateId: text(r.templateId ?? r.template_id),
    templateName: text(r.templateName ?? r.template_name),
    startDate: date(r.startDate ?? r.start_date),
    endDate: date(r.endDate ?? r.end_date),
    assignmentCount: count(r.assignmentCount ?? r.assignment_count),
    enrolledCount: count(r.enrolledUserCount ?? r.enrolled_user_count),
    bannerUrl: optional(r.bannerUrl ?? r.banner_url),
    bannerLink: optional(r.bannerLink ?? r.banner_link),
    bannerAltText: optional(r.bannerAltText ?? r.banner_alt_text),
    timezone: optional(r.timezone),
    trackingEnabled: flag(r.trackingEnabled ?? r.tracking_enabled),
    autoRevert: flag(r.autoRevert ?? r.auto_revert),
  };
}

export function campaignStatusLabel(status: CampaignStatus): string {
  return status.charAt(0).toUpperCase() + status.slice(1);
}

/**
 * "7 Dec 2026 to 14 Dec 2026", or what is missing, never "Invalid Date".
 * A campaign's dates are calendar days (the editor reads the day part of the
 * stored value), so they are shown as stored, not shifted to the viewer's zone.
 */
export function campaignDates(view: Pick<CampaignView, 'startDate' | 'endDate'>, locale?: string): string {
  const show = (v: string) => new Date(v).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  if (view.startDate && view.endDate) return `${show(view.startDate)} to ${show(view.endDate)}`;
  if (view.startDate) return `From ${show(view.startDate)}, no end date`;
  if (view.endDate) return `Until ${show(view.endDate)}, no start date`;
  return 'No dates set';
}

export function campaignAudience(view: Pick<CampaignView, 'assignmentCount'>): string {
  if (view.assignmentCount === 0) return 'Nobody yet';
  return view.assignmentCount === 1 ? '1 assignment' : `${view.assignmentCount} assignments`;
}

export interface CampaignActions {
  launch: boolean;
  pause: boolean;
  resume: boolean;
  cancel: boolean;
  remove: boolean;
}

/**
 * The actions the server accepts for a status: launch a draft, pause an active
 * one, resume a paused one, cancel anything not finished, delete anything that
 * is not running (the server refuses to delete an active campaign).
 */
export function campaignActions(status: CampaignStatus): CampaignActions {
  return {
    launch: status === 'draft',
    pause: status === 'active',
    resume: status === 'paused',
    cancel: status === 'scheduled' || status === 'active' || status === 'paused',
    remove: status !== 'active',
  };
}

import { useState } from 'react';
import { AlertTriangle, AlertOctagon, X } from 'lucide-react';
import { asOf, type GoogleLicenseCard } from '../lib/licenseText';
import './LicenseBanner.css';

/**
 * License-limit banners for the dashboard. Three escalating states driven off
 * consumed-vs-available seats:
 *   - near  (>=80% used): amber, dismissible — "getting close".
 *   - at    (used === available): orange, dismissible — you're full; new users
 *            won't get a license.
 *   - over  (used > available): red, PERMANENT (never dismissible) — some users
 *            have no license and likely have degraded mail/drive access.
 * For Microsoft 365 `available` is stats.microsoft.licenses.total. For Google it
 * is the limit an administrator entered, when there is one, else the total Google
 * reported; the message says which. No number -> no banner. Dismissal is
 * remembered per platform+state+total in localStorage, so a dismissed banner
 * reappears when the state escalates or the limit changes.
 */
interface LicenseInfo { used: number; total: number | null; provider_total?: number | null; last_synced_at?: string | null; sku_name?: string | null; }
interface PlatformStats { connected?: boolean; licenses?: LicenseInfo | null; }
interface Props { google?: { licenses?: GoogleLicenseCard | null } | null; microsoft?: PlatformStats | null; }

type BannerState = 'near' | 'at' | 'over';
interface Banner {
  platform: string; label: string; state: BannerState; used: number; total: number;
  /** Google only: whose number `total` is. */
  totalIs?: string;
}

const NEAR_THRESHOLD = 0.8;

function computeBanner(platform: string, label: string, lic?: LicenseInfo | null): Banner | null {
  if (!lic || lic.total == null || lic.total <= 0) return null;
  const { used, total } = lic;
  // Name the specific SKU pool when we have one (M365 reports per-SKU), so an
  // "at limit" message is actionable rather than a vague platform-wide number.
  const effLabel = lic.sku_name ? `${label} — ${lic.sku_name}` : label;
  if (used > total) return { platform, label: effLabel, state: 'over', used, total };
  if (used === total) return { platform, label: effLabel, state: 'at', used, total };
  if (used / total >= NEAR_THRESHOLD) return { platform, label: effLabel, state: 'near', used, total };
  return null;
}

function googleBanner(lic?: GoogleLicenseCard | null): Banner | null {
  if (!lic) return null;
  if (lic.admin_limit !== null) {
    const b = computeBanner('google', 'Google Workspace', { used: lic.seats_assigned ?? 0, total: lic.admin_limit });
    return b && { ...b, totalIs: 'the limit entered in Settings' };
  }
  const b = computeBanner('google', 'Google Workspace', { used: lic.used ?? 0, total: lic.total, sku_name: lic.sku_name });
  return b && { ...b, totalIs: `the seats Google reported${asOf(lic.seat_count_reported_on)}` };
}

function dismissKey(b: Banner): string {
  return `licenseBannerDismissed:${b.platform}:${b.state}:${b.total}`;
}

function isDismissed(b: Banner): boolean {
  if (b.state === 'over') return false; // exceeded is permanent — never hidden
  try { return localStorage.getItem(dismissKey(b)) === '1'; } catch { return false; }
}

function message(b: Banner): string {
  if (b.totalIs) {
    const than = b.state === 'over' ? 'more than' : b.state === 'at' ? 'which is' : 'close to';
    return `${b.label}: ${b.used} licenses assigned, ${than} ${b.totalIs} (${b.total}).`;
  }
  const overBy = b.used - b.total;
  if (b.state === 'over') {
    return `${b.label}: ${b.used} licenses assigned but only ${b.total} available — ${overBy} ${overBy === 1 ? 'user has' : 'users have'} no license and may have degraded mail or drive access. Add licenses or remove users.`;
  }
  if (b.state === 'at') {
    return `${b.label}: all ${b.total} licenses are in use. New users won't receive a license until you add more.`;
  }
  return `${b.label}: ${b.used} of ${b.total} licenses used — you're approaching your limit.`;
}

export function LicenseBanner({ google, microsoft }: Props) {
  const [, force] = useState(0);

  const banners = [
    googleBanner(google?.licenses),
    computeBanner('microsoft', 'Microsoft 365', microsoft?.licenses),
  ].filter((b): b is Banner => b !== null && !isDismissed(b));

  if (banners.length === 0) return null;

  const dismiss = (b: Banner) => {
    try { localStorage.setItem(dismissKey(b), '1'); } catch { /* localStorage unavailable — leave visible */ }
    force(x => x + 1);
  };

  return (
    <div className="license-banners">
      {banners.map(b => {
        const over = b.state === 'over';
        return (
          <div key={b.platform} className={`license-banner ${b.state}`} role="status">
            {over ? <AlertOctagon size={18} /> : <AlertTriangle size={18} />}
            <span className="license-banner-msg">{message(b)}</span>
            {!over && (
              <button className="license-banner-dismiss" aria-label="Dismiss" onClick={() => dismiss(b)}>
                <X size={16} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

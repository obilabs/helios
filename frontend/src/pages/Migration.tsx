import { useEffect, useState } from 'react';
import { RefreshCw, Download, PlayCircle, ExternalLink, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { API_BASE_URL, authFetch, messageOf } from '../config/api';
import { MICROSOFT_MIGRATION_PLAN_CSV_PATH } from '../config/apiPaths';
import {
  migrationPlan, migrationStatus, provisionMigration, saveMigrationPlan,
  type MigrationPlan, type MigrationPlanValidation, type MigrationProvisionResult, type MigrationStatus, type MigrationTarget,
} from '../lib/microsoftApi';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import './Migration.css';

/**
 * Microsoft 365 -> Google Workspace migration workspace.
 *
 * Helios ORCHESTRATES; Google's native Data Migration does the transfer. This page
 * covers Helios's part: review the source->destination plan, provision the Google
 * destinations, download the mapping CSV for Google's importer, deep-link into the
 * Google console for the transfer itself, and track progress from the read-only
 * data_migration audit stream.
 */

/**
 * What each destination actually is, in the words an admin would use. The table
 * used to print the internal values ('mailbox', 'delegated', 'group'), which meant
 * nothing at a glance and hid the one real decision on this page: a shared mailbox
 * can keep its history for the price of a seat, or go free and lose it.
 */
const DESTINATION_TYPES: Record<string, { label: string; detail: string }> = {
  mailbox: {
    label: 'Personal account',
    detail: 'A licensed Google account for one person. Full history is migrated. Uses a seat.',
  },
  delegated: {
    label: 'Shared inbox, full history',
    detail: 'A licensed Google mailbox the team is given access to. All past mail is migrated. Uses a seat.',
  },
  group: {
    label: 'Shared inbox, new mail only',
    detail: 'A free Google Group. New mail arrives from the switch-over, but past mail is not migrated.',
  },
};

// Friendly labels for the data_migration event names Google emits per object.
const EVENT_LABELS: Record<string, string> = {
  CREATE_GMAIL_MESSAGE: 'Mail',
  CREATE_CALENDAR_EVENT: 'Calendar',
  CREATE_CONTACT: 'Contacts',
  CREATE_FILE: 'Drive',
  CREATE_TASK: 'Tasks',
};

// Compact per-object-type summary for one target, e.g. "Mail 1,203 · Calendar 45".
const dataSummary = (byName: Record<string, number>): string => {
  const parts = Object.entries(byName)
    .filter(([name]) => EVENT_LABELS[name])
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => `${EVENT_LABELS[name]} ${n.toLocaleString()}`);
  return parts.join(' · ') || '—';
};

const CREATE = 'would-create-';

/** What a dry run would create, as the confirmation lists it. */
const toCreate = (preview: MigrationProvisionResult) =>
  preview.results
    .filter((r) => r.action.startsWith(CREATE))
    .map((r) => ({ source: r.source, target: r.target ?? '', type: r.action.slice(CREATE.length) }));

const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const createMessage = (items: ReturnType<typeof toCreate>): string => {
  const groups = items.filter((item) => item.type === 'group').length;
  const accounts = items.length - groups;
  return [
    accounts > 0 && `This creates ${counted(accounts, 'real Google account', 'real Google accounts')}. Each one uses a licence.`,
    groups > 0 && `This creates ${counted(groups, 'Google group', 'Google groups')}.`,
    'Anyone not listed is left as they are.',
  ].filter(Boolean).join(' ');
};

const CONSOLE_LINKS = [
  { label: 'Google Data Migration', url: 'https://admin.google.com/ac/dm' },
  { label: 'Google Users', url: 'https://admin.google.com/ac/users' },
  { label: 'Manage Domains', url: 'https://admin.google.com/ac/domains/manage' },
];

export default function Migration() {
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [validation, setValidation] = useState<MigrationPlanValidation | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [provisioning, setProvisioning] = useState(false);
  const [provisionResult, setProvisionResult] = useState<MigrationProvisionResult | null>(null);
  const [status, setStatus] = useState<MigrationStatus | null>(null);
  // The dry run the open confirmation lists; null when it is closed.
  const [toConfirm, setToConfirm] = useState<MigrationProvisionResult | null>(null);
  // The saved plan is from an earlier version of Helios: nothing acts on it until one is saved again.
  const [planOutdated, setPlanOutdated] = useState(false);
  const [savingPlan, setSavingPlan] = useState(false);

  const loadPlan = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await migrationPlan();
      setPlan(data.plan);
      setValidation(data.validation);
      setPlanOutdated(data.saved_plan_outdated);
    } catch (e: unknown) {
      setError(messageOf(e, 'Failed to load migration plan'));
    } finally {
      setLoading(false);
    }
  };

  const savePlan = async () => {
    if (!plan) return;
    setSavingPlan(true);
    setError(null);
    try {
      const saved = await saveMigrationPlan(plan);
      setPlan(saved.plan);
      setValidation(saved.validation);
      setPlanOutdated(false);
    } catch (e: unknown) {
      setError(messageOf(e, 'Failed to save the migration plan'));
    } finally {
      setSavingPlan(false);
    }
  };

  const loadStatus = async () => {
    try {
      setStatus(await migrationStatus());
    } catch {
      /* status is best-effort */
    }
  };

  useEffect(() => {
    loadPlan();
    loadStatus();
  }, []);

  // The confirmation lists what the server's own dry run answers: the plan it will then run.
  const askProvision = async () => {
    setProvisioning(true);
    setProvisionResult(null);
    setError(null);
    try {
      const preview = await provisionMigration(false);
      if (toCreate(preview).length > 0) setToConfirm(preview);
      else setProvisionResult(preview); // nothing to create, so nothing to confirm
    } catch (e: unknown) {
      setError(messageOf(e, 'Could not list what would be created'));
    } finally {
      setProvisioning(false);
    }
  };

  const confirmProvision = () => {
    setToConfirm(null);
    void runProvision(true);
  };

  const runProvision = async (execute: boolean) => {
    setProvisioning(true);
    setProvisionResult(null);
    try {
      setProvisionResult(await provisionMigration(execute));
      if (execute) loadPlan(); // refresh: destinations now exist
    } catch (e: unknown) {
      setError(messageOf(e, 'Provisioning failed'));
    } finally {
      setProvisioning(false);
    }
  };

  const downloadCsv = async () => {
    try {
      // A CSV file, not a `{ data }` reply.
      const res = await authFetch(`${API_BASE_URL}${MICROSOFT_MIGRATION_PLAN_CSV_PATH}`);
      if (!res.ok) throw new Error('Failed to download CSV');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'm365-google-migration-mapping.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      setError(e.message);
    }
  };

  const targets = plan?.targets || [];
  const confirming = toConfirm ? toCreate(toConfirm) : [];
  const mapped = targets.filter((t) => t.target_google_email);
  const badge = (t: MigrationTarget) => {
    if (t.status === 'ready' && t.target_exists) return <span className="mig-badge ready">ready</span>;
    if (t.target_google_email && !t.target_exists) return <span className="mig-badge pending">needs provisioning</span>;
    return <span className="mig-badge unmapped">unmapped</span>;
  };

  return (
    <div className="migration-page">
      <div className="page-header">
        <div>
          <h1>Migration</h1>
          <p className="page-subtitle">Microsoft 365 → Google Workspace. Helios provisions the destinations and builds the mapping; Google's native Data Migration performs the transfer.</p>
        </div>
        <button className="btn-secondary" onClick={() => { loadPlan(); loadStatus(); }} disabled={loading}>
          <RefreshCw size={16} className={loading ? 'spin' : ''} /> Refresh
        </button>
      </div>

      {error && (
        <div className="mig-error"><AlertTriangle size={16} /> {error}</div>
      )}

      {planOutdated && (
        <div className="mig-error" role="alert">
          <AlertTriangle size={16} />
          <span>
            The saved migration plan is from an earlier version of Helios and can no longer be read. The choices made
            in it are gone: anyone who was left out, or sent to another destination, is back at the default below.
            This page cannot change a destination. Today those choices can only be made again through the API
            (<code>PUT /api/v1/microsoft/migration/plan</code>). Save this plan only if every row below is right as it is.
          </span>
          <button className="btn-secondary" onClick={savePlan} disabled={savingPlan || loading}>
            {savingPlan ? 'Saving...' : 'Save this plan'}
          </button>
        </div>
      )}

      {/* Validation summary */}
      {validation && (
        <div className="mig-summary">
          <div className="mig-card"><div className="mig-card-num">{targets.length}</div><div className="mig-card-label">Sources</div></div>
          <div className="mig-card"><div className="mig-card-num">{validation.ready_count}</div><div className="mig-card-label">Ready</div></div>
          <div className="mig-card"><div className="mig-card-num">{validation.missing_destination.length}</div><div className="mig-card-label">Need provisioning</div></div>
          <div className="mig-card"><div className="mig-card-num">{validation.unmapped.length}</div><div className="mig-card-label">Unmapped</div></div>
        </div>
      )}

      {/* Actions */}
      <div className="mig-actions">
        <button className="btn-secondary" onClick={() => void runProvision(false)} disabled={provisioning || planOutdated || mapped.length === 0}>
          <PlayCircle size={16} /> Preview provisioning (dry-run)
        </button>
        <button className="btn-primary" onClick={() => void askProvision()} disabled={provisioning || planOutdated || mapped.length === 0}>
          <PlayCircle size={16} /> Provision destinations
        </button>
        <button className="btn-secondary" onClick={downloadCsv} disabled={!validation || planOutdated || validation.ready_count === 0}>
          <Download size={16} /> Download import CSV
        </button>
      </div>

      {/* Provision results */}
      {provisionResult && (
        <div className="mig-provision-result">
          <strong>{provisionResult.execute ? `Created ${provisionResult.created}` : `Would create ${provisionResult.would_create}`}</strong>
          <ul>
            {provisionResult.results.filter((r) => r.action !== 'skipped-unmapped').map((r, i) => (
              <li key={i}>
                {r.source}{r.target ? ` → ${r.target}` : ''} : <code>{r.action}</code>
                {r.error ? <span className="mig-row-error"> ({r.error})</span> : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Plan table */}
      {loading ? (
        <div className="mig-loading">Loading migration plan…</div>
      ) : (
        <div className="mig-table-wrap">
          <table className="mig-table">
            <thead>
              <tr>
                <th>Source (M365)</th>
                <th>Destination (Google)</th>
                <th>Type</th>
                <th>Data</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {targets.map((t) => (
                <tr key={t.source_microsoft_365_id}>
                  <td><div className="mig-email">{t.source_email}</div><div className="mig-sub">{t.source_name}</div></td>
                  <td>{t.target_google_email || <span className="mig-sub">—</span>}</td>
                  <td>
                    <span
                      className={`mig-type ${t.destination_type}`}
                      title={DESTINATION_TYPES[t.destination_type]?.detail}
                    >
                      {DESTINATION_TYPES[t.destination_type]?.label ?? t.destination_type}
                    </span>
                  </td>
                  <td className="mig-data">
                    {(['mail', 'drive', 'calendar', 'contacts'] as const).filter((k) => t.transfer[k]).join(', ') || '—'}
                  </td>
                  <td>{badge(t)}</td>
                </tr>
              ))}
              {targets.length === 0 && (
                <tr><td colSpan={5} className="mig-empty">No Microsoft 365 sources. Connect Microsoft 365 and sync first.</td></tr>
              )}
            </tbody>
          </table>
          {targets.length > 0 && (
            <dl className="mig-type-legend">
              {Object.entries(DESTINATION_TYPES).map(([key, info]) => (
                <div key={key}>
                  <dt><span className={`mig-type ${key}`}>{info.label}</span></dt>
                  <dd>{info.detail}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      )}

      {/* Run the transfer (Google console) */}
      <div className="mig-section">
        <h2>Run the transfer in Google</h2>
        <p className="mig-sub">Google's cross-cloud transfer runs in the Google Admin console — there's no start API. Provision destinations here, download the CSV, then run the import there.</p>
        <div className="mig-links">
          {CONSOLE_LINKS.map((l) => (
            <a key={l.url} href={l.url} target="_blank" rel="noopener noreferrer" className="mig-link">
              <ExternalLink size={14} /> {l.label}
            </a>
          ))}
        </div>
      </div>

      {/* Status (read-only, from data_migration audit stream) */}
      <div className="mig-section">
        <h2>Transfer progress</h2>
        {status?.summary && status.summary.total > 0 ? (
          <>
            <div className="mig-status-row">
              <span><CheckCircle2 size={14} /> {status.summary.total.toLocaleString()} events</span>
              {status.summary.failures > 0 && <span className="mig-row-error"><AlertTriangle size={14} /> {status.summary.failures.toLocaleString()} failures</span>}
            </div>
            {status.summary.truncated && (
              <p className="mig-sub mig-truncated">
                <AlertTriangle size={13} /> Counts are a lower bound — the audit window returned more pages than were read
                {status.summary.pages_fetched ? ` (${status.summary.pages_fetched} pages)` : ''}. Narrow the window or raise <code>max_pages</code> for an exact total.
              </p>
            )}
            <ul className="mig-status-breakdown">
              {Object.entries(status.summary.by_name).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, n]) => (
                <li key={name}><code>{name}</code>: {n.toLocaleString()}</li>
              ))}
            </ul>

            {/* Per-migrated-user breakdown */}
            {status.by_user && status.by_user.length > 0 && (
              <div className="mig-table-wrap mig-status-table">
                <table className="mig-table">
                  <thead>
                    <tr>
                      <th>User</th>
                      <th>Data migrated</th>
                      <th>Objects</th>
                      <th>Status</th>
                      <th>Last activity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {status.by_user.map((g, i) => (
                      <tr key={g.user || `grp-${i}`}>
                        <td><div className="mig-email">{g.user}</div></td>
                        <td className="mig-data">{dataSummary(g.by_name)}</td>
                        <td>{g.total.toLocaleString()}</td>
                        <td>
                          {g.failures > 0
                            ? <span className="mig-badge mig-badge-fail"><AlertTriangle size={12} /> {g.failures.toLocaleString()} failed</span>
                            : <span className="mig-badge ready"><CheckCircle2 size={12} /> ok</span>}
                        </td>
                        <td className="mig-sub">{g.last_activity ? new Date(g.last_activity).toLocaleString() : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Failed-item detail (what failed, not just how many) */}
            {status.failures && status.failures.length > 0 && (
              <div className="mig-failures">
                <h3><AlertTriangle size={14} /> Failed items</h3>
                <ul className="mig-failures-list">
                  {status.failures.slice(0, 25).map((f, i) => (
                    <li key={i}>
                      {f.user && <div className="mig-email">{f.user}</div>}
                      <div className="mig-fail-path">
                        {f.source && <code>{f.source}</code>}
                        {f.source && f.target && ' → '}
                        {f.target && <code>{f.target}</code>}
                        {!f.source && !f.target && <span className="mig-sub">(no source/target reported)</span>}
                      </div>
                      {f.reason && <div className="mig-fail-reason">{f.reason}</div>}
                      {f.timestamp && <div className="mig-sub">{new Date(f.timestamp).toLocaleString()}</div>}
                    </li>
                  ))}
                </ul>
                {status.failures.length > 25 && (
                  <p className="mig-sub">Showing 25 of {status.summary.failures.toLocaleString()} failures. Narrow the window to see others.</p>
                )}
              </div>
            )}
          </>
        ) : (
          <p className="mig-sub">
            No migration activity in the last {status?.window_days ?? 60} days. This tracks Google's
            Data Migration service, which imports mail, calendar and contacts from Microsoft 365.
            Drive and Calendar ownership handovers from offboarding are a different Google feature
            and appear on that person's offboarding record, not here.
          </p>
        )}
      </div>

      {/* Provision Accounts Confirmation */}
      <ConfirmDialog
        isOpen={toConfirm !== null}
        title="Provision destinations"
        message={createMessage(confirming)}
        variant="warning"
        confirmText="Continue"
        onConfirm={confirmProvision}
        onCancel={() => setToConfirm(null)}
      >
        <ul className="mig-confirm-list" aria-label="Will be created">
          {confirming.map((item) => (
            <li key={item.target}>
              <div className="mig-email">{item.target}</div>
              <div className="mig-sub">{DESTINATION_TYPES[item.type]?.label ?? item.type}, from {item.source}</div>
            </li>
          ))}
        </ul>
      </ConfirmDialog>
    </div>
  );
}

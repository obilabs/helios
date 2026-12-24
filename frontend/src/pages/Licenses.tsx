import React, { useState, useEffect } from 'react';
import { Key, Building2, RefreshCw, Users, ChevronRight, X, AlertCircle } from 'lucide-react';
import './Licenses.css';
import { messageOf } from '../config/api';
import { licenseOverview, listLicenseUsers, type GoogleLicensesSync, type LicenseRow } from '../lib/microsoftApi';
import { notReported, seatTotalText } from '../lib/licenseText';

/**
 * The licences Google Workspace and Microsoft 365 report for the tenant.
 * Every number here is filled by a sync, never entered in Helios, so the page
 * only shows them: nothing is editable. A number the vendor does not report
 * says so; it is never shown as 0. Google's seat totals come from its usage
 * report, which is days behind, so each shows its date.
 */

type License = LicenseRow;
type Source = License['source'];

interface LicenseUser {
  email: string;
  userId: string;
}

const PLATFORM: Record<Source, { short: string; long: string; badge: string }> = {
  google_workspace: { short: 'Google', long: 'Google Workspace', badge: 'google' },
  microsoft_365: { short: 'Microsoft', long: 'Microsoft 365', badge: 'microsoft' },
};

const formatCount = (count: number | null, source: Source) => (count === null ? notReported(source) : count.toLocaleString());

const formatTime = (time: string) => new Date(time).toLocaleString();

/** What the reader must know about the Google rows: nothing read yet, or not everything read. */
const googleNotice = (sync: GoogleLicensesSync | null): string | null => {
  if (!sync || sync.status === 'completed') return null;
  if (sync.status === 'never') return 'Google Workspace licenses have not been synced yet. They appear after the next Google Workspace sync.';
  if (sync.status === 'partial') return sync.error;
  const shown = sync.last_synced_at
    ? `The Google licenses shown are from ${formatTime(sync.last_synced_at)}.`
    : 'No Google licenses have been stored yet.';
  return `The last Google license sync failed. ${sync.error ?? ''} ${shown}`.replace(/\s+/g, ' ');
};

const getUsagePercentage = (assigned: number | null, seats: number | null) => {
  if (seats === null || seats <= 0 || assigned === null || assigned < 0) return null;
  return Math.min(100, Math.round((assigned / seats) * 100));
};

const getUsageColor = (percentage: number | null) => {
  if (percentage === null) return 'var(--color-text-muted)';
  if (percentage >= 90) return 'var(--color-error)';
  if (percentage >= 75) return 'var(--color-warning)';
  return 'var(--color-success)';
};

const Licenses: React.FC = () => {
  const [licenses, setLicenses] = useState<License[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | Source>('all');
  const [selectedLicense, setSelectedLicense] = useState<License | null>(null);
  const [licenseUsers, setLicenseUsers] = useState<LicenseUser[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [googleSync, setGoogleSync] = useState<GoogleLicensesSync | null>(null);
  const [summary, setSummary] = useState({ total: 0, google_workspace: 0, microsoft_365: 0 });

  const fetchLicenses = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await licenseOverview();
      setLicenses(data.licenses || []);
      setGoogleSync(data.google_workspace_sync ?? null);
      setSummary({
        total: data.summary?.total || 0,
        google_workspace: data.summary?.google_workspace || 0,
        microsoft_365: data.summary?.microsoft_365 || 0,
      });
    } catch (err) {
      setLicenses([]);
      setGoogleSync(null);
      setError(messageOf(err, 'Failed to fetch licenses'));
    } finally {
      setLoading(false);
    }
  };

  const fetchLicenseUsers = async (license: License) => {
    setLoadingUsers(true);
    setUsersError(null);
    try {
      // A Google licence's external_id is productId/skuId.
      const [productId, skuId] = license.external_id.split('/');
      // Every holder, every page.
      setLicenseUsers(await listLicenseUsers<LicenseUser>(productId, skuId ?? ''));
    } catch (err) {
      setLicenseUsers([]);
      setUsersError(messageOf(err, 'Could not read the users from Google Workspace'));
    } finally {
      setLoadingUsers(false);
    }
  };

  useEffect(() => {
    fetchLicenses();
  }, []);

  useEffect(() => {
    if (selectedLicense && selectedLicense.source === 'google_workspace') {
      fetchLicenseUsers(selectedLicense);
    }
  }, [selectedLicense]);

  const filteredLicenses = licenses.filter(lic =>
    filter === 'all' || lic.source === filter
  );
  // "Not reported by Google" is only known after a complete sync; until then the total may just not have been read.
  const noTotal = (source: Source) =>
    source === 'google_workspace' && googleSync?.status !== 'completed' ? 'Not available' : notReported(source);
  const notice = filter === 'microsoft_365' ? null : googleNotice(googleSync);

  return (
    <div className="licenses-page">
      <div className="page-header">
        <div className="header-content">
          <Key className="header-icon" size={24} />
          <div>
            <h1>Licenses</h1>
            <p className="header-subtitle">
              Licenses Google Workspace and Microsoft 365 report for your organization
            </p>
          </div>
        </div>
        <button className="btn-secondary" onClick={fetchLicenses} disabled={loading}>
          <RefreshCw size={16} className={loading ? 'spinning' : ''} />
          Refresh
        </button>
      </div>

      {/* Summary Cards: counts of what was read, so none while the read failed. */}
      {!error && (
        <div className="license-summary">
          <div className="summary-card">
            <div className="summary-icon total">
              <Key size={20} />
            </div>
            <div className="summary-content">
              <span className="summary-value">{summary.total}</span>
              <span className="summary-label">Total License Types</span>
            </div>
          </div>
          <div className="summary-card" onClick={() => setFilter('google_workspace')}>
            <div className="summary-icon google">
              <Building2 size={20} />
            </div>
            <div className="summary-content">
              <span className="summary-value">{summary.google_workspace}</span>
              <span className="summary-label">Google Workspace</span>
            </div>
          </div>
          <div className="summary-card" onClick={() => setFilter('microsoft_365')}>
            <div className="summary-icon microsoft">
              <Building2 size={20} />
            </div>
            <div className="summary-content">
              <span className="summary-value">{summary.microsoft_365}</span>
              <span className="summary-label">Microsoft 365</span>
            </div>
          </div>
        </div>
      )}

      {/* Filter Tabs */}
      <div className="filter-tabs">
        <button
          className={`filter-tab ${filter === 'all' ? 'active' : ''}`}
          onClick={() => setFilter('all')}
        >
          All Providers
        </button>
        <button
          className={`filter-tab ${filter === 'google_workspace' ? 'active' : ''}`}
          onClick={() => setFilter('google_workspace')}
        >
          Google Workspace
        </button>
        <button
          className={`filter-tab ${filter === 'microsoft_365' ? 'active' : ''}`}
          onClick={() => setFilter('microsoft_365')}
        >
          Microsoft 365
        </button>
      </div>

      {/* Error State: the read failed, so there is no list to show (not an empty one). */}
      {error && (
        <div className="error-banner" role="alert">
          <AlertCircle size={16} />
          {error}
        </div>
      )}

      {!error && !loading && notice && (
        <div className="notice-banner" role="status">
          <AlertCircle size={16} />
          {notice}
        </div>
      )}

      {/* Loading State */}
      {loading ? (
        <div className="loading-state">
          <RefreshCw size={24} className="spinning" />
          <p>Loading licenses...</p>
        </div>
      ) : error ? null : (
        /* License Table */
        <div className="licenses-table-container responsive-table">
          <table className="licenses-table">
            <thead>
              <tr>
                <th>License</th>
                <th>Provider</th>
                <th>Assigned</th>
                <th>Seats</th>
                <th>Usage</th>
                <th>Last synced</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {filteredLicenses.length === 0 ? (
                <tr>
                  <td colSpan={7} className="empty-state" data-label="">
                    <Key size={32} />
                    <p>No licenses found</p>
                    <span>Licenses appear here after Google Workspace or Microsoft 365 is connected and synced</span>
                  </td>
                </tr>
              ) : (
                filteredLicenses.map((license) => {
                  const percentage = getUsagePercentage(license.seats_assigned, license.seat_count);
                  return (
                    <tr
                      key={license.id}
                      className={selectedLicense?.id === license.id ? 'selected' : ''}
                      onClick={() => setSelectedLicense(license)}
                    >
                      <td data-label="License">
                        <div className="license-name">
                          <strong>{license.name}</strong>
                          {license.sku_code && license.sku_code !== license.name && (
                            <span className="license-description">{license.sku_code}</span>
                          )}
                        </div>
                      </td>
                      <td data-label="Provider">
                        <span className={`provider-badge ${PLATFORM[license.source].badge}`}>
                          {PLATFORM[license.source].short}
                        </span>
                      </td>
                      <td className="count-cell" data-label="Assigned">
                        {formatCount(license.seats_assigned, license.source)}
                      </td>
                      <td className="count-cell" data-label="Seats">
                        {license.seat_count === null ? noTotal(license.source) : seatTotalText(license)}
                      </td>
                      <td data-label="Usage">
                        {percentage !== null ? (
                          <div className="usage-bar-container">
                            <div
                              className="usage-bar"
                              style={{
                                width: `${percentage}%`,
                                backgroundColor: getUsageColor(percentage)
                              }}
                            />
                            <span className="usage-text">{percentage}%</span>
                          </div>
                        ) : (
                          <span className="usage-na">{license.seat_count === null ? noTotal(license.source) : 'No seats'}</span>
                        )}
                      </td>
                      <td data-label="Last synced">{formatTime(license.last_synced_at)}</td>
                      <td data-label="">
                        <ChevronRight size={16} className="row-chevron" />
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* License Users Slide-out */}
      {selectedLicense && (
        <div className="license-slideout" role="dialog" aria-label={selectedLicense.name}>
          <div className="slideout-header">
            <div>
              <h2>{selectedLicense.name}</h2>
              <span className={`provider-badge ${PLATFORM[selectedLicense.source].badge}`}>
                {PLATFORM[selectedLicense.source].long}
              </span>
            </div>
            <button className="close-btn" onClick={() => setSelectedLicense(null)} aria-label="Close">
              <X size={20} />
            </button>
          </div>

          <div className="slideout-content">
            <div className="license-stats">
              <div className="stat-item">
                <span className="stat-label">Seats</span>
                <span className="stat-value">{selectedLicense.seat_count === null ? noTotal(selectedLicense.source) : seatTotalText(selectedLicense)}</span>
              </div>
              <div className="stat-item">
                <span className="stat-label">Assigned</span>
                <span className="stat-value">{formatCount(selectedLicense.seats_assigned, selectedLicense.source)}</span>
              </div>
              <div className="stat-item">
                <span className="stat-label">Available</span>
                <span className="stat-value">{selectedLicense.seats_available === null && selectedLicense.seat_count !== null
                    ? 'More assigned since the total was reported'
                    : selectedLicense.seats_available?.toLocaleString() ?? noTotal(selectedLicense.source)}</span>
              </div>
            </div>
            <p className="license-description">
              {`From ${PLATFORM[selectedLicense.source].long}, synced ${formatTime(selectedLicense.last_synced_at)}`}
            </p>

            <div className="users-section">
              <h3>
                <Users size={16} />
                Assigned Users
              </h3>

              {loadingUsers ? (
                <div className="loading-users">
                  <RefreshCw size={16} className="spinning" />
                  Loading users...
                </div>
              ) : usersError && selectedLicense.source === 'google_workspace' ? (
                <div className="no-users" role="alert">{usersError}</div>
              ) : licenseUsers.length === 0 ? (
                <div className="no-users">
                  {selectedLicense.source === 'google_workspace'
                    ? 'Nobody holds this license'
                    : 'User list not available for Microsoft licenses'}
                </div>
              ) : (
                <ul className="users-list">
                  {licenseUsers.map((user) => (
                    <li key={user.email}>
                      <Users size={14} />
                      {user.email}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Licenses;

import React, { useState, useEffect } from 'react';
import { Key, Building2, RefreshCw, Users, ChevronRight, X, AlertCircle } from 'lucide-react';
import './Licenses.css';
import { messageOf } from '../config/api';
import { licenseOverview, listLicenseUsers, type LicenseRow } from '../lib/microsoftApi';

/**
 * The licences Google Workspace and Microsoft 365 report for the tenant.
 * Every number here is filled by a sync (or, for Google, read from Google),
 * never entered in Helios, so the page only shows them: nothing is editable.
 * A number the vendor does not report says so; it is never shown as 0.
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

const NOT_REPORTED = 'Not reported';

const formatCount = (count: number | null) => (count === null ? NOT_REPORTED : count.toLocaleString());

const formatSynced = (license: License) =>
  license.last_synced_at
    ? new Date(license.last_synced_at).toLocaleString()
    : `Read live from ${PLATFORM[license.source].long}`;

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
  const [summary, setSummary] = useState({ total: 0, google_workspace: 0, microsoft_365: 0 });

  const fetchLicenses = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await licenseOverview();
      setLicenses(data.licenses || []);
      setSummary({
        total: data.summary?.total || 0,
        google_workspace: data.summary?.google_workspace || 0,
        microsoft_365: data.summary?.microsoft_365 || 0,
      });
    } catch (err) {
      setLicenses([]);
      setError(messageOf(err, 'Failed to fetch licenses'));
    } finally {
      setLoading(false);
    }
  };

  const fetchLicenseUsers = async (license: License) => {
    setLoadingUsers(true);
    try {
      // A Google licence's external_id is productId/skuId.
      const [productId, skuId] = license.external_id.split('/');
      // Every holder, every page.
      setLicenseUsers(await listLicenseUsers<LicenseUser>(productId, skuId ?? ''));
    } catch {
      setLicenseUsers([]);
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
                        {formatCount(license.seats_assigned)}
                      </td>
                      <td className="count-cell" data-label="Seats">
                        {formatCount(license.seat_count)}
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
                          <span className="usage-na">{NOT_REPORTED}</span>
                        )}
                      </td>
                      <td data-label="Last synced">{formatSynced(license)}</td>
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
                <span className="stat-value">{formatCount(selectedLicense.seat_count)}</span>
              </div>
              <div className="stat-item">
                <span className="stat-label">Assigned</span>
                <span className="stat-value">{formatCount(selectedLicense.seats_assigned)}</span>
              </div>
              <div className="stat-item">
                <span className="stat-label">Available</span>
                <span className="stat-value">{formatCount(selectedLicense.seats_available)}</span>
              </div>
            </div>
            <p className="license-description">
              {selectedLicense.last_synced_at
                ? `From ${PLATFORM[selectedLicense.source].long}, synced ${formatSynced(selectedLicense)}`
                : formatSynced(selectedLicense)}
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
              ) : licenseUsers.length === 0 ? (
                <div className="no-users">
                  {selectedLicense.source === 'google_workspace'
                    ? 'No users found or Licensing API scope not delegated'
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

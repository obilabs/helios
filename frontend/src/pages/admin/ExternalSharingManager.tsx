import React, { useState, useEffect } from 'react';
import {
  Shield,
  Search,
  AlertTriangle,
  ExternalLink,
  Trash2,
  Download,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Filter,
  Users,
  Globe,
  Link2,
  FileText,
  AlertCircle
} from 'lucide-react';
import { authFetch, messageOf } from '../../config/api';
import { bulkRevokeExternalShares, externalSharingSummary, revokeExternalShare, scanExternalSharing } from '../../lib/googleWorkspaceApi';
import { ConfirmDialog } from '../../components/ui/ConfirmDialog';
import './ExternalSharingManager.css';
import { errorText } from '../../lib/errorText';

// Types
interface ExternalShare {
  file_id: string;
  file_name: string;
  file_type: string;
  shared_with: string;
  share_type: 'user' | 'domain' | 'anyone';
  permission_id: string;
  role: string;
  is_personal_account: boolean;
  shared_by_email?: string;
  risk_level: 'high' | 'medium' | 'low';
  web_view_link?: string;
}

interface AuditSummary {
  total_files: number;
  total_shared_externally: number;
  shared_with_external_domains: number;
  shared_with_personal_accounts: number;
  shared_with_anyone: number;
  high_risk_files: number;
  medium_risk_files: number;
  low_risk_files: number;
  last_scan_at?: string;
  accounts_scanned?: number;
  accounts_not_scanned?: Array<{ email: string; reason: string }>;
  truncated?: boolean;
}

type RiskFilter = 'all' | 'high' | 'medium' | 'low';

export const ExternalSharingManager: React.FC = () => {
  // State
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<AuditSummary | null>(null);
  const [shares, setShares] = useState<ExternalShare[]>([]);
  const [selectedShares, setSelectedShares] = useState<Set<string>>(new Set());
  const [riskFilter, setRiskFilter] = useState<RiskFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortField, setSortField] = useState<'file_name' | 'risk_level' | 'share_type'>('risk_level');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [revoking, setRevoking] = useState(false);
  const [exporting, setExporting] = useState(false);

  // Confirmation dialog state
  const [showBulkRevokeConfirm, setShowBulkRevokeConfirm] = useState(false);
  const [shareToRevoke, setShareToRevoke] = useState<ExternalShare | null>(null);

  // Fetch summary on mount
  useEffect(() => {
    fetchSummary();
  }, []);

  const fetchSummary = async () => {
    setLoading(true);
    setError(null);
    try {
      setSummary(await externalSharingSummary());
    } catch (err) {
      setError(messageOf(err, 'Failed to fetch summary'));
    } finally {
      setLoading(false);
    }
  };

  const runFullScan = async () => {
    setScanning(true);
    setError(null);
    try {
      const data = await scanExternalSharing<{ shares: ExternalShare[]; summary: any }>({ max_files: 1000 });
      setShares(data.shares || []);
      setSummary(data.summary);
      setSelectedShares(new Set());
    } catch (err) {
      setError(messageOf(err, 'Scan failed'));
    } finally {
      setScanning(false);
    }
  };

  const handleBulkRevokeClick = () => {
    if (selectedShares.size === 0) return;
    setShowBulkRevokeConfirm(true);
  };

  const revokeSelected = async () => {
    setShowBulkRevokeConfirm(false);
    setRevoking(true);
    setError(null);

    const sharesToRevoke = shares
      .filter(s => selectedShares.has(`${s.file_id}-${s.permission_id}`))
      .map(s => ({ file_id: s.file_id, permission_id: s.permission_id, owner_email: s.shared_by_email }));

    try {
      const data = await bulkRevokeExternalShares<{ success_count: number; failure_count: number; results: any[] }>(sharesToRevoke);

      if (data.success_count > 0) {
        // Remove revoked shares from list
        const revokedIds = new Set(
          data.results
            .filter((r: any) => r.success)
            .map((r: any) => `${r.file_id}-${r.permission_id}`)
        );
        setShares(prev => prev.filter(s => !revokedIds.has(`${s.file_id}-${s.permission_id}`)));
        setSelectedShares(new Set());

        // Refresh summary
        fetchSummary();
      }

      if (data.failure_count > 0) {
        setError(`${data.failure_count} revocation(s) failed. ${data.success_count} succeeded.`);
      }
    } catch (err) {
      setError(messageOf(err, 'Failed to revoke access'));
    } finally {
      setRevoking(false);
    }
  };

  const revokeSingleShare = async () => {
    if (!shareToRevoke) return;

    try {
      await revokeExternalShare({
        file_id: shareToRevoke.file_id,
        permission_id: shareToRevoke.permission_id,
        owner_email: shareToRevoke.shared_by_email
      });
      setShares(prev =>
        prev.filter(s =>
          !(s.file_id === shareToRevoke.file_id && s.permission_id === shareToRevoke.permission_id)
        )
      );
      fetchSummary();
    } catch (err) {
      setError(messageOf(err, 'Failed to revoke access'));
    } finally {
      setShareToRevoke(null);
    }
  };

  const exportReport = async () => {
    setExporting(true);
    try {
      const response = await authFetch('/api/v1/external-sharing/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ risk_level: riskFilter === 'all' ? undefined : riskFilter })
      });

      if (response.ok) {
        const blob = await response.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `external-sharing-report-${new Date().toISOString().split('T')[0]}.csv`;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        document.body.removeChild(a);
      } else {
        const data = await response.json();
        setError(errorText(data.error, 'Export failed'));
      }
    } catch (err: any) {
      setError(err.message || 'Failed to export report');
    } finally {
      setExporting(false);
    }
  };

  // Filter and sort shares
  const filteredShares = shares
    .filter(share => {
      if (riskFilter !== 'all' && share.risk_level !== riskFilter) return false;
      if (searchQuery) {
        const query = searchQuery.toLowerCase();
        return (
          share.file_name.toLowerCase().includes(query) ||
          share.shared_with.toLowerCase().includes(query) ||
          share.shared_by_email?.toLowerCase().includes(query)
        );
      }
      return true;
    })
    .sort((a, b) => {
      let comparison = 0;
      if (sortField === 'file_name') {
        comparison = a.file_name.localeCompare(b.file_name);
      } else if (sortField === 'risk_level') {
        const order = { high: 3, medium: 2, low: 1 };
        comparison = order[a.risk_level] - order[b.risk_level];
      } else if (sortField === 'share_type') {
        comparison = a.share_type.localeCompare(b.share_type);
      }
      return sortDirection === 'asc' ? comparison : -comparison;
    });

  const toggleSort = (field: typeof sortField) => {
    if (sortField === field) {
      setSortDirection(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('desc');
    }
  };

  const toggleSelectAll = () => {
    if (selectedShares.size === filteredShares.length) {
      setSelectedShares(new Set());
    } else {
      setSelectedShares(new Set(filteredShares.map(s => `${s.file_id}-${s.permission_id}`)));
    }
  };

  const toggleShare = (share: ExternalShare) => {
    const key = `${share.file_id}-${share.permission_id}`;
    setSelectedShares(prev => {
      const newSet = new Set(prev);
      if (newSet.has(key)) {
        newSet.delete(key);
      } else {
        newSet.add(key);
      }
      return newSet;
    });
  };

  const getRiskBadgeClass = (level: string) => {
    switch (level) {
      case 'high': return 'risk-badge risk-high';
      case 'medium': return 'risk-badge risk-medium';
      case 'low': return 'risk-badge risk-low';
      default: return 'risk-badge';
    }
  };

  const getShareTypeIcon = (type: string) => {
    switch (type) {
      case 'anyone': return <Globe size={14} />;
      case 'domain': return <Users size={14} />;
      case 'user': return <FileText size={14} />;
      default: return <Link2 size={14} />;
    }
  };

  return (
    <div className="external-sharing-manager">
      {/* Header */}
      <div className="page-header">
        <div className="header-content">
          <div className="header-icon">
            <Shield size={24} />
          </div>
          <div className="header-text">
            <h1>External Sharing Manager</h1>
            <p>Audit and manage files shared outside your organization</p>
          </div>
        </div>
        <div className="header-actions">
          <button
            className="btn btn-secondary"
            onClick={exportReport}
            disabled={exporting || shares.length === 0}
          >
            <Download size={16} />
            {exporting ? 'Exporting...' : 'Export CSV'}
          </button>
          <button
            className="btn btn-primary"
            onClick={runFullScan}
            disabled={scanning}
          >
            <RefreshCw size={16} className={scanning ? 'spin' : ''} />
            {scanning ? 'Scanning...' : 'Run Full Scan'}
          </button>
        </div>
      </div>

      {/* Error Banner */}
      {error && (
        <div className="alert alert-error">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      {/* A scan that skipped accounts or stopped early is not a clean result. */}
      {summary && ((summary.accounts_not_scanned?.length ?? 0) > 0 || summary.truncated) && (
        <div className="error-banner" role="alert" data-testid="scan-incomplete">
          <AlertTriangle size={16} />
          <span>
            This scan is incomplete.
            {summary.truncated && ' It stopped at the file limit.'}
            {(summary.accounts_not_scanned?.length ?? 0) > 0 &&
              ` Not scanned: ${summary.accounts_not_scanned!
                .map(a => `${a.email} (${a.reason})`)
                .join(', ')}.`}
          </span>
        </div>
      )}

      {/* Summary Cards */}
      {summary && (
        <div className="summary-grid">
          <div className="summary-card">
            <div className="card-icon total">
              <FileText size={20} />
            </div>
            <div className="card-content">
              <div className="card-value">{summary.total_shared_externally}</div>
              <div className="card-label">External Shares</div>
            </div>
          </div>
          <div className="summary-card clickable" onClick={() => setRiskFilter('high')}>
            <div className="card-icon high">
              <AlertTriangle size={20} />
            </div>
            <div className="card-content">
              <div className="card-value">{summary.high_risk_files}</div>
              <div className="card-label">High Risk</div>
            </div>
          </div>
          <div className="summary-card">
            <div className="card-icon personal">
              <Users size={20} />
            </div>
            <div className="card-content">
              <div className="card-value">{summary.shared_with_personal_accounts}</div>
              <div className="card-label">Personal Accounts</div>
            </div>
          </div>
          <div className="summary-card">
            <div className="card-icon anyone">
              <Globe size={20} />
            </div>
            <div className="card-content">
              <div className="card-value">{summary.shared_with_anyone}</div>
              <div className="card-label">Anyone with Link</div>
            </div>
          </div>
        </div>
      )}

      {/* No Scan Yet */}
      {!loading && shares.length === 0 && !scanning && (
        <div className="empty-state">
          <Shield size={48} />
          {/* The cards above come from the summary; the list of files only
              comes from a scan run on this page. Say which of the two is
              missing, so counts are never shown above "no results". */}
          {summary && summary.total_shared_externally > 0 ? (
            <>
              <h2>
                {summary.total_shared_externally} external {summary.total_shared_externally === 1 ? 'share' : 'shares'} found
              </h2>
              <p>Run a scan to list the files and who they are shared with.</p>
            </>
          ) : summary ? (
            <>
              <h2>No external shares found</h2>
              <p>The last check found no files shared outside your organization. Run a scan to check again.</p>
            </>
          ) : (
            <>
              <h2>No scan results yet</h2>
              <p>Run a full scan to discover files shared outside your organization.</p>
            </>
          )}
          <button className="btn btn-primary" onClick={runFullScan}>
            <RefreshCw size={16} />
            {summary && summary.total_shared_externally > 0 ? 'List the files' : 'Start Scan'}
          </button>
        </div>
      )}

      {/* Results Table */}
      {shares.length > 0 && (
        <div className="results-section">
          {/* Toolbar */}
          <div className="results-toolbar">
            <div className="toolbar-left">
              <div className="search-input">
                <Search size={16} />
                <input
                  type="text"
                  placeholder="Search files or users..."
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
              </div>
              <div className="filter-dropdown">
                <Filter size={16} />
                <select value={riskFilter} onChange={e => setRiskFilter(e.target.value as RiskFilter)}>
                  <option value="all">All Risk Levels</option>
                  <option value="high">High Risk</option>
                  <option value="medium">Medium Risk</option>
                  <option value="low">Low Risk</option>
                </select>
              </div>
            </div>
            <div className="toolbar-right">
              {selectedShares.size > 0 && (
                <button
                  className="btn btn-danger"
                  onClick={handleBulkRevokeClick}
                  disabled={revoking}
                >
                  <Trash2 size={16} />
                  {revoking ? 'Revoking...' : `Revoke ${selectedShares.size} Selected`}
                </button>
              )}
            </div>
          </div>

          {/* Table */}
          <div className="results-table-container responsive-table">
            <table className="results-table">
              <thead>
                <tr>
                  <th className="checkbox-col">
                    <input
                      type="checkbox"
                      checked={selectedShares.size === filteredShares.length && filteredShares.length > 0}
                      onChange={toggleSelectAll}
                    />
                  </th>
                  <th className="sortable" onClick={() => toggleSort('file_name')}>
                    File Name
                    {sortField === 'file_name' && (
                      sortDirection === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />
                    )}
                  </th>
                  <th>Shared With</th>
                  <th className="sortable" onClick={() => toggleSort('share_type')}>
                    Type
                    {sortField === 'share_type' && (
                      sortDirection === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />
                    )}
                  </th>
                  <th className="sortable" onClick={() => toggleSort('risk_level')}>
                    Risk
                    {sortField === 'risk_level' && (
                      sortDirection === 'asc' ? <ChevronUp size={14} /> : <ChevronDown size={14} />
                    )}
                  </th>
                  <th>Owner</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredShares.map(share => (
                  <tr key={`${share.file_id}-${share.permission_id}`}>
                    <td className="checkbox-col" data-label="">
                      <input
                        type="checkbox"
                        checked={selectedShares.has(`${share.file_id}-${share.permission_id}`)}
                        onChange={() => toggleShare(share)}
                      />
                    </td>
                    <td className="file-name-cell" data-label="File Name">
                      <div className="file-name">
                        {share.file_name}
                        {share.web_view_link && (
                          <a
                            href={share.web_view_link}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="external-link"
                            title="Open in Drive"
                          >
                            <ExternalLink size={12} />
                          </a>
                        )}
                      </div>
                      <div className="file-type">{share.file_type}</div>
                    </td>
                    <td data-label="Shared With">
                      <div className="shared-with">
                        {share.shared_with}
                        {share.is_personal_account && (
                          <span className="personal-badge" title="Personal email account">
                            Personal
                          </span>
                        )}
                      </div>
                    </td>
                    <td data-label="Type">
                      <span className="share-type">
                        {getShareTypeIcon(share.share_type)}
                        {share.share_type}
                      </span>
                    </td>
                    <td data-label="Risk">
                      <span className={getRiskBadgeClass(share.risk_level)}>
                        {share.risk_level}
                      </span>
                    </td>
                    <td className="owner-cell" data-label="Owner">
                      {share.shared_by_email || 'Unknown'}
                    </td>
                    <td className="actions-cell" data-label="Actions">
                      <button
                        className="btn btn-sm btn-icon"
                        title="Revoke access"
                        onClick={() => setShareToRevoke(share)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Results Footer */}
          <div className="results-footer">
            <span>
              Showing {filteredShares.length} of {shares.length} shares
              {selectedShares.size > 0 && ` (${selectedShares.size} selected)`}
            </span>
          </div>
        </div>
      )}

      {/* Loading State */}
      {(loading || scanning) && (
        <div className="loading-overlay">
          <div className="loading-spinner">
            <RefreshCw size={32} className="spin" />
            <p>{scanning ? 'Scanning files for external shares...' : 'Loading...'}</p>
          </div>
        </div>
      )}

      {/* Bulk Revoke Confirmation */}
      <ConfirmDialog
        isOpen={showBulkRevokeConfirm}
        title="Revoke External Access"
        message={`Are you sure you want to revoke access for ${selectedShares.size} share(s)? This action cannot be undone.`}
        variant="danger"
        confirmText="Revoke Access"
        onConfirm={revokeSelected}
        onCancel={() => setShowBulkRevokeConfirm(false)}
      />

      {/* Single Share Revoke Confirmation */}
      <ConfirmDialog
        isOpen={shareToRevoke !== null}
        title="Revoke External Access"
        message={`Revoke external access for "${shareToRevoke?.file_name}"? This action cannot be undone.`}
        variant="danger"
        confirmText="Revoke"
        onConfirm={revokeSingleShare}
        onCancel={() => setShareToRevoke(null)}
      />
    </div>
  );
};

export default ExternalSharingManager;

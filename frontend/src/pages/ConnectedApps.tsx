import { useState, useEffect, useMemo } from 'react';
import { Search, RefreshCw, Loader2, AppWindow, AlertTriangle, Users } from 'lucide-react';
import { api, apiAll, messageOf } from '../config/api';
import { useToast } from '../contexts/ToastContext';
import { DataTable, createColumnHelper } from '../components/ui/DataTable';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { Modal } from '../components/ui/Modal';
import { AppRegisterPanel } from '../components/security/AppRegisterPanel';
import { useFeatureFlags } from '../contexts/FeatureFlagsContext';
import './Pages.css';

interface ConnectedApp {
  client_id: string;
  display_name: string | null;
  scopes: string[];
  risk_level: 'low' | 'medium' | 'high' | 'unknown';
  person_count: number;
  first_seen_at: string;
  last_seen_at: string;
}

interface AppUser {
  email: string;
  scopes: string[];
  synced_at: string;
}

interface ConnectedAppsProps {
  organizationId: string;
}

const columnHelper = createColumnHelper<ConnectedApp>();

const getRiskBadgeStyle = (level: string) => {
  switch (level) {
    case 'high':
      return { backgroundColor: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca' };
    case 'medium':
      return { backgroundColor: '#fffbeb', color: '#d97706', border: '1px solid #fde68a' };
    case 'low':
      return { backgroundColor: '#f0fdf4', color: '#16a34a', border: '1px solid #bbf7d0' };
    default:
      return { backgroundColor: '#f3f4f6', color: '#6b7280', border: '1px solid #e5e7eb' };
  }
};

const APPS = '/api/v1/organization/security/oauth-apps';

/** One page of the connected apps, as many as the server gives at once. */
const PAGE = 'limit=500';

export function ConnectedApps({ organizationId: _organizationId }: ConnectedAppsProps) {
  // Every connected app; the search and the risk filter narrow what the table shows.
  const [apps, setApps] = useState<ConnectedApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [searchTerm, setSearchTerm] = useState('');
  const [riskFilter, setRiskFilter] = useState('all');
  const { showSuccess, showError } = useToast();
  const { isEnabled } = useFeatureFlags();
  const registerOn = isEnabled('security.app_register');

  // Modal states
  const [selectedApp, setSelectedApp] = useState<ConnectedApp | null>(null);
  const [appUsers, setAppUsers] = useState<AppUser[]>([]);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const fetchApps = async () => {
    setLoading(true);
    try {
      // Every app, most-used first, read to the end of the list.
      setApps(await apiAll<ConnectedApp>(`${APPS}?sort_by=person_count&sort_order=desc&${PAGE}`));
      setLoadError(null);
    } catch (error) {
      // No list and no counts: never "no apps" or zeros for a read that failed.
      setApps([]);
      setLoadError(messageOf(error, 'The connected apps could not be loaded.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchApps();
  }, []);

  // What the table shows: the search and the risk filter, applied to every app.
  const shownApps = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    return apps.filter((a) =>
      (riskFilter === 'all' || a.risk_level === riskFilter) &&
      (!term || (a.display_name || '').toLowerCase().includes(term)));
  }, [apps, searchTerm, riskFilter]);

  // The cards count every app the organization has, not only those shown.
  const totalApps = apps.length;
  const totalGrants = apps.reduce((sum, a) => sum + (a.person_count || 0), 0);
  const highRisk = apps.filter((a) => a.risk_level === 'high').length;
  const count = (n: number) => (loadError ? '-' : n);

  const handleSync = async () => {
    setSyncing(true);
    try {
      const result = await api<{ complete: boolean; apps_found: number; processed_person_count: number }>(`${APPS}/sync`, { method: 'POST' });
      if (result.complete === false) {
        showError(`The sync did not finish: ${result.apps_found} apps from ${result.processed_person_count} users were read before it stopped`);
      } else {
        showSuccess(`Synced ${result.apps_found} apps from ${result.processed_person_count} users`);
      }
      fetchApps();
    } catch (error) {
      showError(messageOf(error, 'Failed to sync OAuth tokens'));
    } finally {
      setSyncing(false);
    }
  };

  const handleViewUsers = async (app: ConnectedApp) => {
    setSelectedApp(app);
    setAppUsers([]);
    setUsersError(null);
    setLoadingUsers(true);
    try {
      setAppUsers(await apiAll<AppUser>(`${APPS}/${encodeURIComponent(app.client_id)}/users?${PAGE}`));
    } catch (error) {
      setUsersError(messageOf(error, 'The people who use this app could not be loaded.'));
    } finally {
      setLoadingUsers(false);
    }
  };

  const handleRevokeAll = async () => {
    if (!selectedApp) return;

    setRevoking(true);
    try {
      const { complete, revoked_count: revokedCount = 0, failed_count: failedCount = 0 } = await api<{ complete: boolean; revoked_count: number; failed_count: number }>(
        `${APPS}/${encodeURIComponent(selectedApp.client_id)}`,
        { method: 'DELETE' }
      );
      const name = selectedApp.display_name || 'app';
      if (failedCount > 0) {
        showError(`Revoked ${name} from ${revokedCount} of ${revokedCount + failedCount} users; ${failedCount} could not be revoked`);
      } else if (complete === false) {
        showError(`The revoke did not finish: ${name} was revoked from ${revokedCount} users before it stopped`);
      } else {
        showSuccess(`Revoked ${name} from ${revokedCount} users`);
      }
      setShowRevokeConfirm(false);
      setSelectedApp(null);
      fetchApps();
    } catch (error) {
      showError(messageOf(error, 'Failed to revoke app'));
    } finally {
      setRevoking(false);
    }
  };

  const columns = useMemo(() => [
    columnHelper.accessor('display_name', {
      header: 'App Name',
      cell: (info) => (
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <AppWindow size={16} style={{ color: '#6b7280' }} />
          <span style={{ fontWeight: 500 }}>{info.getValue() || 'Unknown App'}</span>
        </div>
      ),
      size: 250
    }),
    columnHelper.accessor('person_count', {
      header: 'Users',
      cell: (info) => (
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
          <Users size={14} style={{ color: '#6b7280' }} />
          <span>{info.getValue()}</span>
        </div>
      ),
      size: 80
    }),
    columnHelper.accessor('risk_level', {
      header: 'Risk',
      cell: (info) => {
        const level = info.getValue();
        const style = getRiskBadgeStyle(level);
        return (
          <span style={{
            padding: '4px 8px',
            borderRadius: '4px',
            fontSize: '12px',
            fontWeight: 500,
            textTransform: 'capitalize',
            ...style
          }}>
            {level}
          </span>
        );
      },
      size: 100
    }),
    columnHelper.accessor('scopes', {
      header: 'Scopes',
      cell: (info) => {
        const scopes = info.getValue() || [];
        if (scopes.length === 0) return <span style={{ color: '#9ca3af' }}>None</span>;
        return (
          <span title={scopes.join(', ')} style={{ color: '#6b7280', fontSize: '13px' }}>
            {scopes.slice(0, 2).join(', ')}
            {scopes.length > 2 && ` +${scopes.length - 2}`}
          </span>
        );
      },
      size: 200
    }),
    columnHelper.accessor('last_seen_at', {
      header: 'Last Seen',
      cell: (info) => {
        const date = info.getValue();
        return date ? new Date(date).toLocaleDateString() : '-';
      },
      size: 100
    }),
    columnHelper.display({
      id: 'actions',
      header: '',
      cell: ({ row }) => (
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleViewUsers(row.original);
            }}
            style={{
              padding: '4px 8px',
              backgroundColor: 'transparent',
              color: 'var(--theme-primary)',
              border: '1px solid var(--theme-primary)',
              borderRadius: '4px',
              fontSize: '12px',
              cursor: 'pointer'
            }}
          >
            View Users
          </button>
        </div>
      ),
      size: 100
    })
  ], []);

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>Connected apps</h1>
          <p className="page-subtitle">
            Manage third-party applications connected to your organization
          </p>
        </div>
        <button
          className="btn-primary"
          onClick={handleSync}
          disabled={syncing}
        >
          {syncing ? (
            <>
              <Loader2 size={16} className="animate-spin" />
              Syncing...
            </>
          ) : (
            <>
              <RefreshCw size={16} />
              Sync Tokens
            </>
          )}
        </button>
      </div>

      {/* Stats Cards */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
        gap: '16px',
        marginBottom: '24px'
      }}>
        <div style={{
          padding: '16px',
          backgroundColor: 'white',
          borderRadius: '8px',
          border: '1px solid #e5e7eb'
        }}>
          <div style={{ fontSize: '24px', fontWeight: 600 }}>{count(totalApps)}</div>
          <div style={{ color: '#6b7280', fontSize: '14px' }}>Connected Apps</div>
        </div>
        <div style={{
          padding: '16px',
          backgroundColor: 'white',
          borderRadius: '8px',
          border: '1px solid #e5e7eb'
        }}>
          <div style={{ fontSize: '24px', fontWeight: 600 }}>{count(totalGrants)}</div>
          <div style={{ color: '#6b7280', fontSize: '14px' }}>Total Grants</div>
        </div>
        <div style={{
          padding: '16px',
          backgroundColor: 'white',
          borderRadius: '8px',
          border: '1px solid #e5e7eb'
        }}>
          <div style={{ fontSize: '24px', fontWeight: 600, color: '#dc2626' }}>
            {count(highRisk)}
          </div>
          <div style={{ color: '#6b7280', fontSize: '14px' }}>High Risk Apps</div>
        </div>
      </div>

      {registerOn && <AppRegisterPanel />}

      {/* Filters */}
      <div className="filters-bar">
        <div className="search-container">
          <Search size={16} />
          <input
            type="text"
            placeholder="Search apps..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
        </div>
        <select
          value={riskFilter}
          onChange={(e) => setRiskFilter(e.target.value)}
          className="filter-select"
        >
          <option value="all">All Risk Levels</option>
          <option value="high">High Risk</option>
          <option value="medium">Medium Risk</option>
          <option value="low">Low Risk</option>
          <option value="unknown">Unknown</option>
        </select>
      </div>

      {/* Table */}
      {loading ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '48px' }}>
          <Loader2 size={24} className="animate-spin" />
        </div>
      ) : loadError ? (
        <div role="alert" style={{
          padding: '16px',
          backgroundColor: '#fef2f2',
          border: '1px solid #fecaca',
          borderRadius: '8px',
          color: '#991b1b',
          display: 'flex',
          alignItems: 'center',
          gap: '12px'
        }}>
          <AlertTriangle size={16} />
          <span>{loadError}</span>
          <button className="btn-secondary" onClick={fetchApps}>Retry</button>
        </div>
      ) : apps.length === 0 ? (
        <div style={{
          textAlign: 'center',
          padding: '48px',
          backgroundColor: '#f9fafb',
          borderRadius: '8px'
        }}>
          <AppWindow size={48} style={{ color: '#9ca3af', marginBottom: '16px' }} />
          <h3 style={{ marginBottom: '8px' }}>No connected apps found</h3>
          <p style={{ color: '#6b7280' }}>
            Run a sync to discover third-party apps connected to your organization
          </p>
        </div>
      ) : shownApps.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '48px', color: '#6b7280' }}>
          No apps match the search or the risk level.
        </div>
      ) : (
        <DataTable
          columns={columns}
          data={shownApps}
          onRowClick={handleViewUsers}
        />
      )}

      {/* App Users Modal */}
      {selectedApp && (
        <Modal
          isOpen={true}
          onClose={() => {
            setSelectedApp(null);
            setAppUsers([]);
          }}
          title={selectedApp.display_name || 'Unknown App'}
          size="large"
        >
          <div>
            <div style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '16px',
              padding: '12px',
              backgroundColor: '#f9fafb',
              borderRadius: '8px'
            }}>
              <div>
                <div style={{ fontWeight: 500, marginBottom: '4px' }}>
                  {selectedApp.person_count} users have granted access
                </div>
                <div style={{ fontSize: '13px', color: '#6b7280' }}>
                  Scopes: {selectedApp.scopes.join(', ') || 'None'}
                </div>
              </div>
              <span style={{
                padding: '4px 8px',
                borderRadius: '4px',
                fontSize: '12px',
                fontWeight: 500,
                textTransform: 'capitalize',
                ...getRiskBadgeStyle(selectedApp.risk_level)
              }}>
                {selectedApp.risk_level} risk
              </span>
            </div>

            <div style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: '16px'
            }}>
              <h4>Users with Access</h4>
              <button
                onClick={() => setShowRevokeConfirm(true)}
                style={{
                  padding: '8px 16px',
                  backgroundColor: '#ef4444',
                  color: 'white',
                  border: 'none',
                  borderRadius: '4px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px'
                }}
              >
                <AlertTriangle size={14} />
                Revoke from All Users
              </button>
            </div>

            {loadingUsers ? (
              <div style={{ display: 'flex', justifyContent: 'center', padding: '24px' }}>
                <Loader2 size={20} className="animate-spin" />
              </div>
            ) : usersError ? (
              <div role="alert" style={{ padding: '12px', color: '#991b1b', backgroundColor: '#fef2f2', borderRadius: '8px' }}>
                {usersError}
              </div>
            ) : (
              <div className="responsive-table" style={{ maxHeight: '400px', overflow: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ backgroundColor: '#f9fafb' }}>
                      <th style={{ padding: '12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>
                        Email
                      </th>
                      <th style={{ padding: '12px', textAlign: 'left', borderBottom: '1px solid #e5e7eb' }}>
                        Last Synced
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {appUsers.map(user => (
                      <tr key={user.email}>
                        <td data-label="Email" style={{ padding: '12px', borderBottom: '1px solid #e5e7eb' }}>
                          {user.email}
                        </td>
                        <td data-label="Last Synced" style={{ padding: '12px', borderBottom: '1px solid #e5e7eb', color: '#6b7280' }}>
                          {new Date(user.synced_at).toLocaleDateString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </Modal>
      )}

      {/* Revoke Confirmation */}
      <ConfirmDialog
        isOpen={showRevokeConfirm}
        title="Revoke App Access"
        message={`Are you sure you want to revoke "${selectedApp?.display_name || 'this app'}" from all ${selectedApp?.person_count} users? This action cannot be undone.`}
        confirmText={revoking ? 'Revoking...' : 'Revoke All'}
        cancelText="Cancel"
        onConfirm={handleRevokeAll}
        onCancel={() => setShowRevokeConfirm(false)}
        variant="danger"
      />
    </div>
  );
}

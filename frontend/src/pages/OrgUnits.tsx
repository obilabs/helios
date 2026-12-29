import { useState, useEffect } from 'react';
import { Building2, MapPin, User, FolderTree, Pencil, Check, AlertTriangle, FileEdit, Loader, RefreshCw, ChevronRight, ChevronDown } from 'lucide-react';
import { useEntityLabels } from '../contexts/LabelsContext';
import { ENTITIES } from '../config/entities';
import './Pages.css';
import { messageOf } from '../config/api';
import { loadOrgUnitRows, syncOrgUnits as syncOrgUnitsFromGoogle, type OrgUnitRow } from '../lib/orgUnitList';

type OrgUnit = OrgUnitRow;

interface OrgUnitsProps {
  organizationId: string;
  customLabel?: string; // Allow custom label like "Departments"
}

export function OrgUnits({ organizationId, customLabel }: OrgUnitsProps) {
  // Get dynamic labels from context (allows customization like "Departments" instead of "Org Units")
  const policyContainerLabels = useEntityLabels(ENTITIES.POLICY_CONTAINER);
  const [orgUnits, setOrgUnits] = useState<OrgUnit[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastSyncTime, setLastSyncTime] = useState<string | null>(null);

  const [expandedUnits, setExpandedUnits] = useState<Set<string>>(new Set());
  // Use custom label prop, or labels from context, or fallback
  const label = customLabel || policyContainerLabels.plural;

  useEffect(() => {
    fetchOrgUnits();
  }, [organizationId]);

  const fetchOrgUnits = async () => {
    try {
      setIsLoading(true);
      setSyncError(null);

      const formattedOrgUnits = await loadOrgUnitRows(organizationId);
      setOrgUnits(formattedOrgUnits);
      setLastSyncTime(new Date().toISOString());

      // Expand root units by default
      const rootUnits = formattedOrgUnits.filter((u: OrgUnit) => !u.parentPath || u.parentPath === '/');
      if (rootUnits.length > 0) {
        setExpandedUnits(new Set(rootUnits.map((u: OrgUnit) => u.id)));
      }
    } catch (error) {
      console.error('Failed to fetch org units:', error);
      setSyncError(messageOf(error, 'Failed to load organizational units'));
      setOrgUnits([]);
    } finally {
      setIsLoading(false);
    }
  };

  const syncOrgUnits = async () => {
    try {
      setIsSyncing(true);
      setSyncError(null);

      await syncOrgUnitsFromGoogle(organizationId);
      await fetchOrgUnits();
    } catch (error) {
      console.error('Sync failed:', error);
      setSyncError(messageOf(error, 'Failed to sync with Google Workspace'));
    } finally {
      setIsSyncing(false);
    }
  };

  const toggleExpand = (unitId: string) => {
    const newExpanded = new Set(expandedUnits);
    if (newExpanded.has(unitId)) {
      newExpanded.delete(unitId);
    } else {
      newExpanded.add(unitId);
    }
    setExpandedUnits(newExpanded);
  };

  const renderOrgUnit = (unit: OrgUnit, level: number = 0) => {
    const hasChildren = orgUnits.some(u => u.parentPath === unit.path);
    const isExpanded = expandedUnits.has(unit.id);
    const children = orgUnits.filter(u => u.parentPath === unit.path);

    const getSyncStatusBadge = () => {
      switch (unit.syncStatus) {
        case 'synced':
          return <span className="sync-badge synced" title="Synced with Google Workspace"><Check size={12} /> Synced</span>;
        case 'modified':
          return <span className="sync-badge modified" title="Modified locally"><Pencil size={12} /> Modified</span>;
        case 'conflict':
          return <span className="sync-badge conflict" title="Sync conflict - needs resolution"><AlertTriangle size={12} /> Conflict</span>;
        case 'manual':
        default:
          return <span className="sync-badge manual" title="Created manually"><FileEdit size={12} /> Manual</span>;
      }
    };

    return (
      <div key={unit.id} className="org-unit-item">
        <div className="org-unit-row" style={{ paddingLeft: `${level * 32 + 16}px` }}>
          <div className="org-unit-info">
            {hasChildren && (
              <button
                className="expand-button"
                onClick={() => toggleExpand(unit.id)}
              >
                {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </button>
            )}
            {!hasChildren && <span className="no-expand"></span>}
            <div className="unit-icon"><Building2 size={20} /></div>
            <div>
              <div className="unit-name">{unit.name}</div>
              <div className="unit-path">{unit.path}</div>
              {unit.location?.name && (
                <div className="unit-location"><MapPin size={12} /> {unit.location.name}</div>
              )}
            </div>
          </div>
          <div className="org-unit-stats">
            {getSyncStatusBadge()}
            <span className="stat-item">
              <span className="stat-icon"><User size={14} /></span>
              {unit.platformAccountCount || 0} users
            </span>
            {hasChildren && (
              <span className="stat-item">
                <span className="stat-icon"><FolderTree size={14} /></span>
                {children.length} sub-units
              </span>
            )}
          </div>
        </div>
        {isExpanded && children.map(child => renderOrgUnit(child, level + 1))}
      </div>
    );
  };

  const rootUnits = orgUnits.filter(u => !u.parentPath || u.parentPath === '/' || u.path === '/');

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>{label}</h1>
          <p>Organizational structure and hierarchy, synced from Google Workspace. Create, rename and delete units in the Google Admin console, then sync.</p>
        </div>
      </div>

      <div className="org-units-tree">
        <div className="tree-header">
          <div className="sync-info">
            {lastSyncTime && (
              <span className="last-sync">
                Last synced: {new Date(lastSyncTime).toLocaleString()}
              </span>
            )}
            {syncError && (
              <span className="sync-error"><AlertTriangle size={14} /> {syncError}</span>
            )}
          </div>
          <div className="tree-controls">
            <button className="btn-secondary" onClick={() => setExpandedUnits(new Set(orgUnits.map(u => u.id)))}>
              Expand All
            </button>
            <button className="btn-secondary" onClick={() => setExpandedUnits(new Set())}>
              Collapse All
            </button>
            <button
              className="btn-secondary"
              onClick={syncOrgUnits}
              disabled={isSyncing}
            >
              {isSyncing ? <><Loader size={14} className="spin" /> Syncing...</> : <><RefreshCw size={14} /> Sync from Google</>}
            </button>
          </div>
        </div>

        <div className="tree-content">
          {isLoading ? (
            <div className="empty-state">
              <span className="empty-icon"><Loader size={32} className="spin" /></span>
              <h3>Loading {label.toLowerCase()}...</h3>
            </div>
          ) : rootUnits.length === 0 ? (
            <div className="empty-state">
              <span className="empty-icon"><Building2 size={32} /></span>
              <h3>No {label.toLowerCase()} found</h3>
              <p>Click "Sync from Google" to import your organizational structure</p>
              <button className="btn-primary" onClick={syncOrgUnits} disabled={isSyncing}>
                {isSyncing ? <><Loader size={14} className="spin" /> Syncing...</> : <><RefreshCw size={14} /> Sync from Google</>}
              </button>
            </div>
          ) : (
            rootUnits.map(unit => renderOrgUnit(unit))
          )}
        </div>
      </div>
    </div>
  );
}
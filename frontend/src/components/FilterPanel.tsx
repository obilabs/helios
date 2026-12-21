import { useState, useEffect, useRef } from 'react';
import { X, Calendar, Building2, Shield, Cloud, Check } from 'lucide-react';
import './FilterPanel.css';
import { useMicrosoftConnected } from '../hooks/useMicrosoftConnected';

interface FilterPanelProps {
  isOpen: boolean;
  onClose: () => void;
  onFiltersChange: (filters: FilterOptions) => void;
  currentFilters: FilterOptions;
  departments: string[];
  roles: string[];
}

export interface FilterOptions {
  dateCreated?: 'recently' | 'today' | 'week' | 'month' | 'custom';
  dateCreatedStart?: string;
  dateCreatedEnd?: string;
  last_sign_in_at?: 'never' | 'today' | 'week' | 'month' | 'inactive';
  department?: string;
  role?: string;
  integrationStatus?: 'synced' | 'local' | 'all';
}

export function FilterPanel({
  isOpen,
  onClose,
  onFiltersChange,
  currentFilters,
  departments,
  roles: _roles  // Available for future custom role support
}: FilterPanelProps) {
  const microsoftConnected = useMicrosoftConnected();
  const panelRef = useRef<HTMLDivElement>(null);
  const [localFilters, setLocalFilters] = useState<FilterOptions>(currentFilters);

  useEffect(() => {
    setLocalFilters(currentFilters);
  }, [currentFilters]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        onClose();
      }
    }

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen, onClose]);

  const handleFilterChange = (key: keyof FilterOptions, value: string | undefined) => {
    const newFilters = { ...localFilters, [key]: value };
    setLocalFilters(newFilters);
    onFiltersChange(newFilters);
  };

  const clearFilters = () => {
    const emptyFilters: FilterOptions = {};
    setLocalFilters(emptyFilters);
    onFiltersChange(emptyFilters);
  };

  const activeFilterCount = Object.values(localFilters).filter(v => v !== undefined && v !== '').length;

  if (!isOpen) return null;

  return (
    <div className="filter-panel" ref={panelRef}>
      <div className="filter-panel-header">
        <h3>Filters</h3>
        <div className="filter-panel-actions">
          {activeFilterCount > 0 && (
            <button className="btn-clear-filters" onClick={clearFilters}>
              Clear all
            </button>
          )}
          <button className="btn-close-panel" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="filter-panel-content">
        {/* Date Created Filters */}
        <div className="filter-section">
          <h4>
            <Calendar size={14} />
            Date Created
          </h4>
          <div className="filter-options">
            <label className={`filter-option ${localFilters.dateCreated === 'recently' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="dateCreated"
                checked={localFilters.dateCreated === 'recently'}
                onChange={() => handleFilterChange('dateCreated', 'recently')}
              />
              <span>Recently Created (7 days)</span>
              {localFilters.dateCreated === 'recently' && <Check size={14} className="check-icon" />}
            </label>
            <label className={`filter-option ${localFilters.dateCreated === 'today' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="dateCreated"
                checked={localFilters.dateCreated === 'today'}
                onChange={() => handleFilterChange('dateCreated', 'today')}
              />
              <span>Today</span>
              {localFilters.dateCreated === 'today' && <Check size={14} className="check-icon" />}
            </label>
            <label className={`filter-option ${localFilters.dateCreated === 'week' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="dateCreated"
                checked={localFilters.dateCreated === 'week'}
                onChange={() => handleFilterChange('dateCreated', 'week')}
              />
              <span>This Week</span>
              {localFilters.dateCreated === 'week' && <Check size={14} className="check-icon" />}
            </label>
            <label className={`filter-option ${localFilters.dateCreated === 'month' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="dateCreated"
                checked={localFilters.dateCreated === 'month'}
                onChange={() => handleFilterChange('dateCreated', 'month')}
              />
              <span>This Month</span>
              {localFilters.dateCreated === 'month' && <Check size={14} className="check-icon" />}
            </label>
            {localFilters.dateCreated && (
              <button
                className="btn-clear-section"
                onClick={() => handleFilterChange('dateCreated', undefined)}
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {/* Last Login Filters */}
        <div className="filter-section">
          <h4>
            <Calendar size={14} />
            Last Login
          </h4>
          <div className="filter-options">
            <label className={`filter-option ${localFilters.last_sign_in_at === 'never' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="last_sign_in_at"
                checked={localFilters.last_sign_in_at === 'never'}
                onChange={() => handleFilterChange('last_sign_in_at', 'never')}
              />
              <span>Never Logged In</span>
              {localFilters.last_sign_in_at === 'never' && <Check size={14} className="check-icon" />}
            </label>
            <label className={`filter-option ${localFilters.last_sign_in_at === 'today' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="last_sign_in_at"
                checked={localFilters.last_sign_in_at === 'today'}
                onChange={() => handleFilterChange('last_sign_in_at', 'today')}
              />
              <span>Today</span>
              {localFilters.last_sign_in_at === 'today' && <Check size={14} className="check-icon" />}
            </label>
            <label className={`filter-option ${localFilters.last_sign_in_at === 'week' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="last_sign_in_at"
                checked={localFilters.last_sign_in_at === 'week'}
                onChange={() => handleFilterChange('last_sign_in_at', 'week')}
              />
              <span>This Week</span>
              {localFilters.last_sign_in_at === 'week' && <Check size={14} className="check-icon" />}
            </label>
            <label className={`filter-option ${localFilters.last_sign_in_at === 'inactive' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="last_sign_in_at"
                checked={localFilters.last_sign_in_at === 'inactive'}
                onChange={() => handleFilterChange('last_sign_in_at', 'inactive')}
              />
              <span>Inactive (30+ days)</span>
              {localFilters.last_sign_in_at === 'inactive' && <Check size={14} className="check-icon" />}
            </label>
            {localFilters.last_sign_in_at && (
              <button
                className="btn-clear-section"
                onClick={() => handleFilterChange('last_sign_in_at', undefined)}
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {/* Department Filter */}
        {departments.length > 0 && (
          <div className="filter-section">
            <h4>
              <Building2 size={14} />
              Department
            </h4>
            <div className="filter-options">
              <select
                value={localFilters.department || ''}
                onChange={(e) => handleFilterChange('department', e.target.value || undefined)}
                className="filter-select"
              >
                <option value="">All Departments</option>
                {departments.map(dept => (
                  <option key={dept} value={dept}>{dept}</option>
                ))}
              </select>
            </div>
          </div>
        )}

        {/* Role Filter */}
        <div className="filter-section">
          <h4>
            <Shield size={14} />
            Role
          </h4>
          <div className="filter-options">
            <select
              value={localFilters.role || ''}
              onChange={(e) => handleFilterChange('role', e.target.value || undefined)}
              className="filter-select"
            >
              <option value="">All Roles</option>
              <option value="admin">Admin</option>
              <option value="manager">Manager</option>
              <option value="user">User</option>
            </select>
          </div>
        </div>

        {/* Integration Status Filter */}
        <div className="filter-section">
          <h4>
            <Cloud size={14} />
            Integration Status
          </h4>
          <div className="filter-options">
            <label className={`filter-option ${localFilters.integrationStatus === 'synced' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="integrationStatus"
                checked={localFilters.integrationStatus === 'synced'}
                onChange={() => handleFilterChange('integrationStatus', 'synced')}
              />
              <span>{microsoftConnected ? 'Synced (Google/Microsoft)' : 'Synced with Google'}</span>
              {localFilters.integrationStatus === 'synced' && <Check size={14} className="check-icon" />}
            </label>
            <label className={`filter-option ${localFilters.integrationStatus === 'local' ? 'selected' : ''}`}>
              <input
                type="radio"
                name="integrationStatus"
                checked={localFilters.integrationStatus === 'local'}
                onChange={() => handleFilterChange('integrationStatus', 'local')}
              />
              <span>Local Only</span>
              {localFilters.integrationStatus === 'local' && <Check size={14} className="check-icon" />}
            </label>
            {localFilters.integrationStatus && (
              <button
                className="btn-clear-section"
                onClick={() => handleFilterChange('integrationStatus', undefined)}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

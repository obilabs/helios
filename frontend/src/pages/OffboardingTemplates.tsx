/**
 * Offboarding Templates Page
 *
 * List view for managing user offboarding templates.
 * Templates define actions for user departure workflows.
 */

import React, { useState, useEffect } from 'react';
import {
  Plus,
  Edit,
  Trash2,
  Copy,
  Star,
  HardDrive,
  Mail,
  Calendar,
  Shield,
  Search,
  Filter,
  RefreshCw,
  AlertCircle,
  ChevronRight,
  CheckCircle,
  XCircle,
  UserMinus,
} from 'lucide-react';
import './OffboardingTemplates.css';
import { messageOf } from '../config/api';
import { deleteTemplate, listTemplates, saveTemplate } from '../lib/lifecycleApi';
import { SETTINGS_OFF } from '../lib/offboardingNotCarriedOut';
import { securityActionsLabel } from '../lib/offboardingSecurity';

type DriveAction = 'transfer_manager' | 'transfer_user' | 'archive' | 'keep' | 'delete';
type EmailAction = 'forward_manager' | 'forward_user' | 'auto_reply' | 'archive' | 'keep';
type AccountAction = 'suspend_immediately' | 'suspend_on_last_day' | 'keep_active';

interface OffboardingTemplate {
  id: string;
  name: string;
  description?: string;
  drive_action: DriveAction;
  email_action: EmailAction;
  account_action: AccountAction;
  remove_from_all_groups: boolean;
  revoke_oauth_tokens: boolean;
  sign_out_all_devices: boolean;
  is_active: boolean;
  is_default: boolean;
  updated_at: string;
}

interface OffboardingTemplatesProps {
  organizationId: string;
  onNavigateToEditor?: (templateId?: string) => void;
}

const driveActionLabels: Record<DriveAction, string> = {
  transfer_manager: 'Transfer to manager',
  transfer_user: 'Transfer to specific user',
  archive: 'Archive to Shared Drive (not available yet)',
  keep: 'Keep files',
  delete: 'Delete files (not available yet)',
};

const emailActionLabels: Record<EmailAction, string> = {
  forward_manager: 'Forward to manager',
  forward_user: 'Forward to specific user',
  auto_reply: 'Set auto-reply',
  archive: 'Archive emails (not available yet)',
  keep: 'Keep mailbox',
};

const accountActionLabels: Record<AccountAction, string> = {
  suspend_immediately: 'Suspend immediately',
  suspend_on_last_day: 'Suspend on last day (not available yet)',
  keep_active: 'Keep active',
};

const OffboardingTemplates: React.FC<OffboardingTemplatesProps> = ({
  organizationId,
  onNavigateToEditor,
}) => {
  const [templates, setTemplates] = useState<OffboardingTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterActive, setFilterActive] = useState<string>('all');
  const [showDeleteModal, setShowDeleteModal] = useState<string | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);

  // Fetch templates
  const fetchTemplates = async () => {
    setLoading(true);
    setError(null);
    try {
      setTemplates(await listTemplates<OffboardingTemplate>('offboarding'));
    } catch (err: any) {
      console.error('Error fetching templates:', err);
      setError(messageOf(err, 'Failed to fetch templates'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchTemplates();
  }, [organizationId]);

  // Delete template
  const handleDelete = async (templateId: string) => {
    setDeleteLoading(true);
    try {
      await deleteTemplate('offboarding', templateId);

      setTemplates((prev) => prev.filter((t) => t.id !== templateId));
    } catch (err: any) {
      console.error('Error deleting template:', err);
      setError(err.message);
    } finally {
      // The reason of a refusal is on the page, behind the dialog.
      setShowDeleteModal(null);
      setDeleteLoading(false);
    }
  };

  // Duplicate template
  const handleDuplicate = async (template: OffboardingTemplate) => {
    try {
      // Every setting, except what identifies the original and the boxes Helios does not carry out.
      // A choice it does not carry out is refused by the server, which says which one to change first.
      const { id: _id, organization_id: _org, created_by: _by, created_at: _at, updated_at: _changed, is_default: _default, ...settings } =
        template as OffboardingTemplate & Record<string, unknown>;
      const copy = await saveTemplate<OffboardingTemplate>('offboarding', {
          ...settings,
          ...SETTINGS_OFF,
          name: `${template.name} (Copy)`,
          is_active: false, // Start as inactive
      });
      setTemplates((prev) => [...prev, copy]);
    } catch (err: any) {
      console.error('Error duplicating template:', err);
      setError(err.message);
    }
  };

  // Set default template
  const handleSetDefault = async (templateId: string) => {
    try {
      await saveTemplate('offboarding', { is_default: true }, templateId);

      fetchTemplates();
    } catch (err: any) {
      console.error('Error setting default template:', err);
      setError(err.message);
    }
  };

  // Toggle active status
  const handleToggleActive = async (templateId: string, isActive: boolean) => {
    try {
      await saveTemplate('offboarding', { is_active: !isActive }, templateId);

      setTemplates((prev) =>
        prev.map((t): OffboardingTemplate => (t.id === templateId ? { ...t, is_active: !isActive } : t))
      );
    } catch (err: any) {
      console.error('Error updating template:', err);
      setError(err.message);
    }
  };

  // Filter templates
  const filteredTemplates = templates.filter((template) => {
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      if (
        !template.name.toLowerCase().includes(query) &&
        !template.description?.toLowerCase().includes(query)
      ) {
        return false;
      }
    }

    if (filterActive === 'active' && !template.is_active) {
      return false;
    }
    if (filterActive === 'inactive' && template.is_active) {
      return false;
    }

    return true;
  });

  // Count security features
  if (loading) {
    return (
      <div className="offboarding-templates-page">
        <div className="loading-state">
          <RefreshCw className="animate-spin" size={24} />
          <span>Loading templates...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="offboarding-templates-page">
      <div className="page-header">
        <div className="header-content">
          <h1>Offboarding Templates</h1>
          <p className="header-subtitle">
            Define departure workflows for secure user deprovisioning
          </p>
        </div>
        <button
          className="btn-primary"
          onClick={() => onNavigateToEditor?.()}
        >
          <Plus size={16} />
          New Template
        </button>
      </div>

      {error && (
        <div className="error-banner">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      <div className="toolbar">
        <div className="search-box">
          <Search size={16} />
          <input
            type="text"
            placeholder="Search templates..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <div className="filters">
          <div className="filter-group">
            <Filter size={14} />
            <select
              value={filterActive}
              onChange={(e) => setFilterActive(e.target.value)}
            >
              <option value="all">All Status</option>
              <option value="active">Active</option>
              <option value="inactive">Inactive</option>
            </select>
          </div>
        </div>

        <button className="btn-secondary" onClick={fetchTemplates}>
          <RefreshCw size={14} />
          Refresh
        </button>
      </div>

      {filteredTemplates.length === 0 ? (
        <div className="empty-state">
          <div className="empty-icon">
            <UserMinus size={48} />
          </div>
          <h2>No templates found</h2>
          {templates.length === 0 ? (
            <>
              <p>Create your first offboarding template to automate user departures.</p>
              <button
                className="btn-primary"
                onClick={() => onNavigateToEditor?.()}
              >
                <Plus size={16} />
                Create Template
              </button>
            </>
          ) : (
            <p>Try adjusting your search or filters.</p>
          )}
        </div>
      ) : (
        <div className="templates-grid">
          {filteredTemplates.map((template) => (
            <div
              key={template.id}
              className={`template-card ${template.is_default ? 'is-default' : ''} ${!template.is_active ? 'is-inactive' : ''}`}
            >
              <div className="card-header">
                <div className="card-title-row">
                  <h3>{template.name}</h3>
                  {template.is_default && (
                    <span className="default-badge">
                      <Star size={12} />
                      Default
                    </span>
                  )}
                </div>
                <div className="card-status">
                  {template.is_active ? (
                    <span className="status-badge active">
                      <CheckCircle size={12} />
                      Active
                    </span>
                  ) : (
                    <span className="status-badge inactive">
                      <XCircle size={12} />
                      Inactive
                    </span>
                  )}
                </div>
              </div>

              {template.description && (
                <p className="card-description">{template.description}</p>
              )}

              <div className="card-details">
                <div className="detail-item">
                  <HardDrive size={14} />
                  <span>{driveActionLabels[template.drive_action]}</span>
                </div>
                <div className="detail-item">
                  <Mail size={14} />
                  <span>{emailActionLabels[template.email_action]}</span>
                </div>
                <div className="detail-item">
                  <Calendar size={14} />
                  <span>{accountActionLabels[template.account_action]}</span>
                </div>
                <div className="detail-item">
                  <Shield size={14} />
                  <span>{securityActionsLabel(template)}</span>
                </div>
              </div>

              <div className="card-actions">
                <button
                  className="action-btn"
                  onClick={() => onNavigateToEditor?.(template.id)}
                  title="Edit template"
                >
                  <Edit size={14} />
                  Edit
                </button>
                <button
                  className="action-btn"
                  onClick={() => handleDuplicate(template)}
                  title="Duplicate template"
                >
                  <Copy size={14} />
                  Copy
                </button>
                {!template.is_default && (
                  <button
                    className="action-btn"
                    onClick={() => handleSetDefault(template.id)}
                    title="Set as default"
                  >
                    <Star size={14} />
                    Set Default
                  </button>
                )}
                <button
                  className="action-btn toggle"
                  onClick={() => handleToggleActive(template.id, template.is_active)}
                  title={template.is_active ? 'Deactivate' : 'Activate'}
                >
                  {template.is_active ? <XCircle size={14} /> : <CheckCircle size={14} />}
                  {template.is_active ? 'Deactivate' : 'Activate'}
                </button>
                <button
                  className="action-btn danger"
                  onClick={() => setShowDeleteModal(template.id)}
                  title="Delete template"
                >
                  <Trash2 size={14} />
                </button>
              </div>

              <div className="card-footer">
                <span className="timestamp">
                  Updated {new Date(template.updated_at).toLocaleDateString()}
                </span>
                <ChevronRight size={14} className="chevron" />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteModal && (
        <div className="modal-overlay">
          <div className="modal-content">
            <h3>Delete Template</h3>
            <p>Are you sure you want to delete this template? This action cannot be undone.</p>
            <div className="modal-actions">
              <button
                className="btn-secondary"
                onClick={() => setShowDeleteModal(null)}
                disabled={deleteLoading}
              >
                Cancel
              </button>
              <button
                className="btn-danger"
                onClick={() => handleDelete(showDeleteModal)}
                disabled={deleteLoading}
              >
                {deleteLoading ? (
                  <>
                    <RefreshCw className="animate-spin" size={14} />
                    Deleting...
                  </>
                ) : (
                  'Delete'
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default OffboardingTemplates;

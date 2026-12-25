/**
 * AssignmentManager Component
 *
 * Manages signature template assignments to users, groups, departments, etc.
 * Allows creating, editing, and deleting assignments with priority-based resolution.
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  Users,
  Building2,
  UserCircle,
  Globe,
  FolderTree,
  Sparkles,
  Plus,
  Trash2,
  AlertCircle,
  Search,
  Loader2,
  Check,
  X
} from 'lucide-react';
import { messageOf } from '../../config/api';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import './AssignmentManager.css';
import {
  createAssignment,
  deleteAssignment,
  listAssignmentTargets,
  listTemplateAssignments,
  previewAssignment,
  updateAssignment,
} from '../../lib/signaturesApi';

type AssignmentType = 'user' | 'group' | 'dynamic_group' | 'department' | 'ou' | 'organization';

interface AssignmentTarget {
  id: string;
  name: string;
  count?: number;
}

interface Assignment {
  id: string;
  template_id: string;
  assignment_type: AssignmentType;
  target_id: string | null;
  target_value: string | null;
  priority: number;
  is_active: boolean;
  template_name?: string;
  target_name?: string;
  affected_person_count?: number;
}

interface CreateAssignmentData {
  template_id: string;
  assignment_type: AssignmentType;
  target_id?: string;
  target_value?: string;
  priority?: number;
  is_active?: boolean;
}

interface AssignmentManagerProps {
  templateId: string;
  templateName?: string;
  onClose?: () => void;
  onAssignmentChange?: () => void;
}

const ASSIGNMENT_TYPE_CONFIG: {
  type: AssignmentType;
  label: string;
  description: string;
  icon: React.ReactNode;
  priority: number;
}[] = [
  {
    type: 'user',
    label: 'Individual Users',
    description: 'Assign to specific users (highest priority)',
    icon: <UserCircle size={16} />,
    priority: 10,
  },
  {
    type: 'dynamic_group',
    label: 'Dynamic Groups',
    description: 'Assign based on rule-based group membership',
    icon: <Sparkles size={16} />,
    priority: 20,
  },
  {
    type: 'group',
    label: 'Static Groups',
    description: 'Assign to static access groups',
    icon: <Users size={16} />,
    priority: 30,
  },
  {
    type: 'department',
    label: 'Departments',
    description: 'Assign to all users in a department',
    icon: <Building2 size={16} />,
    priority: 40,
  },
  {
    type: 'ou',
    label: 'Organizational Units',
    description: 'Assign based on Google Workspace OU',
    icon: <FolderTree size={16} />,
    priority: 50,
  },
  {
    type: 'organization',
    label: 'Organization Default',
    description: 'Apply to all users (lowest priority)',
    icon: <Globe size={16} />,
    priority: 100,
  },
];

const AssignmentManager: React.FC<AssignmentManagerProps> = ({
  templateId,
  templateName,
  onClose,
  onAssignmentChange,
}) => {
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // New assignment form state
  const [showNewForm, setShowNewForm] = useState(false);
  const [selectedType, setSelectedType] = useState<AssignmentType | null>(null);
  const [availableTargets, setAvailableTargets] = useState<AssignmentTarget[]>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  const [selectedTarget, setSelectedTarget] = useState<AssignmentTarget | null>(null);
  const [targetSearch, setTargetSearch] = useState('');

  // Preview state
  const [previewUsers, setPreviewUsers] = useState<{person_id: string; email: string; first_name: string; last_name: string; department?: string}[]>([]);
  const [showPreview, setShowPreview] = useState(false);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [assignmentToDelete, setAssignmentToDelete] = useState<string | null>(null);

  const fetchAssignments = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setAssignments(await listTemplateAssignments<Assignment>(templateId));
    } catch (err) {
      setError(messageOf(err, 'Failed to fetch assignments'));
    } finally {
      setLoading(false);
    }
  }, [templateId]);

  useEffect(() => {
    fetchAssignments();
  }, [fetchAssignments]);

  const fetchTargets = async (type: AssignmentType) => {
    setLoadingTargets(true);
    setAvailableTargets([]);
    try {
      setAvailableTargets(await listAssignmentTargets<AssignmentTarget>(type));
    } catch (err) {
      setError(messageOf(err, 'Failed to load the targets'));
    } finally {
      setLoadingTargets(false);
    }
  };

  const handleTypeSelect = (type: AssignmentType) => {
    setSelectedType(type);
    setSelectedTarget(null);
    setTargetSearch('');

    if (type !== 'organization') {
      fetchTargets(type);
    } else {
      // Organization type doesn't need target selection
      setAvailableTargets([]);
    }
  };

  const handlePreview = async () => {
    if (!selectedType) return;

    setLoadingPreview(true);
    setShowPreview(true);
    try {
      const preview = await previewAssignment<{person_id: string; email: string; first_name: string; last_name: string; department?: string}>({
        assignment_type: selectedType,
        target_id: selectedTarget?.id,
        target_value: selectedType === 'ou' ? selectedTarget?.id : undefined,
      });
      setPreviewUsers(preview.people || []);
    } catch (err) {
      setError(messageOf(err, 'Failed to preview the assignment'));
    } finally {
      setLoadingPreview(false);
    }
  };

  const handleCreateAssignment = async () => {
    if (!selectedType) return;
    if (selectedType !== 'organization' && !selectedTarget) {
      setError('Please select a target');
      return;
    }

    setSaving(true);
    setError(null);

    const typeConfig = ASSIGNMENT_TYPE_CONFIG.find(t => t.type === selectedType);
    const assignmentData: CreateAssignmentData = {
      template_id: templateId,
      assignment_type: selectedType,
      priority: typeConfig?.priority || 100,
      is_active: true,
    };

    if (selectedTarget) {
      if (selectedType === 'ou') {
        assignmentData.target_value = selectedTarget.id;
      } else {
        assignmentData.target_id = selectedTarget.id;
      }
    }

    try {
      await createAssignment({ ...assignmentData });
      setShowNewForm(false);
      setSelectedType(null);
      setSelectedTarget(null);
      setShowPreview(false);
      fetchAssignments();
      onAssignmentChange?.();
    } catch (err) {
      setError(messageOf(err, 'Failed to create assignment'));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAssignment = (assignmentId: string) => {
    setAssignmentToDelete(assignmentId);
  };

  const confirmDeleteAssignment = async () => {
    if (!assignmentToDelete) return;

    try {
      await deleteAssignment(assignmentToDelete);
      fetchAssignments();
      onAssignmentChange?.();
    } catch (err) {
      setError(messageOf(err, 'Failed to delete assignment'));
    }
    setAssignmentToDelete(null);
  };

  const handleToggleActive = async (assignment: Assignment) => {
    try {
      await updateAssignment(assignment.id, { is_active: !assignment.is_active });
      fetchAssignments();
      onAssignmentChange?.();
    } catch (err) {
      setError(messageOf(err, 'Failed to change the assignment'));
    }
  };

  const getTypeIcon = (type: AssignmentType) => {
    const config = ASSIGNMENT_TYPE_CONFIG.find(t => t.type === type);
    return config?.icon || <Users size={16} />;
  };

  const getTypeLabel = (type: AssignmentType) => {
    const config = ASSIGNMENT_TYPE_CONFIG.find(t => t.type === type);
    return config?.label || type;
  };

  const filteredTargets = availableTargets.filter(target =>
    target.name.toLowerCase().includes(targetSearch.toLowerCase())
  );

  return (
    <div className="assignment-manager">
      <div className="assignment-manager-header">
        <div>
          <h3>Template Assignments</h3>
          {templateName && <p className="template-name">Template: {templateName}</p>}
        </div>
        <div className="header-actions">
          {!showNewForm && (
            <button className="btn-primary" onClick={() => setShowNewForm(true)}>
              <Plus size={16} />
              Add Assignment
            </button>
          )}
          {onClose && (
            <button className="btn-icon" onClick={onClose}>
              <X size={16} />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="error-message">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button onClick={() => setError(null)}><X size={14} /></button>
        </div>
      )}

      {/* New Assignment Form */}
      {showNewForm && (
        <div className="new-assignment-form">
          <h4>Create New Assignment</h4>

          {/* Step 1: Select Type */}
          <div className="form-section">
            <label>1. Select assignment type</label>
            <div className="type-selector">
              {/* Dynamic groups do not work yet (no schema, nothing pushes to Google), so they
                    are not offered; existing assignments of that type still show their label. */}
                    {ASSIGNMENT_TYPE_CONFIG.filter(t => t.type !== 'dynamic_group').map(config => (
                <button
                  key={config.type}
                  className={`type-option ${selectedType === config.type ? 'selected' : ''}`}
                  onClick={() => handleTypeSelect(config.type)}
                >
                  {config.icon}
                  <div className="type-info">
                    <span className="type-label">{config.label}</span>
                    <span className="type-desc">{config.description}</span>
                  </div>
                  {selectedType === config.type && <Check size={16} className="check-icon" />}
                </button>
              ))}
            </div>
          </div>

          {/* Step 2: Select Target */}
          {selectedType && selectedType !== 'organization' && (
            <div className="form-section">
              <label>2. Select target {getTypeLabel(selectedType).toLowerCase()}</label>
              <div className="target-selector">
                <div className="search-box">
                  <Search size={16} />
                  <input
                    type="text"
                    placeholder={`Search ${getTypeLabel(selectedType).toLowerCase()}...`}
                    value={targetSearch}
                    onChange={(e) => setTargetSearch(e.target.value)}
                  />
                </div>
                {loadingTargets ? (
                  <div className="loading-state">
                    <Loader2 size={20} className="spinner" />
                    <span>Loading options...</span>
                  </div>
                ) : filteredTargets.length === 0 ? (
                  <div className="empty-state">
                    No {getTypeLabel(selectedType).toLowerCase()} found
                  </div>
                ) : (
                  <div className="target-list">
                    {filteredTargets.map(target => (
                      <button
                        key={target.id}
                        className={`target-option ${selectedTarget?.id === target.id ? 'selected' : ''}`}
                        onClick={() => setSelectedTarget(target)}
                      >
                        {getTypeIcon(selectedType)}
                        <span className="target-name">{target.name}</span>
                        {target.count !== undefined && (
                          <span className="target-count">{target.count} users</span>
                        )}
                        {selectedTarget?.id === target.id && <Check size={16} className="check-icon" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Organization type message */}
          {selectedType === 'organization' && (
            <div className="form-section">
              <div className="org-default-note">
                <Globe size={24} />
                <p>
                  This will apply the template to <strong>all users</strong> in your organization
                  as a fallback when no higher-priority assignment matches.
                </p>
              </div>
            </div>
          )}

          {/* Preview and Actions */}
          {(selectedType === 'organization' || selectedTarget) && (
            <div className="form-section">
              <div className="preview-toggle">
                <button
                  className="btn-secondary"
                  onClick={handlePreview}
                  disabled={loadingPreview}
                >
                  {loadingPreview ? (
                    <>
                      <Loader2 size={16} className="spinner" />
                      Loading preview...
                    </>
                  ) : showPreview ? (
                    'Refresh Preview'
                  ) : (
                    'Preview Affected Users'
                  )}
                </button>
              </div>

              {showPreview && (
                <div className="preview-panel">
                  <div className="preview-header">
                    <h5>Affected Users ({previewUsers.length})</h5>
                  </div>
                  {previewUsers.length === 0 ? (
                    <div className="empty-state">No users will be affected by this assignment</div>
                  ) : (
                    <div className="preview-list">
                      {previewUsers.slice(0, 10).map(user => (
                        <div key={user.person_id} className="preview-user">
                          <span className="user-name">{user.first_name} {user.last_name}</span>
                          <span className="user-email">{user.email}</span>
                          {user.department && <span className="user-dept">{user.department}</span>}
                        </div>
                      ))}
                      {previewUsers.length > 10 && (
                        <div className="preview-more">
                          +{previewUsers.length - 10} more users
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="form-actions">
                <button
                  className="btn-secondary"
                  onClick={() => {
                    setShowNewForm(false);
                    setSelectedType(null);
                    setSelectedTarget(null);
                    setShowPreview(false);
                  }}
                >
                  Cancel
                </button>
                <button
                  className="btn-primary"
                  onClick={handleCreateAssignment}
                  disabled={saving}
                >
                  {saving ? (
                    <>
                      <Loader2 size={16} className="spinner" />
                      Creating...
                    </>
                  ) : (
                    'Create Assignment'
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Existing Assignments */}
      <div className="assignments-list">
        <h4>Current Assignments</h4>
        {loading ? (
          <div className="loading-state">
            <Loader2 size={20} className="spinner" />
            <span>Loading assignments...</span>
          </div>
        ) : assignments.length === 0 ? (
          <div className="empty-state">
            <Users size={32} />
            <p>No assignments yet</p>
            <span>Add assignments to apply this template to users</span>
          </div>
        ) : (
          <div className="assignment-items">
            {assignments.map(assignment => (
              <div
                key={assignment.id}
                className={`assignment-item ${!assignment.is_active ? 'inactive' : ''}`}
              >
                <div className="assignment-icon">
                  {getTypeIcon(assignment.assignment_type)}
                </div>
                <div className="assignment-info">
                  <div className="assignment-type">
                    {getTypeLabel(assignment.assignment_type)}
                  </div>
                  <div className="assignment-target">
                    {assignment.target_name || assignment.target_value || 'All Users'}
                  </div>
                  {assignment.affected_person_count !== undefined && (
                    <div className="assignment-stats">
                      <Users size={12} />
                      <span>{assignment.affected_person_count} users affected</span>
                    </div>
                  )}
                </div>
                <div className="assignment-priority">
                  Priority: {assignment.priority}
                </div>
                <div className="assignment-actions">
                  <button
                    className={`btn-toggle ${assignment.is_active ? 'active' : ''}`}
                    onClick={() => handleToggleActive(assignment)}
                    title={assignment.is_active ? 'Deactivate' : 'Activate'}
                  >
                    {assignment.is_active ? 'Active' : 'Inactive'}
                  </button>
                  <button
                    className="btn-icon danger"
                    onClick={() => handleDeleteAssignment(assignment.id)}
                    title="Remove assignment"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        isOpen={assignmentToDelete !== null}
        title="Remove Assignment"
        message="Are you sure you want to remove this assignment?"
        variant="warning"
        confirmText="Remove"
        onConfirm={confirmDeleteAssignment}
        onCancel={() => setAssignmentToDelete(null)}
      />
    </div>
  );
};

export default AssignmentManager;

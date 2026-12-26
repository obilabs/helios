/**
 * Onboarding Template Editor
 *
 * Form for creating and editing onboarding templates.
 * Supports all template settings including Google Workspace configuration.
 */

import React, { useState, useEffect } from 'react';
import { useMicrosoftConnected } from '../../hooks/useMicrosoftConnected';
import {
  ArrowLeft,
  Save,
  AlertCircle,
  RefreshCw,
  Users,
  Mail,
  Building2,
  ChevronDown,
  ChevronUp,
  Info,
  Clock,
} from 'lucide-react';
import { messageOf } from '../../config/api';
import { getTemplate, saveTemplate } from '../../lib/lifecycleApi';
import type { GoogleServices, OnboardingTemplateFields } from '../../lib/lifecycleTemplates';
import TimelineEditor, { type TimelineEntry } from './TimelineEditor';
import './OnboardingTemplateEditor.css';
import { loadDepartments } from '../../lib/directoryLists';
import { listGroupNames } from '../../lib/groupLists';

interface OnboardingTemplate extends OnboardingTemplateFields {
  timeline: TimelineEntry[];
}

interface Department {
  id: string;
  name: string;
}

interface Group {
  id: string;
  name: string;
  email?: string;
}

interface OnboardingTemplateEditorProps {
  templateId?: string;
  organizationId: string;
  onSave?: (template: OnboardingTemplate) => void;
  onCancel?: () => void;
}

const defaultTemplate: OnboardingTemplate = {
  name: '',
  description: '',
  department_id: '',
  google_license_sku: '',
  google_org_unit_path: '',
  create_in_microsoft: false,
  microsoft_license_sku: '',
  google_services: {
    gmail: true,
    drive: true,
    calendar: true,
    meet: true,
    chat: false,
    docs: true,
    sheets: true,
    slides: true,
  },
  group_ids: [],
  shared_drive_access: [],
  calendar_subscriptions: [],
  signature_template_id: '',
  default_job_title: '',
  default_manager_id: '',
  send_welcome_email: true,
  welcome_email_subject: 'Welcome to {{company_name}}!',
  welcome_email_body: `Hi {{first_name}},

Welcome to the team! Your account has been created.

Email: {{work_email}}
Temporary Password: {{temp_password}}

Please sign in and change your password immediately.

Best regards,
The IT Team`,
  is_active: true,
  is_default: false,
  timeline: [],
};

const OnboardingTemplateEditor: React.FC<OnboardingTemplateEditorProps> = ({
  templateId,
  organizationId,
  onSave,
  onCancel,
}) => {
  const microsoftConnected = useMicrosoftConnected();
  const [template, setTemplate] = useState<OnboardingTemplate>(defaultTemplate);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [groups, setGroups] = useState<Group[]>([]);
  const [loading, setLoading] = useState(!!templateId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({
    basic: true,
    google: false,
    groups: false,
    email: true,
    timeline: false,
    options: false,
  });

  const isEditing = !!templateId;

  // One place to change fields, so a name the template does not have fails the type check.
  const change = (fields: Partial<OnboardingTemplate>) => setTemplate((prev) => ({ ...prev, ...fields }));

  // Fetch template if editing
  useEffect(() => {
    if (templateId) {
      fetchTemplate();
    }
  }, [templateId]);

  // Fetch departments and groups
  useEffect(() => {
    fetchDepartments();
    fetchGroups();
  }, [organizationId]);

  const fetchTemplate = async () => {
    try {
      const saved = await getTemplate<Partial<OnboardingTemplate>>('onboarding', templateId!);
      if (saved) {
        setTemplate({
          ...defaultTemplate,
          ...saved,
          google_services: saved.google_services || defaultTemplate.google_services,
          timeline: saved.timeline || [],
        });
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const fetchDepartments = async () => {
    try {
      setDepartments(await loadDepartments());
    } catch (err) {
      console.error('Error fetching departments:', err);
    }
  };

  const fetchGroups = async () => {
    try {
      setGroups((await listGroupNames()).map((g) => ({ id: g.id, name: g.name, email: g.email ?? undefined })));
    } catch (err) {
      console.error('Error fetching groups:', err);
    }
  };

  // Group ids the template keeps that no longer match a group Helios knows
  // (a group deleted in Google, or the ids a group sync used to reissue).
  // They are invisible in the list, so they are named here and dropped on save.
  const knownGroupIds = new Set(groups.map((g) => g.id));
  const missingGroupIds = groups.length > 0 ? template.group_ids.filter((id) => !knownGroupIds.has(id)) : [];

  const handleSave = async () => {
    if (!template.name.trim()) {
      setError('Template name is required');
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const saved = await saveTemplate<any>(
        'onboarding',
        missingGroupIds.length > 0
          ? { ...template, group_ids: template.group_ids.filter((id) => knownGroupIds.has(id)) }
          : template,
        isEditing ? templateId : undefined
      );
      onSave?.(saved);
    } catch (err: any) {
      setError(messageOf(err, 'Failed to save template'));
    } finally {
      setSaving(false);
    }
  };

  const toggleSection = (section: string) => {
    setExpandedSections((prev) => ({
      ...prev,
      [section]: !prev[section],
    }));
  };

  const toggleGroup = (groupId: string) => {
    setTemplate((prev): OnboardingTemplate => ({
      ...prev,
      group_ids: prev.group_ids.includes(groupId)
        ? prev.group_ids.filter((id) => id !== groupId)
        : [...prev.group_ids, groupId],
    }));
  };

  const toggleGoogleService = (service: keyof GoogleServices) => {
    setTemplate((prev): OnboardingTemplate => ({
      ...prev,
      google_services: {
        ...prev.google_services,
        [service]: !prev.google_services[service],
      },
    }));
  };

  if (loading) {
    return (
      <div className="template-editor">
        <div className="loading-state">
          <RefreshCw className="animate-spin" size={24} />
          <span>Loading template...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="template-editor">
      <div className="editor-header">
        <button className="back-btn" onClick={onCancel}>
          <ArrowLeft size={16} />
          Back to Templates
        </button>
        <h1>{isEditing ? 'Edit Template' : 'New Onboarding Template'}</h1>
      </div>

      {error && (
        <div className="error-banner">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      <div className="editor-form">
        {/* Basic Information */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('basic')}
          >
            <div className="section-title">
              <Info size={16} />
              <span>Basic Information</span>
            </div>
            {expandedSections.basic ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.basic && (
            <div className="section-content">
              <div className="form-group">
                <label htmlFor="name">Template Name *</label>
                <input
                  id="name"
                  type="text"
                  value={template.name}
                  onChange={(e) => change({ name: e.target.value })}
                  placeholder="e.g., Standard Employee, Engineering Team"
                />
              </div>

              <div className="form-group">
                <label htmlFor="description">Description</label>
                <textarea
                  id="description"
                  value={template.description}
                  onChange={(e) => change({ description: e.target.value })}
                  placeholder="Describe when this template should be used..."
                  rows={3}
                />
              </div>

              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="department">Department</label>
                  <select
                    id="department"
                    value={template.department_id}
                    onChange={(e) => change({ department_id: e.target.value })}
                  >
                    <option value="">All Departments</option>
                    {departments.map((dept) => (
                      <option key={dept.id} value={dept.id}>
                        {dept.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label htmlFor="defaultJobTitle">Default Job Title</label>
                  <input
                    id="defaultJobTitle"
                    type="text"
                    value={template.default_job_title}
                    onChange={(e) => change({ default_job_title: e.target.value })}
                    placeholder="e.g., Software Engineer"
                  />
                </div>
              </div>

              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.is_active}
                    onChange={(e) => change({ is_active: e.target.checked })}
                  />
                  <span>Active (can be used for onboarding)</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.is_default}
                    onChange={(e) => change({ is_default: e.target.checked })}
                  />
                  <span>Set as default template</span>
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Google Workspace Settings */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('google')}
          >
            <div className="section-title">
              <Building2 size={16} />
              <span>Google Workspace Settings</span>
            </div>
            {expandedSections.google ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.google && (
            <div className="section-content">
              <div className="form-row">
                <div className="form-group">
                  <label htmlFor="orgUnit">Organizational Unit Path</label>
                  <input
                    id="orgUnit"
                    type="text"
                    value={template.google_org_unit_path}
                    onChange={(e) =>
                      change({ google_org_unit_path: e.target.value })
                    }
                    placeholder="e.g., /Employees/Engineering"
                  />
                </div>

                <div className="form-group">
                  <label htmlFor="license">License SKU</label>
                  <input
                    id="license"
                    type="text"
                    value={template.google_license_sku}
                    onChange={(e) =>
                      change({ google_license_sku: e.target.value })
                    }
                    placeholder="Google's SKU ID"
                  />
                </div>
              </div>

              {/* Microsoft 365 provisioning only once a tenant is connected (or
                  when an existing template already uses it). */}
              {(microsoftConnected || template.create_in_microsoft) && (<>
              <div className="form-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.create_in_microsoft}
                    onChange={(e) =>
                      change({ create_in_microsoft: e.target.checked })
                    }
                  />
                  <span>Create account in Microsoft 365</span>
                </label>
                <p className="form-hint">Also provision this user in Microsoft 365 / Entra ID.</p>
              </div>

              {template.create_in_microsoft && (
                <div className="form-group">
                  <label htmlFor="msLicense">Microsoft 365 License SKU</label>
                  <input
                    id="msLicense"
                    type="text"
                    value={template.microsoft_license_sku}
                    onChange={(e) =>
                      change({ microsoft_license_sku: e.target.value })
                    }
                    placeholder="e.g., O365_BUSINESS_PREMIUM or a SKU GUID"
                  />
                  <p className="form-hint">Optional. Leave blank to create the account without a license.</p>
                </div>
              )}
              </>)}

              <div className="form-group">
                <label>Google Services</label>
                <p className="form-hint">Select which services to enable for new users</p>
                <div className="services-grid">
                  {Object.entries({
                    gmail: 'Gmail',
                    drive: 'Drive',
                    calendar: 'Calendar',
                    meet: 'Meet',
                    chat: 'Chat',
                    docs: 'Docs',
                    sheets: 'Sheets',
                    slides: 'Slides',
                  }).map(([key, label]) => (
                    <label key={key} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={template.google_services[key as keyof GoogleServices] || false}
                        onChange={() => toggleGoogleService(key as keyof GoogleServices)}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Group Memberships */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('groups')}
          >
            <div className="section-title">
              <Users size={16} />
              <span>Group Memberships</span>
              {template.group_ids.length - missingGroupIds.length > 0 && (
                <span className="badge">{template.group_ids.length - missingGroupIds.length}</span>
              )}
            </div>
            {expandedSections.groups ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.groups && (
            <div className="section-content">
              <p className="form-hint">
                Select groups that new users will automatically be added to
              </p>
              {missingGroupIds.length > 0 && (
                <p className="form-hint" role="alert">
                  {missingGroupIds.length === 1 ? 'One group' : `${missingGroupIds.length} groups`} in this template no
                  longer {missingGroupIds.length === 1 ? 'exists' : 'exist'} and will be removed when you save.
                </p>
              )}
              {groups.length === 0 ? (
                <p className="empty-message">No groups available</p>
              ) : (
                <div className="groups-list">
                  {groups.map((group) => (
                    <label key={group.id} className="checkbox-label group-item">
                      <input
                        type="checkbox"
                        checked={template.group_ids.includes(group.id)}
                        onChange={() => toggleGroup(group.id)}
                      />
                      <div className="group-info">
                        <span className="group-name">{group.name}</span>
                        {group.email && <span className="group-email">{group.email}</span>}
                      </div>
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Welcome Email */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('email')}
          >
            <div className="section-title">
              <Mail size={16} />
              <span>Welcome Email</span>
            </div>
            {expandedSections.email ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.email && (
            <div className="section-content">
              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.send_welcome_email}
                    onChange={(e) =>
                      change({ send_welcome_email: e.target.checked })
                    }
                  />
                  <span>Send welcome email to new users</span>
                </label>
              </div>

              {template.send_welcome_email && (
                <>
                  <p className="form-hint">
                    The welcome email is the account setup email: a link, sent to the new person's
                    personal address, where they set their own password. Email must be set up in
                    Settings &gt; Email. A password is never emailed, so the subject and body below
                    are saved with the template but are not sent.
                  </p>
                  <div className="form-group">
                    <label htmlFor="emailSubject">Email Subject</label>
                    <input
                      id="emailSubject"
                      type="text"
                      value={template.welcome_email_subject}
                      onChange={(e) =>
                        change({ welcome_email_subject: e.target.value })
                      }
                      placeholder="Welcome to {{company_name}}!"
                    />
                  </div>

                  <div className="form-group">
                    <label htmlFor="emailBody">Email Body</label>
                    <textarea
                      id="emailBody"
                      value={template.welcome_email_body}
                      onChange={(e) =>
                        change({ welcome_email_body: e.target.value })
                      }
                      rows={8}
                    />
                    <p className="form-hint">
                      Available variables: {'{{first_name}}'}, {'{{last_name}}'}, {'{{work_email}}'},{' '}
                      {'{{temp_password}}'}, {'{{company_name}}'}
                    </p>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Timeline Actions */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('timeline')}
          >
            <div className="section-title">
              <Clock size={16} />
              <span>Timeline Actions</span>
              {template.timeline.length > 0 && (
                <span className="badge">{template.timeline.length}</span>
              )}
            </div>
            {expandedSections.timeline ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.timeline && (
            <div className="section-content">
              <TimelineEditor
                timeline={template.timeline}
                onChange={(timeline) => change({ timeline })}
                requestType="onboard"
              />
            </div>
          )}
        </div>
      </div>

      <div className="editor-footer">
        <button className="btn-secondary" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <button className="btn-primary" onClick={handleSave} disabled={saving}>
          {saving ? (
            <>
              <RefreshCw className="animate-spin" size={16} />
              Saving...
            </>
          ) : (
            <>
              <Save size={16} />
              {isEditing ? 'Save Changes' : 'Create Template'}
            </>
          )}
        </button>
      </div>
    </div>
  );
};

export default OnboardingTemplateEditor;

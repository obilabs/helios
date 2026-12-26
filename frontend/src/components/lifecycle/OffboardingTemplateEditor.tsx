/**
 * Offboarding Template Editor
 *
 * Form for creating and editing offboarding templates.
 * Supports all template settings including data handling, access revocation,
 * and account management options.
 */

import React, { useState, useEffect } from 'react';
import {
  ArrowLeft,
  Save,
  AlertCircle,
  RefreshCw,
  HardDrive,
  Mail,
  Calendar,
  Shield,
  UserX,
  Bell,
  Smartphone,
  ChevronDown,
  ChevronUp,
  Info,
  FileSignature,
  Clock,
} from 'lucide-react';
import { messageOf } from '../../config/api';
import { getTemplate, saveTemplate } from '../../lib/lifecycleApi';
import type {
  AccountAction,
  DriveAction,
  EmailAction,
  LicenseAction,
  OffboardingTemplateFields,
} from '../../lib/lifecycleTemplates';
import { loadPeople } from '../../lib/people';
import TimelineEditor, { type TimelineEntry } from './TimelineEditor';
import './OnboardingTemplateEditor.css'; // Reuse the same styles

interface User {
  id: string;
  email: string;
  firstName?: string;
  lastName?: string;
}

interface OffboardingTemplate extends OffboardingTemplateFields {
  timeline: TimelineEntry[];
}

interface OffboardingTemplateEditorProps {
  templateId?: string;
  organizationId: string;
  onSave?: (template: OffboardingTemplate) => void;
  onCancel?: () => void;
}

/** The group name an offboarding template starts with (the backend uses the same default). */
const DEFAULT_RELEASE_GROUP_NAME = '{{full_name}} (offboarded)';

const defaultTemplate: OffboardingTemplate = {
  name: '',
  description: '',

  // Drive handling
  drive_action: 'transfer_manager',
  drive_transfer_to_person_id: '',
  drive_archive_shared_drive_id: '',
  drive_delete_after_days: 30,

  // Email handling
  email_action: 'forward_manager',
  email_forward_to_person_id: '',
  email_forward_duration_days: 30,
  email_auto_reply_message: `Thank you for your email. {{first_name}} {{last_name}} is no longer with {{company_name}}. For assistance, please contact {{manager_email}}.`,
  email_auto_reply_subject: 'Out of Office',
  email_auto_reply_enabled: false,
  // Off by default: the default account action suspends at once, which ends delegation.
  email_delegate_enabled: false,
  email_release_address: false,
  email_release_prefix: 'deprovisioned',
  email_release_group_enabled: true,
  email_release_group_name: DEFAULT_RELEASE_GROUP_NAME,

  // Calendar handling
  calendar_decline_future_meetings: true,
  calendar_transfer_meeting_ownership: true,
  calendar_transfer_to_manager: true,
  calendar_transfer_to_person_id: '',

  // Access revocation
  remove_from_all_groups: true,
  // Off by default: removal is not implemented, so a default tick promised it silently.
  remove_from_shared_drives: false,
  revoke_oauth_tokens: true,
  revoke_app_passwords: true,
  sign_out_all_devices: true,
  reset_password: true,

  // Signature
  remove_signature: true,
  set_offboarding_signature: false,
  offboarding_signature_text: '',

  // Mobile devices
  wipe_mobile_devices: false,
  wipe_requires_confirmation: true,

  // Account handling
  account_action: 'suspend_immediately',
  delete_account: false,
  delete_after_days: 90,

  // License handling
  license_action: 'remove_on_suspension',

  // Notifications
  notify_manager: true,
  notify_it_admin: true,
  notify_hr: false,
  notification_email_addresses: [],
  notification_message: '',

  // Status
  is_active: true,
  is_default: false,

  // Timeline
  timeline: [],
};

const driveActionLabels: Record<DriveAction, { label: string; description: string }> = {
  transfer_manager: { label: 'Transfer to manager', description: 'All Drive files will be transferred to the user\'s manager' },
  transfer_user: { label: 'Transfer to specific user', description: 'All Drive files will be transferred to a designated user' },
  archive: { label: 'Archive to Shared Drive', description: 'Not available yet. Helios cannot copy files to a Shared Drive, so this is disabled rather than promising a copy that would not exist.' },
  keep: { label: 'Keep files', description: 'Drive files will remain in the user\'s account' },
  delete: { label: 'Delete files', description: 'Not available yet. Nothing schedules the deletion; files are removed only when the account itself is deleted.' },
};

const emailActionLabels: Record<EmailAction, { label: string; description: string }> = {
  forward_manager: { label: 'Forward to manager', description: 'New emails will be forwarded to the user\'s manager' },
  forward_user: { label: 'Forward to specific user', description: 'New emails will be forwarded to a designated user' },
  auto_reply: { label: 'Set auto-reply', description: 'An automatic reply will be sent to incoming emails' },
  archive: { label: 'Archive emails', description: 'Not available yet. Nothing archives the mailbox; choose Keep mailbox or a forwarding option.' },
  keep: { label: 'Keep mailbox', description: 'Mailbox will remain accessible without changes' },
};

/**
 * Actions the backend does not perform. They stay visible so an admin knows they are
 * coming, but cannot be chosen: an offboarding that promises an archive or a timed
 * deletion and then does neither is worse than no option. Remove an entry in the same
 * change that implements it.
 */
const UNAVAILABLE_DRIVE_ACTIONS: ReadonlySet<DriveAction> = new Set<DriveAction>(['archive', 'delete']);
const UNAVAILABLE_EMAIL_ACTIONS: ReadonlySet<EmailAction> = new Set<EmailAction>(['archive']);

const accountActionLabels: Record<AccountAction, { label: string; description: string }> = {
  suspend_immediately: { label: 'Suspend immediately', description: 'Account will be suspended as soon as offboarding runs' },
  suspend_on_last_day: { label: 'Suspend on last day', description: 'Account will be suspended on the user\'s last day' },
  keep_active: { label: 'Keep active', description: 'Account will remain active (not recommended)' },
};

const licenseActionLabels: Record<LicenseAction, { label: string; description: string }> = {
  remove_immediately: { label: 'Remove immediately', description: 'Licenses will be removed as soon as offboarding runs' },
  remove_on_suspension: { label: 'Remove on suspension', description: 'Licenses will be removed when account is suspended' },
  keep: { label: 'Keep licenses', description: 'Licenses will remain assigned to the account' },
};

const OffboardingTemplateEditor: React.FC<OffboardingTemplateEditorProps> = ({
  templateId,
  organizationId,
  onSave,
  onCancel,
}) => {
  const [template, setTemplate] = useState<OffboardingTemplate>(defaultTemplate);
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(!!templateId);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({
    basic: true,
    drive: true,
    email: false,
    calendar: false,
    access: true,
    signature: false,
    mobile: false,
    account: true,
    notifications: false,
    timeline: false,
  });
  const [newEmailAddress, setNewEmailAddress] = useState('');

  const isEditing = !!templateId;

  // One place to change fields, so a name the template does not have fails the type check.
  const change = (fields: Partial<OffboardingTemplate>) => setTemplate((prev) => ({ ...prev, ...fields }));

  // Fetch template if editing
  useEffect(() => {
    if (templateId) {
      fetchTemplate();
    }
  }, [templateId]);

  // Fetch users for selection
  useEffect(() => {
    fetchUsers();
  }, [organizationId]);

  const fetchTemplate = async () => {
    try {
      const saved = await getTemplate<Partial<OffboardingTemplate>>('offboarding', templateId!);
      if (saved) {
        setTemplate({
          ...defaultTemplate,
          ...saved,
          notification_email_addresses: saved.notification_email_addresses || [],
          timeline: saved.timeline || [],
        });
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const fetchUsers = async () => {
    try {
      // '/api/v1/users' never existed; every transfer/forward/calendar target
      // list in this editor was empty (2026-09-08). Staff only, active only.
      setUsers(await loadPeople('person_type=staff&platform=google_workspace') as any);
    } catch (err) {
      console.error('Error fetching users:', err);
    }
  };

  const handleSave = async () => {
    if (!template.name.trim()) {
      setError('Template name is required');
      return;
    }

    setSaving(true);
    setError(null);

    try {
      const saved = await saveTemplate<any>('offboarding', template, isEditing ? templateId : undefined);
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

  const addEmailAddress = () => {
    if (newEmailAddress && newEmailAddress.includes('@')) {
      setTemplate((prev): OffboardingTemplate => ({
        ...prev,
        notification_email_addresses: [...prev.notification_email_addresses, newEmailAddress],
      }));
      setNewEmailAddress('');
    }
  };

  const removeEmailAddress = (email: string) => {
    setTemplate((prev): OffboardingTemplate => ({
      ...prev,
      notification_email_addresses: prev.notification_email_addresses.filter((e) => e !== email),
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
        <h1>{isEditing ? 'Edit Template' : 'New Offboarding Template'}</h1>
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
                  placeholder="e.g., Standard Departure, Immediate Termination"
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

              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.is_active}
                    onChange={(e) => change({ is_active: e.target.checked })}
                  />
                  <span>Active (can be used for offboarding)</span>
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

        {/* Drive Handling */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('drive')}
          >
            <div className="section-title">
              <HardDrive size={16} />
              <span>Drive Data Handling</span>
            </div>
            {expandedSections.drive ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.drive && (
            <div className="section-content">
              <div className="form-group">
                <label>What should happen to Drive files?</label>
                <div className="radio-group">
                  {(Object.entries(driveActionLabels) as [DriveAction, typeof driveActionLabels[DriveAction]][]).map(([value, info]) => (
                    <label key={value} className="radio-label">
                      <input
                        type="radio"
                        name="driveAction"
                        value={value}
                        checked={template.drive_action === value}
                        disabled={UNAVAILABLE_DRIVE_ACTIONS.has(value)}
                        onChange={() => change({ drive_action: value })}
                      />
                      <div className="radio-content">
                        <span className="radio-title">{info.label}</span>
                        <span className="radio-description">{info.description}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              {template.drive_action === 'transfer_user' && (
                <div className="form-group">
                  <label htmlFor="driveTransferTo">Transfer files to</label>
                  <select
                    id="driveTransferTo"
                    value={template.drive_transfer_to_person_id}
                    onChange={(e) => change({ drive_transfer_to_person_id: e.target.value })}
                  >
                    <option value="">Select a user...</option>
                    {users.map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.firstName} {user.lastName} ({user.email})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {template.drive_action === 'delete' && (
                <div className="form-group">
                  <label htmlFor="driveDeleteDays">Delete files after (days)</label>
                  <input
                    id="driveDeleteDays"
                    type="number"
                    min="1"
                    max="365"
                    value={template.drive_delete_after_days}
                    onChange={(e) => change({ drive_delete_after_days: parseInt(e.target.value) || 30 })}
                  />
                  <p className="form-hint">Files will be held for this many days before permanent deletion</p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Email Handling */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('email')}
          >
            <div className="section-title">
              <Mail size={16} />
              <span>Email Handling</span>
            </div>
            {expandedSections.email ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.email && (
            <div className="section-content">
              <div className="form-group">
                <label>What should happen to incoming emails?</label>
                <div className="radio-group">
                  {(Object.entries(emailActionLabels) as [EmailAction, typeof emailActionLabels[EmailAction]][]).map(([value, info]) => (
                    <label key={value} className="radio-label">
                      <input
                        type="radio"
                        name="emailAction"
                        value={value}
                        checked={template.email_action === value}
                        disabled={UNAVAILABLE_EMAIL_ACTIONS.has(value)}
                        onChange={() => change({ email_action: value })}
                      />
                      <div className="radio-content">
                        <span className="radio-title">{info.label}</span>
                        <span className="radio-description">{info.description}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              {template.email_action === 'forward_user' && (
                <div className="form-group">
                  <label htmlFor="emailForwardTo">Forward emails to</label>
                  <select
                    id="emailForwardTo"
                    value={template.email_forward_to_person_id}
                    onChange={(e) => change({ email_forward_to_person_id: e.target.value })}
                  >
                    <option value="">Select a user...</option>
                    {users.map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.firstName} {user.lastName} ({user.email})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {(template.email_action === 'forward_manager' || template.email_action === 'forward_user') && (
                <div className="form-group">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={template.email_delegate_enabled}
                      onChange={(e) => change({ email_delegate_enabled: e.target.checked })}
                    />
                    <span>Also give the forwarding target delegate access to the mailbox (read and reply to old mail)</span>
                  </label>
                  <p className="form-hint">Delegated access only works while the departed account stays active. Suspending the account ends it.</p>
                  {template.email_delegate_enabled && template.account_action === 'suspend_immediately' && (
                    <p className="form-hint warning-text">This template also suspends the account immediately, so delegate access ends at once. Choose a later suspension, or rely on forwarding.</p>
                  )}
                </div>
              )}

              <div className="form-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.email_release_address}
                    onChange={(e) => change({ email_release_address: e.target.checked })}
                  />
                  <span>Release the address: rename the account to <code>{template.email_release_prefix || 'deprovisioned'}.name@domain</code> and free the old address</span>
                </label>
                <p className="form-hint">Optional. Gmail forwarding stops when the account is deleted. With the address released, a group on the old address keeps delivering to the forwarding target after deletion. Deleting a user on its own never does this.</p>
                {template.email_release_address && (
                  <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                    <label>
                      <span>Prefix</span>
                      <input
                        type="text"
                        value={template.email_release_prefix}
                        onChange={(e) => change({ email_release_prefix: e.target.value.replace(/[^a-z0-9-]/gi, '').toLowerCase() })}
                        placeholder="deprovisioned"
                        maxLength={40}
                      />
                    </label>
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={template.email_release_group_enabled}
                        onChange={(e) => change({ email_release_group_enabled: e.target.checked })}
                      />
                      <span>Create a group on the old address that delivers to the forwarding target</span>
                    </label>
                    {template.email_release_group_enabled && (
                      <label>
                        <span>Group name</span>
                        <input
                          type="text"
                          value={template.email_release_group_name}
                          onChange={(e) => change({ email_release_group_name: e.target.value })}
                          placeholder={DEFAULT_RELEASE_GROUP_NAME}
                          maxLength={100}
                        />
                        <span className="form-hint">
                          Available variables: {'{{full_name}}'}, {'{{first_name}}'}, {'{{last_name}}'}. Leave empty for {DEFAULT_RELEASE_GROUP_NAME}.
                          Helios sets the group so anyone, outside the organization too, can send to it; it is left out of the global address list, only its members can find it or read its mail and member list, nobody can join on their own, and nothing is held for a moderator, suspected spam included (the member's own mailbox spam filter still applies). These settings need the optional Groups Settings permission (the apps.groups.settings scope in domain-wide delegation, and the Groups Settings API turned on in the Google Cloud project); without it the group keeps Google's defaults, which hold suspected spam for a moderator. A setting Google does not take is listed in the offboarding's result, scheduled runs included.
                        </span>
                      </label>
                    )}
                  </div>
                )}
              </div>

              {template.email_action !== 'auto_reply' && (
                <div className="form-group">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={template.email_auto_reply_enabled}
                      onChange={(e) => change({ email_auto_reply_enabled: e.target.checked })}
                    />
                    <span>Also send an auto-reply to incoming mail</span>
                  </label>
                </div>
              )}

              {(template.email_action === 'forward_manager' || template.email_action === 'forward_user') && (
                <div className="form-group">
                  <label htmlFor="forwardDuration">Forward for (days)</label>
                  <input
                    id="forwardDuration"
                    type="number"
                    min="1"
                    max="365"
                    value={template.email_forward_duration_days}
                    onChange={(e) => change({ email_forward_duration_days: parseInt(e.target.value) || 30 })}
                  />
                  <p className="form-hint">Email forwarding will automatically stop after this period</p>
                </div>
              )}

              {(template.email_action === 'auto_reply' || template.email_auto_reply_enabled) && (
                <>
                  <div className="form-group">
                    <label htmlFor="autoReplySubject">Auto-reply Subject</label>
                    <input
                      id="autoReplySubject"
                      type="text"
                      value={template.email_auto_reply_subject}
                      onChange={(e) => change({ email_auto_reply_subject: e.target.value })}
                      placeholder="Out of Office"
                    />
                  </div>

                  <div className="form-group">
                    <label htmlFor="autoReplyMessage">Auto-reply Message</label>
                    <textarea
                      id="autoReplyMessage"
                      value={template.email_auto_reply_message}
                      onChange={(e) => change({ email_auto_reply_message: e.target.value })}
                      rows={4}
                    />
                    <p className="form-hint">
                      Available variables: {'{{first_name}}'}, {'{{last_name}}'}, {'{{company_name}}'}, {'{{manager_email}}'}
                    </p>
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Calendar Handling */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('calendar')}
          >
            <div className="section-title">
              <Calendar size={16} />
              <span>Calendar Handling</span>
            </div>
            {expandedSections.calendar ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.calendar && (
            <div className="section-content">
              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.calendar_decline_future_meetings}
                    onChange={(e) => change({ calendar_decline_future_meetings: e.target.checked })}
                  />
                  <span>Decline all future meetings</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.calendar_transfer_meeting_ownership}
                    onChange={(e) => change({ calendar_transfer_meeting_ownership: e.target.checked })}
                  />
                  <span>Transfer ownership of meetings they organize</span>
                </label>
              </div>

              {template.calendar_transfer_meeting_ownership && (
                <>
                  <div className="form-group checkbox-group" style={{ marginTop: '12px' }}>
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={template.calendar_transfer_to_manager}
                        onChange={(e) => setTemplate((prev): OffboardingTemplate => ({
                          ...prev,
                          calendar_transfer_to_manager: e.target.checked,
                          calendar_transfer_to_person_id: e.target.checked ? '' : prev.calendar_transfer_to_person_id
                        }))}
                      />
                      <span>Transfer to manager</span>
                    </label>
                  </div>

                  {!template.calendar_transfer_to_manager && (
                    <div className="form-group">
                      <label htmlFor="calendarTransferTo">Transfer meetings to</label>
                      <select
                        id="calendarTransferTo"
                        value={template.calendar_transfer_to_person_id}
                        onChange={(e) => change({ calendar_transfer_to_person_id: e.target.value })}
                      >
                        <option value="">Select a user...</option>
                        {users.map((user) => (
                          <option key={user.id} value={user.id}>
                            {user.firstName} {user.lastName} ({user.email})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Access Revocation */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('access')}
          >
            <div className="section-title">
              <Shield size={16} />
              <span>Access Revocation</span>
              <span className="badge">
                {[
                  template.remove_from_all_groups,
                  template.remove_from_shared_drives,
                  template.revoke_oauth_tokens,
                  template.revoke_app_passwords,
                  template.sign_out_all_devices,
                  template.reset_password
                ].filter(Boolean).length}
              </span>
            </div>
            {expandedSections.access ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.access && (
            <div className="section-content">
              <p className="form-hint" style={{ marginBottom: '16px' }}>
                Select security actions to perform during offboarding. More actions = more secure.
              </p>

              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.remove_from_all_groups}
                    onChange={(e) => change({ remove_from_all_groups: e.target.checked })}
                  />
                  <span>Remove from all groups</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.remove_from_shared_drives}
                    // Can be cleared on a legacy template, cannot be newly ticked.
                    disabled={!template.remove_from_shared_drives}
                    onChange={(e) => change({ remove_from_shared_drives: e.target.checked })}
                  />
                  <span>Remove from all Shared Drives <em className="form-hint">(not available yet: remove them in the Google Admin console)</em></span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.revoke_oauth_tokens}
                    onChange={(e) => change({ revoke_oauth_tokens: e.target.checked })}
                  />
                  <span>Revoke OAuth tokens (third-party app access)</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.revoke_app_passwords}
                    onChange={(e) => change({ revoke_app_passwords: e.target.checked })}
                  />
                  <span>Revoke app passwords</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.sign_out_all_devices}
                    onChange={(e) => change({ sign_out_all_devices: e.target.checked })}
                  />
                  <span>Sign out from all devices</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.reset_password}
                    onChange={(e) => change({ reset_password: e.target.checked })}
                  />
                  <span>Reset password to random value</span>
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Signature */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('signature')}
          >
            <div className="section-title">
              <FileSignature size={16} />
              <span>Email Signature</span>
            </div>
            {expandedSections.signature ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.signature && (
            <div className="section-content">
              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.remove_signature}
                    onChange={(e) => change({ remove_signature: e.target.checked })}
                  />
                  <span>Remove email signature</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.set_offboarding_signature}
                    onChange={(e) => change({ set_offboarding_signature: e.target.checked })}
                  />
                  <span>Set offboarding signature (shows alternative contact)</span>
                </label>
              </div>

              {template.set_offboarding_signature && (
                <div className="form-group" style={{ marginTop: '16px' }}>
                  <label htmlFor="offboardingSignature">Offboarding Signature Text</label>
                  <textarea
                    id="offboardingSignature"
                    value={template.offboarding_signature_text}
                    onChange={(e) => change({ offboarding_signature_text: e.target.value })}
                    placeholder="This mailbox is no longer monitored. Please contact support@company.com for assistance."
                    rows={3}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {/* Mobile Devices */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('mobile')}
          >
            <div className="section-title">
              <Smartphone size={16} />
              <span>Mobile Devices</span>
            </div>
            {expandedSections.mobile ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.mobile && (
            <div className="section-content">
              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.wipe_mobile_devices}
                    onChange={(e) => change({ wipe_mobile_devices: e.target.checked })}
                  />
                  <span>Remote wipe mobile devices (company-owned devices only)</span>
                </label>
              </div>

              {template.wipe_mobile_devices && (
                <div className="form-group checkbox-group" style={{ marginTop: '12px', marginLeft: '28px' }}>
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={template.wipe_requires_confirmation}
                      onChange={(e) => change({ wipe_requires_confirmation: e.target.checked })}
                    />
                    <span>Require manual confirmation before wiping</span>
                  </label>
                </div>
              )}

              <p className="form-hint" style={{ marginTop: '12px' }}>
                Warning: Remote wipe will erase all data on company-managed devices. Use with caution.
              </p>
            </div>
          )}
        </div>

        {/* Account Handling */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('account')}
          >
            <div className="section-title">
              <UserX size={16} />
              <span>Account & License</span>
            </div>
            {expandedSections.account ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.account && (
            <div className="section-content">
              <div className="form-group">
                <label>When should the account be suspended?</label>
                <div className="radio-group">
                  {(Object.entries(accountActionLabels) as [AccountAction, typeof accountActionLabels[AccountAction]][]).map(([value, info]) => (
                    <label key={value} className="radio-label">
                      <input
                        type="radio"
                        name="accountAction"
                        value={value}
                        checked={template.account_action === value}
                        onChange={() => change({ account_action: value })}
                      />
                      <div className="radio-content">
                        <span className="radio-title">{info.label}</span>
                        <span className="radio-description">{info.description}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div className="form-group" style={{ marginTop: '20px' }}>
                <label>When should Microsoft 365 licenses be removed?</label>
                <div className="radio-group">
                  {(Object.entries(licenseActionLabels) as [LicenseAction, typeof licenseActionLabels[LicenseAction]][]).map(([value, info]) => (
                    <label key={value} className="radio-label">
                      <input
                        type="radio"
                        name="licenseAction"
                        value={value}
                        checked={template.license_action === value}
                        onChange={() => change({ license_action: value })}
                      />
                      <div className="radio-content">
                        <span className="radio-title">{info.label}</span>
                        <span className="radio-description">{info.description}</span>
                      </div>
                    </label>
                  ))}
                </div>
              </div>

              <div className="form-group checkbox-group" style={{ marginTop: '20px' }}>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.delete_account}
                    onChange={(e) => change({ delete_account: e.target.checked })}
                  />
                  <span>Schedule account for deletion</span>
                </label>
              </div>

              {template.delete_account && (
                <div className="form-group" style={{ marginLeft: '28px' }}>
                  <label htmlFor="deleteAfterDays">Delete account after (days)</label>
                  <input
                    id="deleteAfterDays"
                    type="number"
                    min="30"
                    max="365"
                    value={template.delete_after_days}
                    onChange={(e) => change({ delete_after_days: parseInt(e.target.value) || 90 })}
                  />
                  <p className="form-hint">Account will be permanently deleted after this retention period</p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Notifications */}
        <div className="form-section">
          <button
            className="section-header"
            onClick={() => toggleSection('notifications')}
          >
            <div className="section-title">
              <Bell size={16} />
              <span>Notifications</span>
            </div>
            {expandedSections.notifications ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>

          {expandedSections.notifications && (
            <div className="section-content">
              <p className="form-hint" style={{ marginBottom: '16px' }}>
                Select who should be notified when this offboarding template is executed.
              </p>

              <div className="form-group checkbox-group">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.notify_manager}
                    onChange={(e) => change({ notify_manager: e.target.checked })}
                  />
                  <span>Notify user's manager</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.notify_it_admin}
                    onChange={(e) => change({ notify_it_admin: e.target.checked })}
                  />
                  <span>Notify IT administrators</span>
                </label>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={template.notify_hr}
                    onChange={(e) => change({ notify_hr: e.target.checked })}
                  />
                  <span>Notify HR department</span>
                </label>
              </div>

              <div className="form-group" style={{ marginTop: '16px' }}>
                <label>Additional email addresses</label>
                <div className="email-input-row" style={{ display: 'flex', gap: '8px' }}>
                  <input
                    type="email"
                    value={newEmailAddress}
                    onChange={(e) => setNewEmailAddress(e.target.value)}
                    placeholder="email@example.com"
                    onKeyPress={(e) => e.key === 'Enter' && addEmailAddress()}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={addEmailAddress}
                    style={{ whiteSpace: 'nowrap' }}
                  >
                    Add
                  </button>
                </div>
                {template.notification_email_addresses.length > 0 && (
                  <div className="email-tags" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '8px' }}>
                    {template.notification_email_addresses.map((email) => (
                      <span
                        key={email}
                        className="email-tag"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          padding: '4px 10px',
                          background: '#f3f4f6',
                          borderRadius: '16px',
                          fontSize: '13px',
                        }}
                      >
                        {email}
                        <button
                          type="button"
                          onClick={() => removeEmailAddress(email)}
                          style={{
                            background: 'none',
                            border: 'none',
                            cursor: 'pointer',
                            padding: '0',
                            color: '#6b7280',
                            lineHeight: '1',
                          }}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <div className="form-group" style={{ marginTop: '16px' }}>
                <label htmlFor="notificationMessage">Custom notification message (optional)</label>
                <textarea
                  id="notificationMessage"
                  value={template.notification_message}
                  onChange={(e) => change({ notification_message: e.target.value })}
                  placeholder="Add any additional context for the notification recipients..."
                  rows={3}
                />
              </div>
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
                requestType="offboard"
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

export default OffboardingTemplateEditor;

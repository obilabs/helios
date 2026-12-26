/**
 * User Offboarding Page
 *
 * Multi-step wizard for offboarding a user.
 * Step 1: Select user to offboard
 * Step 2: Select template or customize
 * Step 3: Choose immediate or scheduled
 * Step 4: Confirmation
 */

import React, { useState, useEffect } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  UserMinus,
  FileText,
  Clock,
  CheckCircle,
  AlertCircle,
  AlertTriangle,
  RefreshCw,
  Search,
  HardDrive,
  Mail,
  Shield,
  ChevronRight,
  Check,
  X,
  Users,
  UserCheck,
} from 'lucide-react';
import { apiAll, messageOf } from '../config/api';
import { listTemplates, runOffboarding, type OffboardBody } from '../lib/lifecycleApi';
import { reassignReports } from '../lib/userActions';
import { loadPeople } from '../lib/people';
import './UserOffboarding.css';
import { formatDateOnly } from '../utils/dateOnly';
import { securityActionsLabel } from '../lib/offboardingSecurity';
import { readOffboardAnswer, type OffboardRun } from '../lib/offboardOutcome';

interface User {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  job_title_name?: string;
  department?: string;
  reports_to_id?: string;
  reports_to_name?: string;
  photo_url?: string;
  directReportCount?: number;
}

interface DirectReport {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  job_title_name?: string;
  photo_url?: string;
  newManagerId?: string;
}

/** One row of GET /organization/users/{id}/direct-reports. */
interface DirectReportRow {
  person_id: string;
  name: string | null;
  email: string;
  job_title_name: string | null;
  photo_url: string | null;
}

interface ReassignmentMode {
  type: 'all_to_one' | 'individual';
  targetManagerId?: string;
  individualAssignments: Map<string, string>;
}

interface OffboardingTemplate {
  id: string;
  name: string;
  description?: string;
  drive_action: string;
  email_action: string;
  account_action: string;
  remove_from_all_groups: boolean;
  revoke_oauth_tokens: boolean;
  revoke_app_passwords?: boolean;
  sign_out_all_devices: boolean;
  reset_password?: boolean;
  email_auto_reply_enabled?: boolean;
  email_delegate_enabled?: boolean;
  email_release_address?: boolean;
  email_release_group_enabled?: boolean;
  calendar_decline_future_meetings?: boolean;
  calendar_transfer_meeting_ownership?: boolean;
  remove_signature?: boolean;
  is_default: boolean;
}

/** Every step the template will run, in words, for the confirm page. */
function templateSteps(t: OffboardingTemplate): Array<[string, string]> {
  const yes = (v?: boolean) => (v ? 'Yes' : 'No');
  const security = [
    t.remove_from_all_groups && 'remove from all groups',
    t.revoke_oauth_tokens && 'revoke app access',
    t.revoke_app_passwords && 'revoke app passwords',
    t.sign_out_all_devices && 'sign out of all devices',
    t.reset_password && 'reset the password',
  ].filter(Boolean) as string[];
  const calendar = [
    t.calendar_decline_future_meetings && 'decline future meetings',
    t.calendar_transfer_meeting_ownership && 'transfer meetings they organise',
  ].filter(Boolean) as string[];
  return [
    ['Auto-reply', yes(t.email_auto_reply_enabled)],
    ['Mailbox delegation', yes(t.email_delegate_enabled)],
    ['Release the address', t.email_release_address ? (t.email_release_group_enabled ? 'Yes, with a group on the old address' : 'Yes') : 'No'],
    ['Calendar', calendar.length ? calendar.join(', ') : 'No change'],
    ['Security', security.length ? security.join(', ') : 'None'],
    ['Signature', t.remove_signature ? 'Removed' : 'Kept'],
  ];
}

interface OffboardingCustomization {
  templateId: string | null;
  lastDay: string;
  scheduleFor: 'now' | 'last_day' | 'custom';
  customScheduleDate: string;
  notifyManager: boolean;
  customMessage: string;
}

interface UserOffboardingProps {
  organizationId: string;
  preselectedUserId?: string;
  onComplete?: () => void;
  onCancel?: () => void;
}

const STEPS = [
  { id: 1, title: 'Select User', icon: UserMinus },
  { id: 2, title: 'Direct Reports', icon: Users },
  { id: 3, title: 'Template', icon: FileText },
  { id: 4, title: 'Schedule', icon: Clock },
  { id: 5, title: 'Confirm', icon: CheckCircle },
];

const driveActionLabels: Record<string, string> = {
  transfer_manager: 'Transfer to manager',
  transfer_user: 'Transfer to user',
  archive: 'Archive',
  keep: 'Keep files',
  delete: 'Delete',
};

const emailActionLabels: Record<string, string> = {
  forward_manager: 'Forward to manager',
  forward_user: 'Forward to user',
  auto_reply: 'Auto-reply',
  archive: 'Archive',
  keep: 'Keep',
};

const accountActionLabels: Record<string, string> = {
  suspend_immediately: 'Suspend immediately',
  suspend_on_last_day: 'Suspend on last day',
  keep_active: 'Keep active',
};

const UserOffboarding: React.FC<UserOffboardingProps> = ({
  organizationId,
  preselectedUserId,
  onComplete,
  onCancel,
}) => {
  const [currentStep, setCurrentStep] = useState(preselectedUserId ? 2 : 1);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(preselectedUserId || null);
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [templates, setTemplates] = useState<OffboardingTemplate[]>([]);
  const [selectedTemplate, setSelectedTemplate] = useState<OffboardingTemplate | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [runOutcome, setRunOutcome] = useState<(OffboardRun & { clean: boolean }) | null>(null);
  const [success, setSuccess] = useState(false);

  // Direct reports management
  const [directReports, setDirectReports] = useState<DirectReport[]>([]);
  const [directReportsFailed, setDirectReportsFailed] = useState(false);
  const [loadingDirectReports, setLoadingDirectReports] = useState(false);
  const [reassignment, setReassignment] = useState<ReassignmentMode>({
    type: 'all_to_one',
    targetManagerId: undefined,
    individualAssignments: new Map(),
  });
  const [managerSearchQuery, setManagerSearchQuery] = useState('');

  const [customization, setCustomization] = useState<OffboardingCustomization>({
    templateId: null,
    lastDay: new Date().toISOString().split('T')[0],
    scheduleFor: 'now',
    customScheduleDate: '',
    notifyManager: true,
    customMessage: '',
  });

  // Fetch data on mount
  useEffect(() => {
    fetchData();
  }, [organizationId]);

  // Update selected user when userId changes
  useEffect(() => {
    if (selectedUserId) {
      const user = users.find((u) => u.id === selectedUserId);
      setSelectedUser(user || null);
    }
  }, [selectedUserId, users]);

  // Fetch direct reports when user is selected and we move to step 2
  useEffect(() => {
    if (selectedUserId && currentStep === 2) {
      fetchDirectReports(selectedUserId);
    }
  }, [selectedUserId, currentStep]);

  const fetchDirectReports = async (userId: string) => {
    setLoadingDirectReports(true);
    let rows: DirectReportRow[];
    try {
      // Every page: a report left off the list would be left without a manager.
      rows = await apiAll<DirectReportRow>(`/api/v1/organization/users/${encodeURIComponent(userId)}/direct-reports`);
    } catch (err) {
      // A failed lookup must NOT read as "no direct reports" (2026-09-08: a
      // 500 here let an offboarding proceed with two reports left orphaned).
      console.error('Error fetching direct reports:', err);
      setDirectReportsFailed(true);
      setError("Could not load this user's direct reports. Fix the lookup before offboarding; nobody may be left without a manager.");
      setDirectReports([]);
      setLoadingDirectReports(false);
      return;
    }
    setDirectReportsFailed(false);

    // Transform API response to match DirectReport interface
    const reports = rows.map((r) => {
      // Backend returns person_id, name, job_title_name - need to transform
      const nameParts = (r.name || '').split(' ');
      return {
        id: r.person_id,
        firstName: nameParts[0] || '',
        lastName: nameParts.slice(1).join(' ') || '',
        email: r.email,
        job_title_name: r.job_title_name ?? undefined,
        photo_url: r.photo_url ?? undefined,
      };
    });
    setDirectReports(reports);

    // Auto-suggest the departing user's manager as target
    if (selectedUser?.reports_to_id) {
      setReassignment(prev => ({
        ...prev,
        targetManagerId: selectedUser.reports_to_id,
      }));
    }
    setLoadingDirectReports(false);
  };

  // Pre-select default template
  useEffect(() => {
    if (templates.length > 0 && !customization.templateId) {
      const defaultTemplate = templates.find((t) => t.is_default);
      if (defaultTemplate) {
        setCustomization((prev) => ({ ...prev, templateId: defaultTemplate.id }));
        setSelectedTemplate(defaultTemplate);
      }
    }
  }, [templates]);

  const fetchData = async () => {
    setLoading(true);
    setError(null);

    try {
      const [usersRes, templatesRes] = await Promise.all([
        // The wizard used to call /api/v1/users, which does not exist (404) — the page
        // then rendered "No users found" with no error. The staff list lives here.
        loadPeople('person_type=staff&platform=google_workspace').then(
          (people): User[] => people.map((p) => ({
            id: p.id, firstName: p.firstName, lastName: p.lastName, email: p.email, job_title_name: p.job_title_name,
            department: p.department, reports_to_id: p.reports_to_id, reports_to_name: p.reports_to_name, photo_url: p.photo_url,
          })),
          () => null,
        ),
        listTemplates<OffboardingTemplate>('offboarding').catch(() => null),
      ]);

      if (usersRes) {
        setUsers(usersRes);

        // If preselected, find the user
        if (preselectedUserId) {
          const user = usersRes.find((u: User) => u.id === preselectedUserId);
          setSelectedUser(user || null);
          if (!user) {
            setCurrentStep(1);
            // Reached with a person the list does not hold. Say so, rather
            // than open on step one with nobody selected and no reason.
            setError('That person is not in the list below. Offboarding covers people with a Google account; a person who exists only in Helios can be suspended or deleted from the Users page.');
          }
        }
      }

      if (templatesRes) setTemplates(templatesRes);
    } catch (err: any) {
      console.error('Error fetching data:', err);
      setError('Failed to load data. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleUserSelect = (userId: string) => {
    setSelectedUserId(userId);
    const user = users.find((u) => u.id === userId);
    setSelectedUser(user || null);
  };

  const handleTemplateSelect = (templateId: string) => {
    setCustomization((prev) => ({ ...prev, templateId }));
    const template = templates.find((t) => t.id === templateId);
    setSelectedTemplate(template || null);
  };

  const handleNext = () => {
    if (currentStep === 1) {
      if (!selectedUserId) {
        setError('Please select a user to offboard');
        return;
      }
    }

    if (currentStep === 2 && directReportsFailed) {
      setError('Direct reports could not be loaded; offboarding is blocked until they can be reassigned.');
      return;
    }

    // Step 2: Direct Reports - validate reassignments if there are any
    if (currentStep === 2 && directReports.length > 0) {
      if (reassignment.type === 'all_to_one') {
        if (!reassignment.targetManagerId) {
          setError('Please select a manager to reassign all direct reports to');
          return;
        }
      } else {
        // Individual mode - check all are assigned
        const unassigned = directReports.filter(
          dr => !reassignment.individualAssignments.get(dr.id)
        );
        if (unassigned.length > 0) {
          setError(`Please assign a new manager for all ${unassigned.length} direct reports`);
          return;
        }
      }
    }

    if (currentStep === 3) {
      if (!customization.templateId) {
        setError('Please select an offboarding template');
        return;
      }
    }

    if (currentStep === 4) {
      if (customization.scheduleFor === 'custom' && !customization.customScheduleDate) {
        setError('Please select a date for the scheduled offboarding');
        return;
      }
    }

    setError(null);
    setCurrentStep((prev) => Math.min(prev + 1, 5));
  };

  const handleBack = () => {
    setError(null);
    setCurrentStep((prev) => Math.max(prev - 1, 1));
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);

    try {
      // Step 1: Reassign direct reports first (if any)
      if (directReports.length > 0 && selectedUserId) {
        const hasReassignments = reassignment.type === 'all_to_one'
          ? !!reassignment.targetManagerId
          : reassignment.individualAssignments.size > 0;

        if (hasReassignments) {
          const reassignPayload = reassignment.type === 'all_to_one'
            ? {
                mode: 'all_to_one' as const,
                target_manager_id: reassignment.targetManagerId ?? '',
              }
            : {
                mode: 'individual' as const,
                assignments: Array.from(reassignment.individualAssignments.entries())
                  .map(([reportId, newManagerId]) => ({ report_id: reportId, new_manager_id: newManagerId })),
              };

          try {
            await reassignReports(selectedUserId, reassignPayload);
          } catch (e: unknown) {
            throw new Error(messageOf(e, 'Failed to reassign direct reports'));
          }
        }
      }

      // Step 2: Determine schedule time
      let scheduledFor: string | undefined;
      if (customization.scheduleFor === 'last_day' && customization.lastDay) {
        scheduledFor = new Date(customization.lastDay).toISOString();
      } else if (customization.scheduleFor === 'custom' && customization.customScheduleDate) {
        scheduledFor = new Date(customization.customScheduleDate).toISOString();
      }

      // Step 3: Call the lifecycle offboard endpoint
      const payload: OffboardBody = {
        person_id: selectedUserId,
        template_id: customization.templateId,
        scheduled_for: scheduledFor || undefined,
        last_day: customization.lastDay,
        config_overrides: {
          notify_manager: customization.notifyManager,
          notification_message: customization.customMessage || undefined,
        },
      };

      // A refusal (the target rule, a bad field) throws with the server's message.
      const data = await runOffboarding<unknown>(payload);

      // The route answers 207 (still "ok" to fetch) when some steps failed.
      // On 2026-09-08 three steps failed and this screen said "Offboarding
      // Initiated" with nothing else. Surface what failed, loudly.
      const outcome = readOffboardAnswer(data);
      if (outcome.refused) {
        // The server did nothing (for example: the template hands things to
        // a manager this person does not have). Stay here and say why.
        setError(`Offboarding did not start. ${outcome.reasons.join(' ')}`);
        return;
      }
      setRunOutcome({ ...outcome.run, clean: outcome.clean });
      setSuccess(true);
    } catch (err: any) {
      console.error('Error initiating offboarding:', err);
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const filteredUsers = users.filter((user) => {
    if (!searchQuery) return true;
    const query = searchQuery.toLowerCase();
    return (
      user.firstName.toLowerCase().includes(query) ||
      user.lastName.toLowerCase().includes(query) ||
      user.email.toLowerCase().includes(query) ||
      user.job_title_name?.toLowerCase().includes(query) ||
      user.department?.toLowerCase().includes(query)
    );
  });

  if (loading) {
    return (
      <div className="user-offboarding">
        <div className="loading-state">
          <RefreshCw className="animate-spin" size={24} />
          <span>Loading...</span>
        </div>
      </div>
    );
  }

  if (success) {
    return (
      <div className="user-offboarding">
        <div className="success-state">
          <div className="success-icon">
            <CheckCircle size={64} />
          </div>
          <h2>{runOutcome && !runOutcome.clean ? 'Offboarding Completed With Failures' : 'Offboarding Initiated'}</h2>
          <p>
            {customization.scheduleFor === 'now'
              ? `${selectedUser?.firstName} ${selectedUser?.lastName}'s offboarding has run.`
              : `Offboarding for ${selectedUser?.firstName} ${selectedUser?.lastName} has been scheduled.`
            }
          </p>
          {runOutcome && customization.scheduleFor === 'now' && (
            <div className="offboarding-outcome">
              {(runOutcome.failed.length > 0 || runOutcome.errors.length > 0) && (
                <div className="error-banner">
                  <AlertCircle size={16} />
                  <div>
                    <strong>
                      {runOutcome.failed.length > 0
                        ? `${runOutcome.failed.length} step${runOutcome.failed.length === 1 ? '' : 's'} failed:`
                        : runOutcome.clean
                          ? 'Not done by this run:'
                          : 'The run reported a problem:'}
                    </strong>
                    <ul>
                      {runOutcome.errors.map((e, i) => <li key={i}>{e}</li>)}
                    </ul>
                  </div>
                </div>
              )}
              <p className="outcome-summary">
                {runOutcome.completed.length} completed, {runOutcome.failed.length} failed, {runOutcome.skipped.length} skipped
              </p>
            </div>
          )}
          {customization.notifyManager && selectedUser?.reports_to_name && (
            <p className="success-email">
              Helios did not email {selectedUser.reports_to_name}; let them know yourself.
            </p>
          )}
          <div className="success-actions">
            <button className="btn-secondary" onClick={onComplete}>
              Back to Dashboard
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="user-offboarding">
      <div className="offboarding-header">
        <button className="back-btn" onClick={onCancel}>
          <ArrowLeft size={16} />
          Cancel
        </button>
        <h1>Offboard User</h1>
      </div>

      {/* Progress Steps */}
      <div className="progress-steps">
        {STEPS.map((step, index) => {
          const StepIcon = step.icon;
          const isActive = currentStep === step.id;
          const isCompleted = currentStep > step.id;

          return (
            <React.Fragment key={step.id}>
              <div className={`step ${isActive ? 'active' : ''} ${isCompleted ? 'completed' : ''}`}>
                <div className="step-icon">
                  {isCompleted ? <Check size={16} /> : <StepIcon size={16} />}
                </div>
                <span className="step-title">{step.title}</span>
              </div>
              {index < STEPS.length - 1 && <div className={`step-connector ${isCompleted ? 'completed' : ''}`} />}
            </React.Fragment>
          );
        })}
      </div>

      {error && (
        <div className="error-banner">
          <AlertCircle size={16} />
          <span>{error}</span>
          <button onClick={() => setError(null)}>Dismiss</button>
        </div>
      )}

      <div className="step-content">
        {/* Step 1: Select User */}
        {currentStep === 1 && (
          <div className="step-form">
            <h2>Select User to Offboard</h2>
            <p className="step-description">Search for and select the user you want to offboard.</p>

            <div className="search-box">
              <Search size={16} />
              <input
                type="text"
                placeholder="Search by name, email, or department..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button className="clear-btn" onClick={() => setSearchQuery('')}>
                  <X size={16} />
                </button>
              )}
            </div>

            <div className="users-list">
              {filteredUsers.length === 0 ? (
                <div className="empty-users">
                  <UserMinus size={48} />
                  <p>No users found</p>
                </div>
              ) : (
                filteredUsers.map((user) => (
                  <div
                    key={user.id}
                    className={`user-option ${selectedUserId === user.id ? 'selected' : ''}`}
                    onClick={() => handleUserSelect(user.id)}
                  >
                    <div className="user-radio">
                      <input
                        type="radio"
                        name="user"
                        checked={selectedUserId === user.id}
                        onChange={() => handleUserSelect(user.id)}
                      />
                    </div>
                    <div className="user-avatar">
                      {user.photo_url ? (
                        <img src={user.photo_url} alt={`${user.firstName} ${user.lastName}`} />
                      ) : (
                        <div className="avatar-placeholder">
                          {user.firstName[0]}{user.lastName[0]}
                        </div>
                      )}
                    </div>
                    <div className="user-info">
                      <h3>{user.firstName} {user.lastName}</h3>
                      <p>{user.email}</p>
                      <div className="user-meta">
                        {user.job_title_name && <span>{user.job_title_name}</span>}
                        {user.department && <span>{user.department}</span>}
                      </div>
                    </div>
                    <ChevronRight size={16} className="chevron" />
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* Step 2: Direct Reports */}
        {currentStep === 2 && (
          <div className="step-form">
            <h2>Reassign Direct Reports</h2>
            <p className="step-description">
              {directReports.length > 0
                ? `${selectedUser?.firstName} has ${directReports.length} direct report${directReports.length > 1 ? 's' : ''}. Choose how to reassign them.`
                : `${selectedUser?.firstName} has no direct reports. You can proceed to the next step.`
              }
            </p>

            {selectedUser && (
              <div className="selected-user-card">
                <div className="user-avatar">
                  {selectedUser.photo_url ? (
                    <img src={selectedUser.photo_url} alt={`${selectedUser.firstName} ${selectedUser.lastName}`} />
                  ) : (
                    <div className="avatar-placeholder">
                      {selectedUser.firstName[0]}{selectedUser.lastName[0]}
                    </div>
                  )}
                </div>
                <div>
                  <h3>{selectedUser.firstName} {selectedUser.lastName}</h3>
                  <p>{selectedUser.email}</p>
                </div>
              </div>
            )}

            {loadingDirectReports ? (
              <div className="loading-state" style={{ padding: '40px' }}>
                <RefreshCw className="animate-spin" size={24} />
                <span>Loading direct reports...</span>
              </div>
            ) : directReports.length === 0 ? (
              <div className="empty-direct-reports">
                <UserCheck size={48} />
                <h3>No Direct Reports</h3>
                <p>This user has no one reporting to them. You can proceed to the next step.</p>
              </div>
            ) : (
              <>
                {/* Reassignment mode selection */}
                <div className="reassignment-mode">
                  <label className="radio-label">
                    <input
                      type="radio"
                      name="reassignment-mode"
                      checked={reassignment.type === 'all_to_one'}
                      onChange={() => setReassignment(prev => ({ ...prev, type: 'all_to_one' }))}
                    />
                    <div className="radio-content">
                      <span className="radio-title">Transfer all to one manager</span>
                      <span className="radio-description">Assign all direct reports to a single person</span>
                    </div>
                  </label>
                  <label className="radio-label">
                    <input
                      type="radio"
                      name="reassignment-mode"
                      checked={reassignment.type === 'individual'}
                      onChange={() => setReassignment(prev => ({ ...prev, type: 'individual' }))}
                    />
                    <div className="radio-content">
                      <span className="radio-title">Assign individually</span>
                      <span className="radio-description">Choose a different manager for each person</span>
                    </div>
                  </label>
                </div>

                {/* All to one mode */}
                {reassignment.type === 'all_to_one' && (
                  <div className="reassignment-target">
                    <label>Select new manager for all {directReports.length} direct reports:</label>
                    <div className="manager-search">
                      <Search size={16} />
                      <input
                        type="text"
                        placeholder="Search for a manager..."
                        value={managerSearchQuery}
                        onChange={(e) => setManagerSearchQuery(e.target.value)}
                      />
                    </div>
                    <div className="manager-list">
                      {users
                        .filter(u => u.id !== selectedUserId && !directReports.some(dr => dr.id === u.id))
                        .filter(u => {
                          if (!managerSearchQuery) return true;
                          const q = managerSearchQuery.toLowerCase();
                          return u.firstName.toLowerCase().includes(q) ||
                                 u.lastName.toLowerCase().includes(q) ||
                                 u.email.toLowerCase().includes(q);
                        })
                        .slice(0, 10)
                        .map(user => (
                          <div
                            key={user.id}
                            className={`manager-option ${reassignment.targetManagerId === user.id ? 'selected' : ''}`}
                            onClick={() => setReassignment(prev => ({ ...prev, targetManagerId: user.id }))}
                          >
                            <div className="user-avatar-small">
                              {user.photo_url ? (
                                <img src={user.photo_url} alt="" />
                              ) : (
                                <span>{user.firstName[0]}{user.lastName[0]}</span>
                              )}
                            </div>
                            <div className="manager-info">
                              <span className="manager-name">{user.firstName} {user.lastName}</span>
                              <span className="manager-title">{user.job_title_name || user.email}</span>
                            </div>
                            {reassignment.targetManagerId === user.id && <Check size={16} className="check-icon" />}
                          </div>
                        ))
                      }
                    </div>
                  </div>
                )}

                {/* Individual mode */}
                {reassignment.type === 'individual' && (
                  <div className="individual-assignments">
                    <label>Assign each direct report to their new manager:</label>
                    <div className="direct-reports-list">
                      {directReports.map(report => {
                        const assignedManagerId = reassignment.individualAssignments.get(report.id);
                        const assignedManager = users.find(u => u.id === assignedManagerId);
                        return (
                          <div key={report.id} className="direct-report-row">
                            <div className="direct-report-info">
                              <div className="user-avatar-small">
                                {report.photo_url ? (
                                  <img src={report.photo_url} alt="" />
                                ) : (
                                  <span>{report.firstName[0]}{report.lastName[0]}</span>
                                )}
                              </div>
                              <div>
                                <span className="report-name">{report.firstName} {report.lastName}</span>
                                <span className="report-title">{report.job_title_name || report.email}</span>
                              </div>
                            </div>
                            <div className="assignment-select">
                              <select
                                value={assignedManagerId || ''}
                                onChange={(e) => {
                                  const newMap = new Map(reassignment.individualAssignments);
                                  if (e.target.value) {
                                    newMap.set(report.id, e.target.value);
                                  } else {
                                    newMap.delete(report.id);
                                  }
                                  setReassignment(prev => ({ ...prev, individualAssignments: newMap }));
                                }}
                              >
                                <option value="">Select manager...</option>
                                {users
                                  .filter(u => u.id !== selectedUserId && u.id !== report.id)
                                  .map(u => (
                                    <option key={u.id} value={u.id}>
                                      {u.firstName} {u.lastName}
                                    </option>
                                  ))
                                }
                              </select>
                              {assignedManager && (
                                <span className="assigned-badge">
                                  <Check size={12} /> Assigned
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Summary */}
                <div className="reassignment-summary">
                  <Users size={16} />
                  <span>
                    {reassignment.type === 'all_to_one' && reassignment.targetManagerId
                      ? `All ${directReports.length} direct reports will be reassigned to ${users.find(u => u.id === reassignment.targetManagerId)?.firstName} ${users.find(u => u.id === reassignment.targetManagerId)?.lastName}`
                      : reassignment.type === 'individual'
                        ? `${reassignment.individualAssignments.size} of ${directReports.length} direct reports assigned`
                        : 'Select a manager to continue'
                    }
                  </span>
                </div>
              </>
            )}
          </div>
        )}

        {/* Step 3: Select Template */}
        {currentStep === 3 && (
          <div className="step-form">
            <h2>Select Offboarding Template</h2>
            <p className="step-description">Choose a template to define the offboarding process.</p>

            {selectedUser && (
              <div className="selected-user-card">
                <div className="user-avatar">
                  {selectedUser.photo_url ? (
                    <img src={selectedUser.photo_url} alt={`${selectedUser.firstName} ${selectedUser.lastName}`} />
                  ) : (
                    <div className="avatar-placeholder">
                      {selectedUser.firstName[0]}{selectedUser.lastName[0]}
                    </div>
                  )}
                </div>
                <div>
                  <h3>{selectedUser.firstName} {selectedUser.lastName}</h3>
                  <p>{selectedUser.email}</p>
                </div>
              </div>
            )}

            {templates.length === 0 ? (
              <div className="empty-templates">
                <FileText size={48} />
                <h3>No Templates Available</h3>
                <p>Create an offboarding template first to use the wizard.</p>
              </div>
            ) : (
              <div className="templates-list">
                {templates.map((template) => (
                  <div
                    key={template.id}
                    className={`template-option ${customization.templateId === template.id ? 'selected' : ''}`}
                    onClick={() => handleTemplateSelect(template.id)}
                  >
                    <div className="template-radio">
                      <input
                        type="radio"
                        name="template"
                        checked={customization.templateId === template.id}
                        onChange={() => handleTemplateSelect(template.id)}
                      />
                    </div>
                    <div className="template-info">
                      <div className="template-header">
                        <h3>{template.name}</h3>
                        {template.is_default && <span className="default-badge">Default</span>}
                      </div>
                      {template.description && <p>{template.description}</p>}
                      <div className="template-meta">
                        <span><HardDrive size={12} /> {driveActionLabels[template.drive_action] || template.drive_action}</span>
                        <span><Mail size={12} /> {emailActionLabels[template.email_action] || template.email_action}</span>
                        <span><Shield size={12} /> {securityActionsLabel(template)}</span>
                      </div>
                    </div>
                    <ChevronRight size={16} className="chevron" />
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Step 4: Schedule */}
        {currentStep === 4 && (
          <div className="step-form">
            <h2>Schedule Offboarding</h2>
            <p className="step-description">Configure when the offboarding should occur.</p>

            <div className="form-group">
              <label htmlFor="lastDay">User's Last Day</label>
              <input
                id="lastDay"
                type="date"
                value={customization.lastDay}
                onChange={(e) => setCustomization((prev) => ({ ...prev, lastDay: e.target.value }))}
              />
            </div>

            <div className="form-group">
              <label>When should offboarding run?</label>
              <div className="schedule-options">
                <label className="radio-label">
                  <input
                    type="radio"
                    name="schedule"
                    checked={customization.scheduleFor === 'now'}
                    onChange={() => setCustomization((prev) => ({ ...prev, scheduleFor: 'now' }))}
                  />
                  <div className="radio-content">
                    <span className="radio-title">Execute immediately</span>
                    <span className="radio-description">Start the offboarding process right now</span>
                  </div>
                </label>
                <label className="radio-label">
                  <input
                    type="radio"
                    name="schedule"
                    checked={customization.scheduleFor === 'last_day'}
                    onChange={() => setCustomization((prev) => ({ ...prev, scheduleFor: 'last_day' }))}
                  />
                  <div className="radio-content">
                    <span className="radio-title">Execute on last day</span>
                    <span className="radio-description">Run on {formatDateOnly(customization.lastDay)}</span>
                  </div>
                </label>
                <label className="radio-label">
                  <input
                    type="radio"
                    name="schedule"
                    checked={customization.scheduleFor === 'custom'}
                    onChange={() => setCustomization((prev) => ({ ...prev, scheduleFor: 'custom' }))}
                  />
                  <div className="radio-content">
                    <span className="radio-title">Custom date</span>
                    <span className="radio-description">Choose a specific date and time</span>
                  </div>
                </label>
              </div>
              {customization.scheduleFor === 'custom' && (
                <div className="form-group" style={{ marginTop: '12px' }}>
                  <input
                    type="date"
                    value={customization.customScheduleDate}
                    onChange={(e) => setCustomization((prev) => ({ ...prev, customScheduleDate: e.target.value }))}
                  />
                </div>
              )}
            </div>

            <div className="form-group">
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={customization.notifyManager}
                  onChange={(e) => setCustomization((prev) => ({ ...prev, notifyManager: e.target.checked }))}
                />
                <span>Notify user's manager <em className="form-hint">(not sent yet: Helios does not email from offboarding; tell them yourself)</em></span>
              </label>
            </div>

            <div className="form-group">
              <label htmlFor="customMessage">Additional notes (optional)</label>
              <textarea
                id="customMessage"
                value={customization.customMessage}
                onChange={(e) => setCustomization((prev) => ({ ...prev, customMessage: e.target.value }))}
                placeholder="Add any special instructions or notes..."
                rows={3}
              />
            </div>
          </div>
        )}

        {/* Step 5: Confirm */}
        {currentStep === 5 && (
          <div className="step-form">
            <h2>Confirm Offboarding</h2>
            <p className="step-description">Review the details and confirm to start the offboarding process.</p>

            <div className="warning-banner">
              <AlertTriangle size={20} />
              <div>
                <strong>This action cannot be undone</strong>
                <p>Once confirmed, the offboarding process will begin and the user's access will be revoked according to the selected template.</p>
              </div>
            </div>

            <div className="confirmation-summary">
              <div className="summary-card">
                <div className="summary-header danger">
                  <UserMinus size={24} />
                  <div>
                    <h3>{selectedUser?.firstName} {selectedUser?.lastName}</h3>
                    <p>{selectedUser?.email}</p>
                  </div>
                </div>

                <div className="summary-details">
                  {directReports.length > 0 && (
                    <div className="summary-row highlight">
                      <span className="label">Direct Reports</span>
                      <span className="value">
                        {directReports.length} will be reassigned
                        {reassignment.type === 'all_to_one' && reassignment.targetManagerId && (
                          <> to {users.find(u => u.id === reassignment.targetManagerId)?.firstName} {users.find(u => u.id === reassignment.targetManagerId)?.lastName}</>
                        )}
                      </span>
                    </div>
                  )}
                  <div className="summary-row">
                    <span className="label">Template</span>
                    <span className="value">{selectedTemplate?.name}</span>
                  </div>
                  <div className="summary-row">
                    <span className="label">Last Day</span>
                    <span className="value">{formatDateOnly(customization.lastDay)}</span>
                  </div>
                  <div className="summary-row">
                    <span className="label">Schedule</span>
                    <span className="value">
                      {customization.scheduleFor === 'now'
                        ? 'Execute immediately'
                        : customization.scheduleFor === 'last_day'
                          ? `On ${formatDateOnly(customization.lastDay)}`
                          : `On ${new Date(customization.customScheduleDate).toLocaleDateString()}`
                      }
                    </span>
                  </div>
                  <div className="summary-row">
                    <span className="label">Drive Files</span>
                    <span className="value">{driveActionLabels[selectedTemplate?.drive_action || ''] || selectedTemplate?.drive_action}</span>
                  </div>
                  <div className="summary-row">
                    <span className="label">Email</span>
                    <span className="value">{emailActionLabels[selectedTemplate?.email_action || ''] || selectedTemplate?.email_action}</span>
                  </div>
                  <div className="summary-row">
                    <span className="label">Account</span>
                    <span className="value">{accountActionLabels[selectedTemplate?.account_action || ''] || selectedTemplate?.account_action}</span>
                  </div>
                  {selectedTemplate && templateSteps(selectedTemplate).map(([label, value]) => (
                    <div className="summary-row" key={label}>
                      <span className="label">{label}</span>
                      <span className="value">{value}</span>
                    </div>
                  ))}
                  <div className="summary-row">
                    <span className="label">Notify Manager</span>
                    <span className="value">Not sent: Helios does not email from offboarding yet</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="step-footer">
        {currentStep > 1 && (
          <button className="btn-secondary" onClick={handleBack} disabled={submitting}>
            <ArrowLeft size={16} />
            Back
          </button>
        )}
        <div className="footer-spacer" />
        {currentStep < 5 ? (
          <button className="btn-primary" onClick={handleNext}>
            Next
            <ArrowRight size={16} />
          </button>
        ) : (
          <button
            className="btn-danger"
            onClick={handleSubmit}
            disabled={submitting}
          >
            {submitting ? (
              <>
                <RefreshCw className="animate-spin" size={16} />
                Processing...
              </>
            ) : (
              <>
                <UserMinus size={16} />
                Confirm Offboarding
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
};

export default UserOffboarding;

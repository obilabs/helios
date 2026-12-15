import { ACCOUNT_PURPOSE_OPTIONS, accountPurposeLabel } from '../config/accountPurpose';
import { useState, useEffect } from 'react';
import type { ReactNode } from 'react';
import { useTabPersistence } from '../hooks/useTabPersistence';
import { ClipboardList, Users, BarChart3, Settings, Trash2, CheckCircle, AlertTriangle, FileText, PenTool, Link2, Lock, Mail, Forward, UserPlus, X, Loader2, ShieldCheck, AppWindow, Fingerprint, Info } from 'lucide-react';
import { UserSignatureStatus } from './signatures';
import { useToast } from '../contexts/ToastContext';
import { authFetch } from '../config/api';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { GoogleDeleteChoice } from './GoogleDeleteChoice';
import { useDeletionDefault } from '../hooks/queries/useUsers';
import type { GoogleDeleteAction } from '../hooks/queries/useUsers';
import './UserSlideOut.css';
import { useMicrosoftConnected } from '../hooks/useMicrosoftConnected';
import { googleSetupSecondsLeft, GOOGLE_SETUP_REASON } from '../lib/googleSetup';
import { changedProfileFields, managerDisplay, managerLabel, managerOptions } from '../lib/personProfile';
import type { ManagerLookup, ManagerRecord } from '../lib/personProfile';
import { restoreNotice } from '../lib/restoreNotice';
import { errorText } from '../lib/errorText';
import { usePermissions } from '../contexts/PermissionsContext';
import { BUILT_IN_ROLES, highestRole } from '../lib/userRoles';

interface User {
  id: string;
  /** What the account is for: person, shared_mailbox, service, resource. */
  accountPurpose?: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  /** The account's role names (lib/userRoles.ts). */
  roleNames?: string[] | null;
  isActive: boolean;
  platforms: string[];
  lastLogin?: string;
  jobTitle?: string;
  department?: string;
  organizationalUnit?: string;
  location?: string;
  mobilePhone?: string;
  workPhone?: string;
  avatarUrl?: string;
  googleWorkspaceId?: string;
  microsoft365Id?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  /** The person's manager, under the name the API returns and accepts. */
  reportingManagerId?: string;
  /** Changes to this new Google account are paused until this time (this browser's clock). */
  googleSetupUntil?: number;
}

interface UserSlideOutProps {
  user: User;
  organizationId: string;
  onClose: () => void;
  onUserUpdated?: () => void;
}

type TabType = 'overview' | 'groups' | 'email' | 'signature' | 'security' | 'platforms' | 'activity' | 'settings' | 'danger';

interface EmailDelegate {
  delegateEmail: string;
  verificationStatus?: string;
}

interface ForwardingSettings {
  enabled: boolean;
  emailAddress?: string;
  disposition?: 'leaveInInbox' | 'archive' | 'trash' | 'markRead';
}

export function UserSlideOut({ user, organizationId, onClose, onUserUpdated }: UserSlideOutProps) {
  const microsoftConnected = useMicrosoftConnected();
  const [activeTab, setActiveTab] = useTabPersistence<TabType>('helios_user_slideout_tab', 'overview');
  // A new Google account refuses changes for a few seconds: pause them here too.
  const [setupNow, setSetupNow] = useState(() => Date.now());
  const setupLeft = googleSetupSecondsLeft(user.googleSetupUntil, setupNow);
  useEffect(() => {
    if (setupLeft <= 0) return;
    const t = setTimeout(() => setSetupNow(Date.now()), 1000);
    return () => clearTimeout(t);
  }, [setupLeft, setupNow]);
  const setupPaused = setupLeft > 0;
  const [loading, setLoading] = useState(false);
  const [groups, setGroups] = useState<any[]>([]);
  const [activityLog, setActivityLog] = useState<any[]>([]);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const deletionDefault = useDeletionDefault();
  const [googleAction, setGoogleAction] = useState<GoogleDeleteAction>(deletionDefault);
  useEffect(() => { setGoogleAction(deletionDefault); }, [deletionDefault]);
  // Preselect the organization's saved default (Advanced settings), which nothing read before.
  useEffect(() => {
    authFetch('/api/v1/organization/sync-settings')
      .then((r) => r.json())
      .then((d) => { if (d?.success && ['keep', 'suspend', 'delete'].includes(d.data?.deletionDefault)) setGoogleAction(d.data.deletionDefault); })
      .catch(() => undefined);
  }, []);
  const [isEditing, setIsEditing] = useState(false);
  const [editedUser, setEditedUser] = useState<User>(user);
  const [isSaving, setIsSaving] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const [isCreatingInGoogle, setIsCreatingInGoogle] = useState(false);
  const { showSuccess, showError, showWarning } = useToast();
  // The screens offer only what the session's permissions allow; the server
  // also applies the target rule (owners and admins) to every change.
  const { can, roleNames: sessionRoles } = usePermissions();
  const currentRole = highestRole(user.roleNames);
  const [roleSaving, setRoleSaving] = useState(false);
  const changeRole = async (role: string) => {
    if (role === currentRole) return;
    setRoleSaving(true);
    try {
      const response = await authFetch(`/api/v1/organization/users/${user.id}/role`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(errorText(data.error, 'The role was not changed'));
      showSuccess('Role changed');
      onUserUpdated?.();
    } catch (e: any) {
      showError(e.message);
    } finally {
      setRoleSaving(false);
    }
  };

  // Dropdown data for edit mode
  const [availableManagers, setAvailableManagers] = useState<any[]>([]);
  // The stored manager's own record, for the name shown on the overview.
  const [manager, setManager] = useState<ManagerRecord | null>(null);
  const [managerLookup, setManagerLookup] = useState<ManagerLookup>('loading');
  const [availableGroups, setAvailableGroups] = useState<any[]>([]);

  // Confirmation dialog state
  const [statusChangeConfirm, setStatusChangeConfirm] = useState<string | null>(null);
  const [showCreateInGoogleConfirm, setShowCreateInGoogleConfirm] = useState(false);
  const [showRestoreConfirm, setShowRestoreConfirm] = useState(false);
  const [groupToRemove, setGroupToRemove] = useState<string | null>(null);
  const [availableOrgUnits, setAvailableOrgUnits] = useState<any[]>([]);
  const [availableDepartments, setAvailableDepartments] = useState<any[]>([]);
  const [showAddGroupModal, setShowAddGroupModal] = useState(false);
  const [selectedNewGroupIds, setSelectedNewGroupIds] = useState<string[]>([]);

  // Email settings state
  const [emailDelegates, setEmailDelegates] = useState<EmailDelegate[]>([]);
  const [forwardingSettings, setForwardingSettings] = useState<ForwardingSettings | null>(null);
  const [emailLoading, setEmailLoading] = useState(false);
  const [newDelegateEmail, setNewDelegateEmail] = useState('');
  const [delegateCandidates, setDelegateCandidates] = useState<Array<{ id: string; email: string; name: string }>>([]);
  const [delegateToRemove, setDelegateToRemove] = useState<string | null>(null);
  // Google Workspace licence (Settings tab)
  const [gLicenses, setGLicenses] = useState<Array<{ productId: string; skuId: string; skuName: string }> | null>(null);
  const [gInventory, setGInventory] = useState<Array<{ skuId: string; displayName: string }>>([]);
  const [gSkuChoice, setGSkuChoice] = useState('');
  const [gBusy, setGBusy] = useState(false);
  const [gLicenseError, setGLicenseError] = useState<string | null>(null);
  const [gLicenseToRemove, setGLicenseToRemove] = useState<{ productId: string; skuId: string; skuName: string } | null>(null);

  const fetchGoogleLicense = async () => {
    if (!user.googleWorkspaceId) return;
    setGLicenseError(null);
    try {
      const [mine, inv] = await Promise.all([
        authFetch(`/api/v1/organization/users/${user.id}/google-license`),
        authFetch(`/api/v1/organization/licenses`),
      ]);
      const mineData = await mine.json().catch(() => ({}));
      if (!mine.ok || !mineData.success) {
        setGLicenseError(errorText(mineData.error, 'Could not read the licence from Google'));
        setGLicenses([]);
      } else {
        setGLicenses(mineData.data?.licenses || []);
      }
      const invData = await inv.json().catch(() => ({}));
      const inventory = invData?.data?.licenses || invData?.licenses || (Array.isArray(invData?.data) ? invData.data : []);
      const google = inventory.filter((l: any) => l.provider === 'google');
      setGInventory(google.map((l: any) => ({ skuId: l.skuId, displayName: l.displayName })));
    } catch (e: any) {
      setGLicenseError(e?.message || 'Could not read the licence');
    }
  };

  const applyGoogleLicense = async () => {
    if (!gSkuChoice) return;
    setGBusy(true);
    try {
      const response = await authFetch(`/api/v1/organization/users/${user.id}/google-license`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skuId: gSkuChoice }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(errorText(data.error, 'Failed to change the licence'));
      showSuccess(data.data?.action === 'unchanged' ? 'Licence already assigned' : 'Google licence updated');
      setGSkuChoice('');
      fetchGoogleLicense();
      onUserUpdated?.();
    } catch (e: any) {
      showError(e.message);
    } finally {
      setGBusy(false);
    }
  };

  const removeGoogleLicense = async (lic: { productId: string; skuId: string }) => {
    setGBusy(true);
    try {
      const response = await authFetch(
        `/api/v1/organization/users/${user.id}/google-license?skuId=${encodeURIComponent(lic.skuId)}&productId=${encodeURIComponent(lic.productId)}`,
        { method: 'DELETE' }
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) throw new Error(errorText(data.error, 'Failed to remove the licence'));
      showSuccess('Google licence removed');
      fetchGoogleLicense();
      onUserUpdated?.();
    } catch (e: any) {
      showError(e.message);
    } finally {
      setGBusy(false);
    }
  };
  const [addingDelegate, setAddingDelegate] = useState(false);
  const [removingDelegate, setRemovingDelegate] = useState<string | null>(null);
  const [showForwardingModal, setShowForwardingModal] = useState(false);
  const [newForwardingEmail, setNewForwardingEmail] = useState('');
  const [forwardingDisposition, setForwardingDisposition] = useState<'leaveInInbox' | 'archive' | 'trash' | 'markRead'>('leaveInInbox');
  const [savingForwarding, setSavingForwarding] = useState(false);

  // Initial password reveal state
  const [initialPassword, setInitialPassword] = useState<{ password: string; createdAt: string } | null>(null);
  const [initialPasswordLoading, setInitialPasswordLoading] = useState(false);
  const [initialPasswordClearing, setInitialPasswordClearing] = useState(false);
  const [initialPasswordError, setInitialPasswordError] = useState<string | null>(null);

  // Security tab state - Unified 2FA format
  interface UserSecurityData {
    twoFactor: {
      helios: { isEnrolled: boolean; updatedAt?: string } | null;
      google: { isEnrolled: boolean; isEnforced?: boolean; updatedAt?: string } | null;
      anyEnrolled: boolean;
      allEnrolled: boolean;
    };
    passkeys: {
      count: number;
      devices: Array<{
        id: string;
        name: string | null;
        createdAt: string;
      }>;
    } | null;
    connectedApps: Array<{
      id: string;
      clientId: string;
      displayName: string | null;
      scopes: string[];
      nativeApp: boolean;
      lastTimeUsed: string | null;
    }>;
  }
  const [securityData, setSecurityData] = useState<UserSecurityData | null>(null);
  const [securityLoading, setSecurityLoading] = useState(false);
  const [revokingToken, setRevokingToken] = useState<string | null>(null);

  // Helper function to normalize department name (strip OU path prefixes)
  const normalizeDepartmentName = (department: string | undefined | null): string => {
    if (!department) return '-';
    // If it's an OU path like "/Staff/Sales" or "/Marketing", extract just the last part
    if (department.startsWith('/')) {
      const parts = department.split('/').filter(Boolean);
      return parts[parts.length - 1] || department;
    }
    return department;
  };

  useEffect(() => {
    // Fetch additional data based on active tab
    if (activeTab === 'groups') {
      fetchUserGroups();
    } else if (activeTab === 'activity') {
      fetchActivityLog();
    } else if (activeTab === 'email') {
      fetchEmailSettings();
    } else if (activeTab === 'security') {
      fetchSecurityData();
    } else if (activeTab === 'settings') {
      fetchGoogleLicense();
    }
  }, [activeTab, user.id]);

  useEffect(() => {
    const managerId = user.reportingManagerId;
    if (!managerId) {
      setManager(null);
      return;
    }
    let current = true;
    setManagerLookup('loading');
    authFetch(`/api/v1/organization/users/${managerId}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((body) => {
        if (!current) return;
        if (body?.success && body.data?.id) {
          setManager(body.data);
          setManagerLookup('loaded');
        } else {
          setManagerLookup('failed');
        }
      })
      .catch(() => {
        if (current) setManagerLookup('failed');
      });
    return () => {
      current = false;
    };
  }, [user.reportingManagerId]);

  // Fetch dropdown data when entering edit mode
  useEffect(() => {
    if (isEditing) {
      fetchDropdownData();
    }
  }, [isEditing]);

  const fetchDropdownData = async () => {
    // Fetch available managers (all active users)
    try {
      const managersResponse = await authFetch(`/api/v1/organization/users?userType=staff&purpose=person&limit=200`);
      if (managersResponse.ok) {
        const managersData = await managersResponse.json();
        setAvailableManagers(managersData.data || []);
      }
    } catch (error) {
      console.error('Error fetching managers:', error);
    }

    // Groups are now fetched when needed in the Groups tab

    // Fetch organizational units from Google Workspace
    try {
      const orgUnitsResponse = await authFetch(`/api/v1/google-workspace/org-units/${organizationId}`);
      if (orgUnitsResponse.ok) {
        const orgUnitsData = await orgUnitsResponse.json();
        // The service wraps the list: { success, data: { orgUnits: [...] } }.
        const list = Array.isArray(orgUnitsData?.data)
          ? orgUnitsData.data
          : orgUnitsData?.data?.orgUnits;
        setAvailableOrgUnits(Array.isArray(list) ? list : []);
      }
    } catch (error) {
      console.error('Error fetching org units:', error);
    }

    // Fetch available departments
    try {
      const deptResponse = await authFetch(`/api/v1/organization/departments`);
      if (deptResponse.ok) {
        const deptData = await deptResponse.json();
        setAvailableDepartments(Array.isArray(deptData?.data) ? deptData.data : []);
      }
    } catch (error) {
      console.error('Error fetching departments:', error);
    }
  };

  const fetchUserGroups = async () => {
    setLoading(true);
    try {
      const response = await authFetch(`/api/v1/organization/users/${user.id}/groups`);
      if (response.ok) {
        const data = await response.json();
        setGroups(data.data || []);
      }
    } catch (error) {
      console.error('Error fetching groups:', error);
    } finally {
      setLoading(false);
    }
  };

  const fetchActivityLog = async () => {
    setLoading(true);
    try {
      const response = await authFetch(`/api/v1/organization/users/${user.id}/activity`);
      if (response.ok) {
        const data = await response.json();
        setActivityLog(data.data || []);
      }
    } catch (error) {
      console.error('Error fetching activity:', error);
    } finally {
      setLoading(false);
    }
  };

  // Email Settings Functions
  const fetchEmailSettings = async () => {
    if (!user.googleWorkspaceId) return;

    setEmailLoading(true);
    try {
      // Typed backend route (organization.routes: GET users/:id/email-settings).
      // Until 2026-09-07 this tab called a `/google-workspace/relay?path=` URL
      // that never existed, so every action here 404'd.
      const response = await authFetch(`/api/v1/organization/users/${user.id}/email-settings`);
      if (response.ok) {
        const data = await response.json();
        if (data.success && data.data) {
          setEmailDelegates(
            (data.data.delegates || []).map((d: any) => ({
              delegateEmail: d.email || d.delegateEmail,
              verificationStatus: d.verificationStatus,
            }))
          );
          setForwardingSettings(data.data.forwarding || null);
        }
      } else {
        const err = await response.json().catch(() => ({}));
        showError(errorText(err.error, 'Failed to load email settings'));
      }

      // Staff list for the delegate picker (delegates must be in the same
      // Google Workspace; picking from a list is the house rule).
      const staffResponse = await authFetch(`/api/v1/organization/users?userType=staff&platform=google_workspace&limit=200`);
      if (staffResponse.ok) {
        const staff = await staffResponse.json();
        setDelegateCandidates(
          (staff.data || [])
            .filter((u: any) => u.id !== user.id && u.email && u.googleWorkspaceId)
            .map((u: any) => ({ id: u.id, email: u.email, name: `${u.firstName || ''} ${u.lastName || ''}`.trim() }))
        );
      }
    } catch (error) {
      console.error('Error fetching email settings:', error);
    } finally {
      setEmailLoading(false);
    }
  };

  const fetchSecurityData = async () => {
    setSecurityLoading(true);
    try {
      const response = await authFetch(
        `/api/v1/organization/security/users/${encodeURIComponent(user.email)}/security`
      );
      if (response.ok) {
        const data = await response.json();
        if (data.success) {
          setSecurityData(data.data);
        }
      }
    } catch (error) {
      console.error('Error fetching security data:', error);
    } finally {
      setSecurityLoading(false);
    }
  };

  const handleRevokeToken = async (clientId: string, displayName: string | null) => {
    setRevokingToken(clientId);
    try {
      const response = await authFetch(
        `/api/v1/organization/security/users/${encodeURIComponent(user.email)}/oauth-tokens/${encodeURIComponent(clientId)}`,
        { method: 'DELETE' }
      );

      if (response.ok) {
        showSuccess(`Revoked access for ${displayName || 'app'}`);
        fetchSecurityData(); // Refresh the list
      } else {
        const errorData = await response.json();
        showError(errorData.error?.message || errorData.message || 'Failed to revoke token');
      }
    } catch (error: any) {
      showError(error.message || 'Failed to revoke token');
    } finally {
      setRevokingToken(null);
    }
  };

  /** POST the typed email-settings payload and surface per-item failures. */
  const postEmailSettings = async (payload: Record<string, unknown>) => {
    const response = await authFetch(`/api/v1/organization/users/${user.id}/email-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) {
      throw new Error(errorText(data.error, 'Request failed'));
    }
    return (data.data?.results || {}) as {
      forwarding?: { success: boolean; error?: string };
      vacation?: { success: boolean; error?: string };
      delegatesAdded?: Array<{ email: string; success: boolean; error?: string }>;
      delegatesRemoved?: Array<{ email: string; success: boolean; error?: string }>;
    };
  };

  const handleAddDelegate = async () => {
    const delegate = newDelegateEmail.trim();
    if (!delegate) return;

    setAddingDelegate(true);
    try {
      const results = await postEmailSettings({ addDelegates: [delegate] });
      const outcome = results.delegatesAdded?.[0];
      if (outcome && !outcome.success) {
        throw new Error(errorText(outcome.error, 'Google rejected the delegate'));
      }
      showSuccess(`Added ${delegate} as delegate`);
      setNewDelegateEmail('');
      fetchEmailSettings();
    } catch (error: any) {
      showError(error.message || 'Failed to add delegate');
    } finally {
      setAddingDelegate(false);
    }
  };

  const handleRemoveDelegate = async (delegateEmail: string) => {
    setRemovingDelegate(delegateEmail);
    try {
      const results = await postEmailSettings({ removeDelegates: [delegateEmail] });
      const outcome = results.delegatesRemoved?.[0];
      if (outcome && !outcome.success) {
        throw new Error(errorText(outcome.error, 'Google rejected the removal'));
      }
      showSuccess(`Removed ${delegateEmail} as delegate`);
      fetchEmailSettings();
    } catch (error: any) {
      showError(error.message || 'Failed to remove delegate');
    } finally {
      setRemovingDelegate(null);
    }
  };

  const handleSetForwarding = async () => {
    const target = newForwardingEmail.trim();
    if (!target) {
      showError('Please enter a forwarding email address');
      return;
    }

    setSavingForwarding(true);
    try {
      const results = await postEmailSettings({
        forwarding: { enabled: true, forwardTo: target, disposition: forwardingDisposition },
      });
      if (results.forwarding && !results.forwarding.success) {
        throw new Error(errorText(results.forwarding.error, 'Google rejected the forwarding change'));
      }
      showSuccess(`Forwarding enabled to ${target}`);
      setShowForwardingModal(false);
      setNewForwardingEmail('');
      fetchEmailSettings();
    } catch (error: any) {
      showError(error.message || 'Failed to set forwarding');
    } finally {
      setSavingForwarding(false);
    }
  };

  const handleDisableForwarding = async () => {
    setSavingForwarding(true);
    try {
      const results = await postEmailSettings({ forwarding: { enabled: false } });
      if (results.forwarding && !results.forwarding.success) {
        throw new Error(errorText(results.forwarding.error, 'Google rejected the change'));
      }
      showSuccess('Forwarding disabled');
      fetchEmailSettings();
    } catch (error: any) {
      showError(error.message || 'Failed to disable forwarding');
    } finally {
      setSavingForwarding(false);
    }
  };

  const handleSaveUser = async () => {
    setIsSaving(true);
    try {
      const response = await authFetch(
        `/api/v1/organization/users/${user.id}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json'
          },
          // Send only what the admin changed. Sending every field from Helios's copy
          // meant any save pushed Helios's values back over newer ones in Google:
          // proven 2026-09-11, a phone edit reverted a job title changed in the
          // Google Admin console.
          body: JSON.stringify(changedProfileFields(user, editedUser))
        }
      );

      if (response.ok) {
        const saved = await response.json().catch(() => ({}));
        // A platform refusal comes back as a warning; show it as one, not as success.
        if (saved?.data?.warnings?.length) showError(saved.message);
        else showSuccess(saved?.message || 'User updated successfully');
        setIsEditing(false);
        onUserUpdated?.();
      } else {
        const data = await response.json();
        showError(errorText(data.error, 'Failed to update user'));
      }
    } catch (error: any) {
      showError(error.message || 'Failed to update user');
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancelEdit = () => {
    setEditedUser(user);
    setIsEditing(false);
  };

  const handleStatusChange = (newStatus: string) => {
    setStatusChangeConfirm(newStatus);
  };

  const confirmStatusChange = async () => {
    if (!statusChangeConfirm) return;
    const newStatus = statusChangeConfirm;
    setStatusChangeConfirm(null);

    try {
      const send = (unblock: boolean) => authFetch(
        `/api/v1/organization/users/${user.id}/status`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(unblock ? { status: newStatus, unblock: true } : { status: newStatus })
        }
      );

      let response = await send(false);
      // A blocked account is made active only by an explicit unblock.
      if (response.status === 409) {
        const refusal = await response.clone().json().catch(() => ({}));
        if (refusal?.code === 'account_blocked'
            && window.confirm('This account is blocked. Unblock it and make it active?')) {
          response = await send(true);
        }
      }

      if (response.ok) {
        showSuccess('User status updated successfully');
        onUserUpdated?.();
      } else {
        const data = await response.json();
        showError(errorText(data.error, 'Failed to update status'));
      }
    } catch (error: any) {
      showError(error.message || 'Failed to update status');
    }
  };

  const handleResetPassword = async () => {
    setResetLoading(true);
    try {
      const response = await authFetch(
        `/api/v1/organization/users/${user.id}/reset-password`,
        {
          method: 'POST'
        }
      );

      const data = await response.json().catch(() => ({}));
      if (response.ok && data.success && data.data?.emailState === 'queued') {
        // Not sent yet: the outgoing queue keeps trying (Settings > Email).
        showWarning(data.message || 'The reset link has not been sent yet.');
      } else if (response.ok && data.success) {
        showSuccess(data.message || 'Reset link sent');
      } else {
        showError(errorText(data.error, 'The reset link could not be sent'));
      }
    } catch (error: any) {
      showError(error.message || 'Network error');
    } finally {
      setResetLoading(false);
    }
  };

  const handleRevealInitialPassword = async () => {
    setInitialPasswordLoading(true);
    setInitialPasswordError(null);
    try {
      const response = await authFetch(`/api/v1/initial-passwords/${encodeURIComponent(user.email)}`);
      if (response.ok) {
        const data = await response.json();
        if (data.success && data.data) {
          setInitialPassword({
            password: data.data.password,
            createdAt: data.data.createdAt
          });
        } else {
          setInitialPasswordError('No initial password found');
        }
      } else {
        const data = await response.json();
        setInitialPasswordError(errorText(data.error, 'No initial password stored for this user'));
      }
    } catch (error: any) {
      setInitialPasswordError('Failed to retrieve initial password');
    } finally {
      setInitialPasswordLoading(false);
    }
  };

  const handleClearInitialPassword = async () => {
    setInitialPasswordClearing(true);
    try {
      const response = await authFetch(`/api/v1/initial-passwords/${encodeURIComponent(user.email)}`, {
        method: 'DELETE'
      });
      if (response.ok) {
        setInitialPassword(null);
        showSuccess('Initial password cleared');
      } else {
        showError('Failed to clear initial password');
      }
    } catch (error: any) {
      showError('Failed to clear initial password');
    } finally {
      setInitialPasswordClearing(false);
    }
  };

  const handleDeleteUser = async () => {
    setShowDeleteModal(true);
  };

  const handleCreateInGoogle = () => {
    setShowCreateInGoogleConfirm(true);
  };

  const confirmCreateInGoogle = async () => {
    setShowCreateInGoogleConfirm(false);
    setIsCreatingInGoogle(true);
    try {
      const response = await authFetch(
        `/api/v1/google-workspace/users`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            heliosUserId: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
            jobTitle: user.jobTitle,
            department: user.department,
            orgUnitPath: user.organizationalUnit || '/'
          })
        }
      );

      const data = await response.json();

      if (response.ok && data.success) {
        showSuccess('User created in Google Workspace successfully');
        onUserUpdated?.();
      } else {
        showError(errorText(data.error, 'Failed to create user in Google Workspace'));
      }
    } catch (error: any) {
      showError(error.message || 'Failed to create user in Google Workspace');
    } finally {
      setIsCreatingInGoogle(false);
    }
  };

  const confirmDelete = async () => {
    try {
      const response = await authFetch(
        `/api/v1/organization/users/${user.id}`,
        {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            googleAction: user.googleWorkspaceId ? googleAction : undefined
          })
        }
      );

      if (response.ok) {
        const data = await response.json();
        showSuccess(data.message || 'User deleted successfully');
        setShowDeleteModal(false);
        onUserUpdated?.();
        onClose();
      } else {
        const data = await response.json();
        showError(errorText(data.error, 'Failed to delete user'));
      }
    } catch (error: any) {
      showError(error.message || 'Failed to delete user');
    }
  };

  const handleRestoreUser = () => {
    setShowRestoreConfirm(true);
  };

  const confirmRestoreUser = async () => {
    setShowRestoreConfirm(false);

    try {
      const response = await authFetch(
        `/api/v1/organization/users/${user.id}/restore`,
        {
          method: 'PATCH'
        }
      );

      if (response.ok) {
        const restored = await response.json().catch(() => null);
        showSuccess(restoreNotice(user.email, restored) ?? 'User restored successfully');
        onUserUpdated?.();
        onClose();
      } else {
        const data = await response.json();
        showError(errorText(data.error, 'Failed to restore user'));
      }
    } catch (error: any) {
      showError(error.message || 'Failed to restore user');
    }
  };

  const handleAddToGroups = async () => {
    if (selectedNewGroupIds.length === 0) {
      showError('Please select at least one group');
      return;
    }

    try {
      const errors: string[] = [];
      let successCount = 0;

      // Add user to each selected group
      for (const groupId of selectedNewGroupIds) {
        try {
          const response = await authFetch(
            `/api/v1/organization/access-groups/${groupId}/members`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({
                userId: user.id,
                memberType: 'member'
              })
            }
          );

          if (response.ok) {
            successCount++;
          } else {
            const data = await response.json();
            const groupName = availableGroups.find(g => g.id === groupId)?.name || groupId;
            errors.push(`${groupName}: ${errorText(data.error, 'Failed')}`);
          }
        } catch (error: any) {
          const groupName = availableGroups.find(g => g.id === groupId)?.name || groupId;
          errors.push(`${groupName}: ${error.message}`);
        }
      }

      // Refresh groups list
      await fetchUserGroups();

      // Show results
      if (successCount > 0 && errors.length === 0) {
        // All successful
        showSuccess(`Added to ${successCount} group(s)`);
        setShowAddGroupModal(false);
        setSelectedNewGroupIds([]);
      } else if (successCount > 0 && errors.length > 0) {
        // Partial success
        showError(`Added to ${successCount} group(s), but some failed: ${errors.join(', ')}`);
        setShowAddGroupModal(false);
        setSelectedNewGroupIds([]);
      } else {
        // All failed
        showError(`Failed to add to groups: ${errors.join(', ')}`);
      }
    } catch (error: any) {
      showError(error.message || 'Failed to add to groups');
    }
  };

  const handleRemoveFromGroup = (groupId: string) => {
    setGroupToRemove(groupId);
  };

  const confirmRemoveFromGroup = async () => {
    if (!groupToRemove) return;

    try {
      const response = await authFetch(
        `/api/v1/organization/access-groups/${groupToRemove}/members/${user.id}`,
        {
          method: 'DELETE'
        }
      );

      if (response.ok) {
        showSuccess('User removed from group');
        // Refresh groups list
        await fetchUserGroups();
      } else {
        const data = await response.json();
        showError(errorText(data.error, 'Failed to remove user from group'));
      }
    } catch (error: any) {
      showError(error.message || 'Failed to remove user from group');
    } finally {
      setGroupToRemove(null);
    }
  };


  const getStatusBadgeClass = (status?: string) => {
    if (status === 'active') return 'status-badge-active';
    if (status === 'pending') return 'status-badge-pending';
    if (status === 'deleted') return 'status-badge-deleted';
    return 'status-badge-active';
  };

  const tabs: { id: TabType; label: string; icon: ReactNode }[] = [
    { id: 'overview', label: 'Overview', icon: <ClipboardList size={16} /> },
    { id: 'groups', label: 'Groups', icon: <Users size={16} /> },
    { id: 'email', label: 'Email', icon: <Mail size={16} /> },
    { id: 'signature', label: 'Signature', icon: <PenTool size={16} /> },
    { id: 'security', label: 'Security', icon: <ShieldCheck size={16} /> },
    { id: 'platforms', label: 'Connections', icon: <Link2 size={16} /> },
    { id: 'activity', label: 'Activity', icon: <BarChart3 size={16} /> },
    { id: 'settings', label: 'Settings', icon: <Settings size={16} /> },
    ...(can('people:delete') ? [{ id: 'danger' as TabType, label: 'Danger Zone', icon: <Trash2 size={16} /> }] : []),
  ];

  return (
    <div className="slideout-overlay" onClick={onClose}>
      <div className="slideout-panel user-slideout" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="slideout-header">
          <div className="slideout-user-info">
            <div className="slideout-avatar">
              {user.avatarUrl ? (
                <img src={user.avatarUrl} alt={`${user.firstName} ${user.lastName}`} />
              ) : (
                <span>{user.firstName[0]}{user.lastName[0]}</span>
              )}
            </div>
            <div>
              <h2>{user.firstName} {user.lastName}</h2>
              <p className="slideout-email">{user.email}</p>
              <span className={`status-badge ${getStatusBadgeClass(user.status)}`}>
                {user.status || 'active'}
              </span>
            </div>
          </div>
          <button className="slideout-close" onClick={onClose} title="Close">
            ✕
          </button>
        </div>

        {/* Tabs */}
        <div className="slideout-tabs user-slideout-tabs">
          {tabs.map(tab => (
            <button
              key={tab.id}
              className={`slideout-tab ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span className="tab-icon">{tab.icon}</span>
              <span className="tab-label">{tab.label}</span>
            </button>
          ))}
        </div>

        {/* Content */}
        <div className="slideout-content">
          {loading && <div className="loading-spinner">Loading...</div>}

          {!loading && activeTab === 'overview' && (
            <div className="tab-content">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <h3>User Information</h3>
                {!can('people:write') ? null : !isEditing ? (
                  <button
                    onClick={() => setIsEditing(true)}
                    style={{
                      padding: '6px 12px',
                      backgroundColor: 'var(--theme-primary)',
                      color: 'white',
                      border: 'none',
                      borderRadius: '4px',
                      cursor: 'pointer'
                    }}
                  >
                    Edit User
                  </button>
                ) : (
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                      onClick={handleSaveUser}
                      disabled={isSaving}
                      style={{
                        padding: '6px 12px',
                        backgroundColor: '#10b981',
                        color: 'white',
                        border: 'none',
                        borderRadius: '4px',
                        cursor: isSaving ? 'not-allowed' : 'pointer',
                        opacity: isSaving ? 0.5 : 1
                      }}
                    >
                      {isSaving ? 'Saving...' : 'Save'}
                    </button>
                    <button
                      onClick={handleCancelEdit}
                      disabled={isSaving}
                      style={{
                        padding: '6px 12px',
                        backgroundColor: '#6b7280',
                        color: 'white',
                        border: 'none',
                        borderRadius: '4px',
                        cursor: 'pointer'
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>

              <div className="info-grid">
                <div className="info-item">
                  <label>First Name</label>
                  {isEditing ? (
                    <input
                      type="text"
                      value={editedUser.firstName}
                      onChange={(e) => setEditedUser({ ...editedUser, firstName: e.target.value })}
                    />
                  ) : (
                    <div>{user.firstName}</div>
                  )}
                </div>
                <div className="info-item">
                  <label>Last Name</label>
                  {isEditing ? (
                    <input
                      type="text"
                      value={editedUser.lastName}
                      onChange={(e) => setEditedUser({ ...editedUser, lastName: e.target.value })}
                    />
                  ) : (
                    <div>{user.lastName}</div>
                  )}
                </div>
                <div className="info-item full-width">
                  <label>Email</label>
                  <div>{user.email}</div>
                </div>
                <div className="info-item">
                  <label>Role</label>
                  <div>
                    <span className={`role-badge role-${currentRole}`}>
                      {BUILT_IN_ROLES.find((r) => r.value === currentRole)?.label ?? currentRole}
                    </span>
                  </div>
                </div>
                <div className="info-item">
                  <label>Status</label>
                  <div>
                    <span className={`status-indicator ${user.isActive ? 'active' : 'inactive'}`}>
                      {user.isActive ? <><CheckCircle size={14} style={{ marginRight: '4px', verticalAlign: 'middle' }} /> Active</> : <><AlertTriangle size={14} style={{ marginRight: '4px', verticalAlign: 'middle' }} /> Inactive</>}
                    </span>
                  </div>
                </div>
                <div className="info-item">
                  <label>Last Login</label>
                  <div>{user.lastLogin ? new Date(user.lastLogin).toLocaleString() : 'Never'}</div>
                </div>
              </div>

              {(isEditing || user.jobTitle || user.department || user.location || user.organizationalUnit || (user.accountPurpose && user.accountPurpose !== 'person')) && (
                <>
                  <h3>Profile Information</h3>
                  <div className="info-grid">
                    <div className="info-item">
                      <label>Account purpose</label>
                      {isEditing && can('admin:full') ? (
                        <select
                          aria-label="Account purpose"
                          value={editedUser.accountPurpose || 'person'}
                          onChange={(e) => setEditedUser({ ...editedUser, accountPurpose: e.target.value })}
                        >
                          {ACCOUNT_PURPOSE_OPTIONS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                        </select>
                      ) : (
                        <div>{accountPurposeLabel(user.accountPurpose)}</div>
                      )}
                    </div>
                    <div className="info-item">
                      <label>Job Title</label>
                      {isEditing ? (
                        <input
                          type="text"
                          value={editedUser.jobTitle || ''}
                          onChange={(e) => setEditedUser({ ...editedUser, jobTitle: e.target.value })}
                        />
                      ) : (
                        <div>{user.jobTitle || '-'}</div>
                      )}
                    </div>
                    <div className="info-item">
                      <label>Department</label>
                      {isEditing ? (
                        availableDepartments.length > 0 ? (
                          <select
                            value={editedUser.department || ''}
                            onChange={(e) => setEditedUser({ ...editedUser, department: e.target.value })}
                          >
                            <option value="">Select Department...</option>
                            {availableDepartments.map(dept => (
                              <option key={dept.id} value={dept.name}>
                                {dept.name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            value={editedUser.department || ''}
                            onChange={(e) => setEditedUser({ ...editedUser, department: e.target.value })}
                            placeholder="Enter department name"
                          />
                        )
                      ) : (
                        <div>{normalizeDepartmentName(user.department)}</div>
                      )}
                    </div>
                    <div className="info-item">
                      <label>Reporting Manager</label>
                      {isEditing ? (
                        <select
                          value={editedUser.reportingManagerId || ''}
                          onChange={(e) => setEditedUser({ ...editedUser, reportingManagerId: e.target.value })}
                        >
                          <option value="">No Manager</option>
                          {/* Never the person themselves; always the manager that is stored. */}
                          {managerOptions(availableManagers, manager, user.id).map((option) => (
                            <option key={option.id} value={option.id}>
                              {managerLabel(option)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div>{managerDisplay(user.reportingManagerId, manager, managerLookup)}</div>
                      )}
                    </div>
                    <div className="info-item">
                      <label>Location</label>
                      {isEditing ? (
                        <input
                          type="text"
                          value={editedUser.location || ''}
                          onChange={(e) => setEditedUser({ ...editedUser, location: e.target.value })}
                        />
                      ) : (
                        <div>{user.location || '-'}</div>
                      )}
                    </div>
                    <div className="info-item full-width">
                      <label>Organizational Unit</label>
                      {isEditing ? (
                        <select
                          value={editedUser.organizationalUnit || ''}
                          onChange={(e) => setEditedUser({ ...editedUser, organizationalUnit: e.target.value })}
                        >
                          <option value="">Select Org Unit...</option>
                          {availableOrgUnits.map(ou => (
                            <option key={ou.id} value={ou.path}>
                              {ou.path}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <div>{user.organizationalUnit || '-'}</div>
                      )}
                    </div>
                  </div>
                </>
              )}

              {(isEditing || user.mobilePhone || user.workPhone) && (
                <>
                  <h3>Contact Information</h3>
                  <div className="info-grid">
                    <div className="info-item">
                      <label>Mobile Phone</label>
                      {isEditing ? (
                        <input
                          type="tel"
                          value={editedUser.mobilePhone || ''}
                          onChange={(e) => setEditedUser({ ...editedUser, mobilePhone: e.target.value })}
                        />
                      ) : (
                        <div>{user.mobilePhone || '-'}</div>
                      )}
                    </div>
                    <div className="info-item">
                      <label>Work Phone</label>
                      {isEditing ? (
                        <input
                          type="tel"
                          value={editedUser.workPhone || ''}
                          onChange={(e) => setEditedUser({ ...editedUser, workPhone: e.target.value })}
                        />
                      ) : (
                        <div>{user.workPhone || '-'}</div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {!loading && activeTab === 'groups' && (
            <div className="tab-content">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                <h3 style={{ margin: 0 }}>Group Memberships</h3>
                <button
                  className="btn-primary"
                  onClick={() => {
                    // Fetch available groups if not already loaded
                    if (availableGroups.length === 0) {
                      authFetch(`/api/v1/organization/access-groups`)
                        .then(res => res.json())
                        .then(data => {
                          if (data.success) setAvailableGroups(data.data || []);
                        });
                    }
                    setShowAddGroupModal(true);
                  }}
                  style={{
                    padding: '6px 12px',
                    backgroundColor: 'var(--theme-primary)',
                    color: 'white',
                    border: 'none',
                    borderRadius: '4px',
                    cursor: 'pointer',
                    fontSize: '13px'
                  }}
                >
                  + Add to Group
                </button>
              </div>

              {groups.length === 0 ? (
                <div className="empty-state" style={{ textAlign: 'center', padding: '40px 20px', color: '#6b7280' }}>
                  <p>This user is not a member of any groups yet.</p>
                </div>
              ) : (
                <div className="groups-list" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {groups.map(group => (
                    <div key={group.id} className="group-item" style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '12px',
                      backgroundColor: '#f9fafb',
                      borderRadius: '8px',
                      border: '1px solid #e5e7eb'
                    }}>
                      <div className="group-info">
                        <div style={{ fontWeight: '600', marginBottom: '4px' }}>{group.name}</div>
                        <div style={{ fontSize: '12px', color: '#6b7280' }}>{group.email || group.description}</div>
                      </div>
                      <button
                        className="btn-secondary btn-sm"
                        onClick={() => handleRemoveFromGroup(group.id)}
                        style={{
                          padding: '4px 12px',
                          backgroundColor: 'white',
                          color: '#dc2626',
                          border: '1px solid #fecaca',
                          borderRadius: '4px',
                          cursor: 'pointer',
                          fontSize: '12px',
                          transition: 'all 0.15s'
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.backgroundColor = '#fee2e2';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.backgroundColor = 'white';
                        }}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {!loading && activeTab === 'email' && (
            <div className="tab-content">
              <h3>Email Settings</h3>
              <p className="section-description">
                Manage email delegation and forwarding for this user.
              </p>

              {!user.googleWorkspaceId ? (
                <div className="info-message">
                  <AlertTriangle size={16} />
                  <span>Email settings require a Google Workspace connection. This user is not synced from Google Workspace.</span>
                </div>
              ) : emailLoading ? (
                <div className="loading-spinner">
                  <Loader2 size={20} className="animate-spin" />
                  <span>Loading email settings...</span>
                </div>
              ) : (
                <>
                  {/* Email Delegation Section */}
                  <div className="email-section">
                    <div className="section-header">
                      <h4>
                        <UserPlus size={16} />
                        Email Delegation
                      </h4>
                      <p className="section-hint">
                        Allow other users to read, send, and delete emails on behalf of this user.
                      </p>
                    </div>

                    {emailDelegates.length === 0 ? (
                      <p className="empty-message">No delegates configured</p>
                    ) : (
                      <div className="delegate-list">
                        {emailDelegates.map((delegate) => (
                          <div key={delegate.delegateEmail} className="delegate-item">
                            <div className="delegate-info">
                              <Mail size={14} />
                              <span>{delegate.delegateEmail}</span>
                              {delegate.verificationStatus && delegate.verificationStatus !== 'accepted' && (
                                <span className="delegate-status">{delegate.verificationStatus}</span>
                              )}
                            </div>
                            <button
                              className="btn-icon-danger"
                              onClick={() => setDelegateToRemove(delegate.delegateEmail)}
                              disabled={removingDelegate === delegate.delegateEmail}
                              title="Remove delegate"
                            >
                              {removingDelegate === delegate.delegateEmail ? (
                                <Loader2 size={14} className="animate-spin" />
                              ) : (
                                <X size={14} />
                              )}
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="add-delegate-form">
                      <select
                        value={newDelegateEmail}
                        onChange={(e) => setNewDelegateEmail(e.target.value)}
                        aria-label="Delegate"
                      >
                        <option value="">Select a team member...</option>
                        {delegateCandidates
                          .filter(c => !emailDelegates.some(d => d.delegateEmail === c.email))
                          .map(c => (
                            <option key={c.id} value={c.email}>
                              {c.name ? `${c.name} (${c.email})` : c.email}
                            </option>
                          ))}
                      </select>
                      <button
                        className="btn-primary"
                        onClick={handleAddDelegate}
                        disabled={addingDelegate || !newDelegateEmail.trim()}
                      >
                        {addingDelegate ? (
                          <Loader2 size={14} className="animate-spin" />
                        ) : (
                          <UserPlus size={14} />
                        )}
                        Add Delegate
                      </button>
                    </div>
                  </div>

                  {/* Email Forwarding Section */}
                  <div className="email-section">
                    <div className="section-header">
                      <h4>
                        <Forward size={16} />
                        Email Forwarding
                      </h4>
                      <p className="section-hint">
                        Automatically forward incoming emails to another address.
                      </p>
                    </div>

                    {forwardingSettings?.enabled ? (
                      <div className="forwarding-active">
                        <div className="forwarding-info">
                          <CheckCircle size={16} className="success-icon" />
                          <div>
                            <strong>Forwarding enabled</strong>
                            <p>Emails are being forwarded to: <strong>{forwardingSettings.emailAddress}</strong></p>
                            <p className="forwarding-disposition">
                              After forwarding: {
                                forwardingSettings.disposition === 'leaveInInbox' ? 'Keep in inbox' :
                                forwardingSettings.disposition === 'archive' ? 'Archive' :
                                forwardingSettings.disposition === 'trash' ? 'Move to trash' :
                                forwardingSettings.disposition === 'markRead' ? 'Mark as read' :
                                forwardingSettings.disposition
                              }
                            </p>
                          </div>
                        </div>
                        <button
                          className="btn-secondary btn-danger-text"
                          onClick={handleDisableForwarding}
                          disabled={savingForwarding}
                        >
                          {savingForwarding ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : null}
                          Disable Forwarding
                        </button>
                      </div>
                    ) : (
                      <div className="forwarding-disabled">
                        <p className="empty-message">Forwarding is not enabled</p>
                        <button
                          className="btn-primary"
                          onClick={() => setShowForwardingModal(true)}
                        >
                          <Forward size={14} />
                          Set Up Forwarding
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {!loading && activeTab === 'signature' && (
            <div className="tab-content">
              <h3>Email Signature</h3>
              <p className="section-description">
                View and manage this user's email signature status.
              </p>
              <UserSignatureStatus
                userId={user.id}
                userName={`${user.firstName} ${user.lastName}`}
                userEmail={user.email}
                showPreview={true}
                onSyncComplete={() => {
                  // Optionally refresh user data after sync
                  onUserUpdated?.();
                }}
              />
            </div>
          )}

          {!loading && activeTab === 'security' && (
            <div className="tab-content">
              <h3>Security</h3>
              <p className="section-description">
                View security status and manage connected third-party apps.
              </p>

              {securityLoading && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '20px 0' }}>
                  <Loader2 size={16} className="animate-spin" />
                  <span>Loading security data...</span>
                </div>
              )}

              {!securityLoading && securityData && (
                <>
                  {/* Two-Factor Authentication Section - Unified Display */}
                  <div className="info-section" style={{ marginBottom: '24px' }}>
                    <h4 style={{ marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <ShieldCheck size={16} />
                      Two-Factor Authentication
                    </h4>

                    {/* Summary Banner */}
                    <div style={{
                      padding: '12px 16px',
                      marginBottom: '12px',
                      backgroundColor: securityData.twoFactor.anyEnrolled ? '#f0fdf4' : '#fef2f2',
                      borderRadius: '8px',
                      border: `1px solid ${securityData.twoFactor.anyEnrolled ? '#bbf7d0' : '#fecaca'}`,
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px'
                    }}>
                      {securityData.twoFactor.anyEnrolled ? (
                        <>
                          <CheckCircle size={16} style={{ color: '#22c55e' }} />
                          <span style={{ color: '#15803d', fontWeight: 500 }}>
                            {securityData.twoFactor.allEnrolled ? 'Enrolled in all sources' : 'Enrolled in some sources'}
                          </span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle size={16} style={{ color: '#ef4444' }} />
                          <span style={{ color: '#dc2626', fontWeight: 500 }}>Not enrolled in any 2FA</span>
                        </>
                      )}
                    </div>

                    {/* Per-source 2FA Status */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {/* Helios (Local) 2FA */}
                      {securityData.twoFactor.helios !== null && (
                        <div style={{
                          padding: '12px 16px',
                          backgroundColor: '#f9fafb',
                          borderRadius: '8px',
                          border: '1px solid #e5e7eb',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center'
                        }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                            <div style={{
                              width: '28px',
                              height: '28px',
                              backgroundColor: '#8b5cf6',
                              borderRadius: '6px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              color: 'white',
                              fontWeight: 600,
                              fontSize: '12px'
                            }}>H</div>
                            <div>
                              <div style={{ fontWeight: 500, fontSize: '14px' }}>Helios (Local)</div>
                              <div style={{ fontSize: '12px', color: '#6b7280' }}>TOTP Authenticator</div>
                            </div>
                          </div>
                          <div style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            padding: '4px 10px',
                            borderRadius: '12px',
                            backgroundColor: securityData.twoFactor.helios.isEnrolled ? '#dcfce7' : '#fee2e2',
                            color: securityData.twoFactor.helios.isEnrolled ? '#15803d' : '#dc2626',
                            fontSize: '12px',
                            fontWeight: 500
                          }}>
                            {securityData.twoFactor.helios.isEnrolled ? (
                              <><CheckCircle size={12} /> Enabled</>
                            ) : (
                              <><X size={12} /> Not Enabled</>
                            )}
                          </div>
                        </div>
                      )}

                      {/* Google Workspace 2FA */}
                      {securityData.twoFactor.google !== null && (
                        <div style={{
                          padding: '12px 16px',
                          backgroundColor: '#f9fafb',
                          borderRadius: '8px',
                          border: '1px solid #e5e7eb',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center'
                        }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                            <div style={{
                              width: '28px',
                              height: '28px',
                              backgroundColor: '#4285F4',
                              borderRadius: '6px',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              color: 'white',
                              fontWeight: 600,
                              fontSize: '12px'
                            }}>G</div>
                            <div>
                              <div style={{ fontWeight: 500, fontSize: '14px' }}>Google Workspace</div>
                              <div style={{ fontSize: '12px', color: '#6b7280' }}>
                                {securityData.twoFactor.google.isEnforced ? 'Enforced by policy' : 'Optional'}
                              </div>
                            </div>
                          </div>
                          <div style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '6px',
                            padding: '4px 10px',
                            borderRadius: '12px',
                            backgroundColor: securityData.twoFactor.google.isEnrolled ? '#dcfce7' : '#fee2e2',
                            color: securityData.twoFactor.google.isEnrolled ? '#15803d' : '#dc2626',
                            fontSize: '12px',
                            fontWeight: 500
                          }}>
                            {securityData.twoFactor.google.isEnrolled ? (
                              <><CheckCircle size={12} /> Enrolled</>
                            ) : (
                              <><X size={12} /> Not Enrolled</>
                            )}
                          </div>
                        </div>
                      )}

                    </div>
                  </div>

                  {/* Passkeys Section */}
                  <div className="info-section" style={{ marginBottom: '24px' }}>
                    <h4 style={{ marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <Fingerprint size={16} />
                      Passkeys ({securityData.passkeys?.count || 0})
                    </h4>

                    {!securityData.passkeys || securityData.passkeys.count === 0 ? (
                      <div style={{
                        padding: '16px',
                        backgroundColor: '#f9fafb',
                        borderRadius: '8px',
                        border: '1px solid #e5e7eb',
                        textAlign: 'center',
                        color: '#6b7280',
                        fontSize: '14px'
                      }}>
                        No passkeys registered
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {securityData.passkeys.devices.map(device => (
                          <div
                            key={device.id}
                            style={{
                              padding: '12px 16px',
                              backgroundColor: '#f9fafb',
                              borderRadius: '8px',
                              border: '1px solid #e5e7eb',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center'
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                              <div style={{
                                width: '28px',
                                height: '28px',
                                backgroundColor: '#8b5cf6',
                                borderRadius: '6px',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: 'white'
                              }}>
                                <Fingerprint size={14} />
                              </div>
                              <div>
                                <div style={{ fontWeight: 500, fontSize: '14px' }}>
                                  {device.name || 'Unnamed passkey'}
                                </div>
                                <div style={{ fontSize: '12px', color: '#6b7280' }}>
                                  Added {new Date(device.createdAt).toLocaleDateString()}
                                </div>
                              </div>
                            </div>
                            <div style={{
                              display: 'flex',
                              alignItems: 'center',
                              gap: '6px',
                              padding: '4px 10px',
                              borderRadius: '12px',
                              backgroundColor: '#dcfce7',
                              color: '#15803d',
                              fontSize: '12px',
                              fontWeight: 500
                            }}>
                              <CheckCircle size={12} /> Active
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Connected Apps Section */}
                  <div className="info-section">
                    <h4 style={{ marginBottom: '12px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <AppWindow size={16} />
                      Connected Apps ({securityData.connectedApps.length})
                    </h4>

                    {securityData.connectedApps.length === 0 ? (
                      <div style={{
                        padding: '24px',
                        textAlign: 'center',
                        backgroundColor: '#f9fafb',
                        borderRadius: '8px',
                        color: '#6b7280'
                      }}>
                        No third-party apps connected
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                        {securityData.connectedApps.map(app => (
                          <div
                            key={app.clientId}
                            style={{
                              padding: '16px',
                              backgroundColor: '#f9fafb',
                              borderRadius: '8px',
                              border: '1px solid #e5e7eb'
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                              <div style={{ flex: 1 }}>
                                <div style={{ fontWeight: 500, marginBottom: '4px' }}>
                                  {app.displayName || 'Unknown App'}
                                  {app.nativeApp && (
                                    <span style={{
                                      marginLeft: '8px',
                                      fontSize: '11px',
                                      padding: '2px 6px',
                                      backgroundColor: '#e5e7eb',
                                      borderRadius: '4px'
                                    }}>
                                      Native
                                    </span>
                                  )}
                                </div>
                                <div style={{ fontSize: '12px', color: '#6b7280', marginBottom: '8px' }}>
                                  {app.scopes.length > 0 ? (
                                    <span title={app.scopes.join(', ')}>
                                      {app.scopes.slice(0, 3).join(', ')}
                                      {app.scopes.length > 3 && ` +${app.scopes.length - 3} more`}
                                    </span>
                                  ) : (
                                    'No scopes'
                                  )}
                                </div>
                                {app.lastTimeUsed && (
                                  <div style={{ fontSize: '11px', color: '#9ca3af' }}>
                                    Last used: {new Date(app.lastTimeUsed).toLocaleDateString()}
                                  </div>
                                )}
                              </div>
                              <button
                                onClick={() => handleRevokeToken(app.clientId, app.displayName)}
                                disabled={revokingToken === app.clientId}
                                style={{
                                  padding: '6px 12px',
                                  backgroundColor: 'white',
                                  color: '#ef4444',
                                  border: '1px solid #ef4444',
                                  borderRadius: '4px',
                                  fontSize: '12px',
                                  cursor: revokingToken === app.clientId ? 'not-allowed' : 'pointer',
                                  opacity: revokingToken === app.clientId ? 0.5 : 1
                                }}
                              >
                                {revokingToken === app.clientId ? 'Revoking...' : 'Revoke'}
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {!securityLoading && !securityData && (
                <div style={{
                  padding: '24px',
                  textAlign: 'center',
                  backgroundColor: '#f9fafb',
                  borderRadius: '8px',
                  color: '#6b7280'
                }}>
                  No security data available for this user
                </div>
              )}
            </div>
          )}

          {!loading && activeTab === 'platforms' && (
            <div className="tab-content">
              <h3>Connections</h3>
              <p className="section-description">
                View this user's connected platform accounts and sync status.
              </p>

              <div className="platforms-list connections-grid">
                {/* Google Workspace Integration */}
                <div className="platform-card connection-card google">
                  <div className="platform-header">
                    <div className="platform-icon" style={{ backgroundColor: '#4285F4' }}>
                      G
                    </div>
                    <div className="platform-info">
                      <h4>Google Workspace</h4>
                      {user.googleWorkspaceId ? (
                        <span className="sync-status connected">
                          <span className="status-dot"></span>
                          Synced from Google
                        </span>
                      ) : (
                        <span className="sync-status not-connected">
                          <span className="status-dot"></span>
                          Local User Only
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="platform-details">
                    {user.googleWorkspaceId ? (
                      <div className="sync-info">
                        <div className="info-row">
                          <label>Google Workspace ID:</label>
                          <code>{user.googleWorkspaceId}</code>
                        </div>
                        <div className="info-row">
                          <label>Sync Source:</label>
                          <span>Imported from Google Workspace</span>
                        </div>
                        {user.updatedAt && (
                          <div className="info-row">
                            <label>Last updated:</label>
                            <span>{new Date(user.updatedAt).toLocaleString()}</span>
                          </div>
                        )}
                        <div className="sync-notice" style={{ marginTop: '12px' }}>
                          <span className="notice-icon"><Info size={16} /></span>
                          <div>
                            <p style={{ fontSize: '13px', color: '#6b7280', margin: 0 }}>
                              This user is synced with Google Workspace. Changes made here will be pushed to Google.
                            </p>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="platform-info-box">
                        <p className="help-text" style={{ marginBottom: '12px' }}>
                          This user exists in Helios but not in Google Workspace.
                        </p>
                        <button
                          className="btn-create-in-google"
                          onClick={() => handleCreateInGoogle()}
                          disabled={isCreatingInGoogle}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: '8px',
                            padding: '10px 16px',
                            backgroundColor: '#4285F4',
                            color: 'white',
                            border: 'none',
                            borderRadius: '6px',
                            fontSize: '14px',
                            fontWeight: 500,
                            cursor: isCreatingInGoogle ? 'not-allowed' : 'pointer',
                            opacity: isCreatingInGoogle ? 0.7 : 1
                          }}
                        >
                          <span style={{
                            width: '20px',
                            height: '20px',
                            backgroundColor: 'white',
                            borderRadius: '4px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            fontWeight: 'bold',
                            color: '#4285F4',
                            fontSize: '12px'
                          }}>G</span>
                          {isCreatingInGoogle ? 'Creating...' : 'Create in Google Workspace'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Microsoft 365 Integration — only when a tenant is connected or
                    this user is already linked to one. */}
                {(microsoftConnected || user.microsoft365Id) && (
                <div className="platform-card connection-card microsoft">
                  <div className="platform-header">
                    <div className="platform-icon" style={{ backgroundColor: '#00a4ef' }}>
                      M
                    </div>
                    <div className="platform-info">
                      <h4>Microsoft 365</h4>
                      {user.microsoft365Id ? (
                        <span className="sync-status connected">
                          <span className="status-dot"></span>
                          Connected
                        </span>
                      ) : (
                        <span className="sync-status not-connected">
                          <span className="status-dot"></span>
                          Not Connected
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="platform-details">
                    {user.microsoft365Id ? (
                      <div className="sync-info">
                        <div className="info-row">
                          <label>Microsoft 365 ID:</label>
                          <code>{user.microsoft365Id}</code>
                        </div>
                        {user.updatedAt && (
                          <div className="info-row">
                            <label>Last updated:</label>
                            <span>{new Date(user.updatedAt).toLocaleString()}</span>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="platform-info-box">
                        <p className="help-text" style={{ marginBottom: '0' }}>
                          This user is not connected to Microsoft 365.
                        </p>
                      </div>
                    )}
                  </div>
                </div>
                )}
              </div>
            </div>
          )}

          {!loading && activeTab === 'activity' && (
            <div className="tab-content">
              <h3>Activity Log</h3>
              {activityLog.length === 0 ? (
                <div className="empty-state">
                  <p>No recent activity to display.</p>
                </div>
              ) : (
                <div className="activity-list">
                  {activityLog.map((activity) => (
                    <div key={activity.id} className="activity-item">
                      <div className="activity-icon"><FileText size={16} /></div>
                      <div className="activity-details">
                        <strong>{activity.title || activity.description || activity.action?.replace(/[._]/g, ' ')}</strong>
                        {activity.description && activity.title && (
                          <p className="activity-description">{activity.description}</p>
                        )}
                        <span className="activity-time">
                          {new Date(activity.timestamp).toLocaleString()}
                        </span>
                        {(activity.actorEmail || activity.actorName) && (
                          <p className="activity-actor">
                            by {activity.actorName || `${activity.actorFirstName || ''} ${activity.actorLastName || ''}`.trim() || activity.actorEmail}
                          </p>
                        )}
                        {activity.ipAddress && (
                          <span className="activity-ip">IP: {activity.ipAddress}</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {!loading && activeTab === 'settings' && (
            <div className="tab-content">
              <h3>User Settings</h3>

              <div className="settings-section">
                <h4>Status Management</h4>
                <div className="setting-item">
                  <label>User Status</label>
                  {user.status === 'deleted' ? (
                    <div className="deleted-status-container" style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <span className="status-badge-locked" style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                        padding: '6px 12px',
                        backgroundColor: '#fee2e2',
                        color: '#991b1b',
                        borderRadius: '6px',
                        fontWeight: 500,
                        fontSize: '14px'
                      }}>
                        <Lock size={14} />
                        Deleted
                      </span>
                      <button
                        className="btn-primary"
                        onClick={handleRestoreUser}
                        style={{ padding: '6px 12px', fontSize: '14px' }}
                      >
                        Restore User
                      </button>
                    </div>
                  ) : (
                    <select
                      value={user.status || 'active'}
                      onChange={(e) => handleStatusChange(e.target.value)}
                      className="form-select"
                      disabled={setupPaused}
                      title={setupPaused ? GOOGLE_SETUP_REASON : undefined}
                    >
                      <option value="active">Active</option>
                      <option value="pending">Pending</option>
                      <option value="suspended">Suspended</option>
                    </select>
                  )}
                  {setupPaused && (
                    <p className="setup-note" role="status">
                      Setting up in Google ({setupLeft} s). Status and delete are paused until Google finishes.
                    </p>
                  )}
                </div>
              </div>

              {user.googleWorkspaceId && (
                <div className="settings-section">
                  <h4>Google Workspace Licence</h4>
                  <div className="setting-item">
                    <label>Assigned</label>
                    {gLicenseError ? (
                      <div className="error-text">{gLicenseError}</div>
                    ) : gLicenses === null ? (
                      <div>Loading...</div>
                    ) : gLicenses.length === 0 ? (
                      <div>No licence assigned</div>
                    ) : (
                      <div className="license-list">
                        {gLicenses.map((lic) => (
                          <div key={`${lic.productId}-${lic.skuId}`} className="license-row" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                            <span>{lic.skuName} <small style={{ color: '#6b7280' }}>({lic.skuId})</small></span>
                            <button className="btn-secondary" disabled={gBusy} onClick={() => setGLicenseToRemove(lic)}>Remove</button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="setting-item">
                    <label>Assign or switch</label>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <select value={gSkuChoice} onChange={(e) => setGSkuChoice(e.target.value)} aria-label="Google licence">
                        <option value="">Select a licence...</option>
                        {gInventory.map((l) => (
                          <option key={l.skuId} value={l.skuId}>{l.displayName}</option>
                        ))}
                      </select>
                      <button className="btn-primary" disabled={gBusy || !gSkuChoice} onClick={applyGoogleLicense}>Apply</button>
                    </div>
                    <p className="form-hint">Google does not expose seat totals; a licence is assigned whenever the subscription allows it.</p>
                  </div>
                </div>
              )}

              <div className="settings-section">
                <h4>Role Management</h4>
                <div className="setting-item">
                  <label htmlFor="user-role-select">User Role</label>
                  <select
                    id="user-role-select"
                    value={currentRole}
                    className="form-select"
                    disabled={!can('roles:write') || roleSaving || user.status === 'deleted'}
                    onChange={(e) => changeRole(e.target.value)}
                  >
                    {BUILT_IN_ROLES
                      .filter((r) => r.value !== 'owner' || sessionRoles.includes('owner') || currentRole === 'owner')
                      .map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                  </select>
                  <p className="setting-hint">
                    {BUILT_IN_ROLES.find((r) => r.value === currentRole)?.description}
                    {!can('roles:write') && ' Your role cannot change roles.'}
                  </p>
                </div>
              </div>

              {can('passwords:write') && <div className="settings-section">
                <h4>Password</h4>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
                  <button
                    className="btn-secondary"
                    onClick={handleResetPassword}
                    disabled={resetLoading || user.status === 'deleted'}
                    style={{ opacity: (resetLoading || user.status === 'deleted') ? 0.6 : 1 }}
                  >
                    {resetLoading ? 'Sending...' : 'Send Password Reset Link'}
                  </button>
                  {!initialPassword && (
                    <button
                      className="btn-secondary"
                      onClick={handleRevealInitialPassword}
                      disabled={initialPasswordLoading || user.status === 'deleted'}
                      style={{ opacity: (initialPasswordLoading || user.status === 'deleted') ? 0.6 : 1 }}
                    >
                      <Lock size={14} style={{ marginRight: '4px' }} />
                      {initialPasswordLoading ? 'Loading...' : 'Reveal Initial Password'}
                    </button>
                  )}
                </div>
                <p className="setting-hint">
                  The link goes to their personal email. They choose the new password, so nobody else knows it;
                  if they have a Google account it becomes their Google password too.
                </p>
                {initialPassword && (
                  <div className="initial-password-reveal" style={{
                    background: '#fef3c7',
                    border: '1px solid #f59e0b',
                    borderRadius: '6px',
                    padding: '12px',
                    marginBottom: '12px'
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <span style={{ fontWeight: 500, color: '#92400e' }}>Initial Password</span>
                      <button
                        className="btn-secondary"
                        onClick={handleClearInitialPassword}
                        disabled={initialPasswordClearing}
                        style={{ fontSize: '12px', padding: '4px 8px' }}
                      >
                        {initialPasswordClearing ? 'Clearing...' : 'Clear'}
                      </button>
                    </div>
                    <code style={{
                      display: 'block',
                      background: '#fff',
                      padding: '8px 12px',
                      borderRadius: '4px',
                      fontFamily: 'monospace',
                      fontSize: '14px',
                      fontWeight: 600,
                      color: '#1f2937',
                      marginBottom: '8px'
                    }}>
                      {initialPassword.password}
                    </code>
                    <p style={{ fontSize: '11px', color: '#92400e', margin: 0 }}>
                      Created: {new Date(initialPassword.createdAt).toLocaleString()}
                      <br />
                      Clear this after the user has set their own password.
                    </p>
                  </div>
                )}
                {initialPasswordError && (
                  <p className="setting-hint" style={{ color: '#6b7280' }}>{initialPasswordError}</p>
                )}
                {user.status === 'deleted' && (
                  <p className="setting-hint">Cannot reset password for deleted users</p>
                )}
              </div>}
            </div>
          )}

          {!loading && activeTab === 'danger' && (
            <div className="tab-content">
              <h3>Danger Zone</h3>

              <div className="danger-section">
                <div className="danger-item">
                  <div>
                    <h4>Delete User</h4>
                    <p>Soft delete this user. They can be restored within 30 days.</p>
                  </div>
                  <button className="btn-danger" onClick={handleDeleteUser} disabled={setupPaused} title={setupPaused ? GOOGLE_SETUP_REASON : undefined}>
                    Delete User
                  </button>
                </div>

                {user.status === 'deleted' && (
                  <div className="danger-item">
                    <div>
                      <h4>Restore User</h4>
                      <p>Restore this deleted user and reactivate their account.</p>
                    </div>
                    <button className="btn-primary" onClick={handleRestoreUser}>
                      Restore User
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Delete Confirmation Modal */}
      {showDeleteModal && (
        <div className="modal-overlay" onClick={() => setShowDeleteModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h2>Delete User: {user.firstName} {user.lastName}</h2>

            {user.googleWorkspaceId ? (
              <>
                <p>This user is synced from Google Workspace.</p>
                <GoogleDeleteChoice value={googleAction} onChange={setGoogleAction} />

                {googleAction === 'delete' && (
                  <div className="warning-box">
                    <p><strong>Before you delete:</strong> transfer Drive files and mail you need to keep. After Google's 20-day restore window they are gone.</p>
                  </div>
                )}
              </>
            ) : (
              <p>This will soft-delete the user in Helios. They can be restored within 30 days.</p>
            )}

            <div className="modal-buttons">
              <button className="btn-secondary" onClick={() => setShowDeleteModal(false)}>Cancel</button>
              <button className="btn-danger" onClick={confirmDelete}>Confirm Delete</button>
            </div>
          </div>
        </div>
      )}

      {/* Add to Groups Modal */}
      {showAddGroupModal && (
        <div className="modal-overlay" onClick={() => setShowAddGroupModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '500px' }}>
            <h2>Add to Groups</h2>

            <div style={{ marginBottom: '20px' }}>
              <div style={{ marginBottom: '12px' }}>
                <label style={{ display: 'block', marginBottom: '8px', fontWeight: '500' }}>
                  Select groups to add {user.firstName} {user.lastName} to:
                </label>
                <div style={{ fontSize: '13px', color: '#6b7280' }}>
                  {selectedNewGroupIds.length > 0 && (
                    <span>{selectedNewGroupIds.length} group(s) selected</span>
                  )}
                </div>
              </div>

              <div style={{
                maxHeight: '300px',
                overflowY: 'auto',
                border: '1px solid #e5e7eb',
                borderRadius: '6px',
                backgroundColor: 'white'
              }}>
                {availableGroups.filter(g => !groups.some(ug => ug.id === g.id)).length === 0 ? (
                  <p style={{ padding: '16px', textAlign: 'center', color: '#6b7280', fontSize: '14px' }}>
                    User is already a member of all available groups.
                  </p>
                ) : (
                  availableGroups
                    .filter(g => !groups.some(ug => ug.id === g.id)) // Filter out groups user is already in
                    .map(group => (
                      <label
                        key={group.id}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          padding: '12px 16px',
                          borderBottom: '1px solid #f3f4f6',
                          cursor: 'pointer',
                          transition: 'background 0.15s',
                          backgroundColor: selectedNewGroupIds.includes(group.id) ? '#f5f3ff' : 'white'
                        }}
                        onMouseEnter={(e) => {
                          if (!selectedNewGroupIds.includes(group.id)) {
                            e.currentTarget.style.backgroundColor = '#f9fafb';
                          }
                        }}
                        onMouseLeave={(e) => {
                          if (!selectedNewGroupIds.includes(group.id)) {
                            e.currentTarget.style.backgroundColor = 'white';
                          }
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={selectedNewGroupIds.includes(group.id)}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedNewGroupIds([...selectedNewGroupIds, group.id]);
                            } else {
                              setSelectedNewGroupIds(selectedNewGroupIds.filter(id => id !== group.id));
                            }
                          }}
                          style={{ marginRight: '12px', marginTop: '2px' }}
                        />
                        <div style={{ flex: 1 }}>
                          <div style={{ fontWeight: '500', fontSize: '14px', marginBottom: '2px' }}>
                            {group.name}
                          </div>
                          {group.description && (
                            <div style={{ fontSize: '12px', color: '#6b7280' }}>
                              {group.description}
                            </div>
                          )}
                          {group.member_count !== undefined && (
                            <div style={{ fontSize: '11px', color: '#9ca3af', marginTop: '4px' }}>
                              {group.member_count} current member(s)
                            </div>
                          )}
                        </div>
                      </label>
                    ))
                )}
              </div>
            </div>

            <div className="modal-actions">
              <button
                className="btn-secondary"
                onClick={() => {
                  setShowAddGroupModal(false);
                  setSelectedNewGroupIds([]);
                }}
              >
                Cancel
              </button>
              <button
                className="btn-primary"
                onClick={handleAddToGroups}
                disabled={selectedNewGroupIds.length === 0}
                style={{
                  opacity: selectedNewGroupIds.length === 0 ? 0.5 : 1,
                  cursor: selectedNewGroupIds.length === 0 ? 'not-allowed' : 'pointer'
                }}
              >
                Add to {selectedNewGroupIds.length > 0 ? `${selectedNewGroupIds.length} ` : ''}Group{selectedNewGroupIds.length !== 1 ? 's' : ''}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Forwarding Modal */}
      {showForwardingModal && (
        <div className="modal-overlay" onClick={() => setShowForwardingModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '450px' }}>
            <h2>Set Up Email Forwarding</h2>
            <p style={{ color: '#6b7280', marginBottom: '20px' }}>
              Forward emails from <strong>{user.email}</strong> to another address.
            </p>

            <div className="form-group" style={{ marginBottom: '16px' }}>
              <label style={{ display: 'block', fontWeight: '500', marginBottom: '8px' }}>
                Forward to:
              </label>
              <input
                type="email"
                placeholder="recipient@example.com"
                value={newForwardingEmail}
                onChange={(e) => setNewForwardingEmail(e.target.value)}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  border: '1px solid #d1d5db',
                  borderRadius: '6px',
                  fontSize: '14px'
                }}
              />
            </div>

            <div className="form-group" style={{ marginBottom: '24px' }}>
              <label style={{ display: 'block', fontWeight: '500', marginBottom: '8px' }}>
                After forwarding:
              </label>
              <select
                value={forwardingDisposition}
                onChange={(e) => setForwardingDisposition(e.target.value as any)}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  border: '1px solid #d1d5db',
                  borderRadius: '6px',
                  fontSize: '14px',
                  backgroundColor: 'white'
                }}
              >
                <option value="leaveInInbox">Keep email in inbox</option>
                <option value="archive">Archive email</option>
                <option value="markRead">Mark as read</option>
                <option value="trash">Move to trash</option>
              </select>
            </div>

            <div className="modal-actions">
              <button
                className="btn-secondary"
                onClick={() => {
                  setShowForwardingModal(false);
                  setNewForwardingEmail('');
                }}
              >
                Cancel
              </button>
              <button
                className="btn-primary"
                onClick={handleSetForwarding}
                disabled={savingForwarding || !newForwardingEmail.trim()}
              >
                {savingForwarding ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    Saving...
                  </>
                ) : (
                  'Enable Forwarding'
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Status Change Confirmation */}
      {/* Dialogs live inside the overlay; stop their clicks reaching the overlay onClose (2026-09-08). */}
      <div onClick={(e) => e.stopPropagation()}>
      <ConfirmDialog
        isOpen={gLicenseToRemove !== null}
        title="Remove Google licence"
        message={gLicenseToRemove ? `Remove ${gLicenseToRemove.skuName} from ${user.email}? Google may restrict the mailbox and Drive once no licence is assigned.` : ''}
        confirmText="Remove licence"
        variant="danger"
        onConfirm={async () => { const l = gLicenseToRemove; setGLicenseToRemove(null); if (l) await removeGoogleLicense(l); }}
        onCancel={() => setGLicenseToRemove(null)}
      />
      <ConfirmDialog
        isOpen={delegateToRemove !== null}
        title="Remove delegate"
        message={delegateToRemove ? `Remove ${delegateToRemove}'s delegate access to ${user.email}?` : ''}
        confirmText="Remove"
        variant="warning"
        onConfirm={async () => { const d = delegateToRemove; setDelegateToRemove(null); if (d) await handleRemoveDelegate(d); }}
        onCancel={() => setDelegateToRemove(null)}
      />
      <ConfirmDialog
        isOpen={statusChangeConfirm !== null}
        title="Change User Status"
        message={`Are you sure you want to change user status to ${statusChangeConfirm}?`}
        variant="warning"
        confirmText="Change Status"
        onConfirm={confirmStatusChange}
        onCancel={() => setStatusChangeConfirm(null)}
      />

      {/* Create in Google Confirmation */}
      <ConfirmDialog
        isOpen={showCreateInGoogleConfirm}
        title="Create in Google Workspace"
        message={`Create ${user.firstName} ${user.lastName} (${user.email}) in Google Workspace?`}
        variant="info"
        confirmText="Create"
        onConfirm={confirmCreateInGoogle}
        onCancel={() => setShowCreateInGoogleConfirm(false)}
      />

      {/* Restore User Confirmation */}
      <ConfirmDialog
        isOpen={showRestoreConfirm}
        title="Restore User"
        message={`Are you sure you want to restore ${user.firstName} ${user.lastName}?`}
        variant="info"
        confirmText="Restore"
        onConfirm={confirmRestoreUser}
        onCancel={() => setShowRestoreConfirm(false)}
      />

      {/* Remove from Group Confirmation */}
      <ConfirmDialog
        isOpen={groupToRemove !== null}
        title="Remove from Group"
        message="Are you sure you want to remove this user from the group?"
        variant="warning"
        confirmText="Remove"
        onConfirm={confirmRemoveFromGroup}
        onCancel={() => setGroupToRemove(null)}
      />
      </div>
    </div>
  );
}

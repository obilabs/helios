/**
 * UserTable - TanStack Table based user list component
 *
 * Features:
 * - TanStack Query for data fetching with caching
 * - TanStack Table for robust column handling
 * - Virtual scrolling for large datasets
 * - Column resizing and visibility management
 * - Row selection for bulk operations
 */

import { accountPurposeLabel } from '../config/accountPurpose';
import { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import type { VisibilityState, RowSelectionState } from '@tanstack/react-table';
import {
  DataTable,
  createColumnHelper,
  createSelectionColumn,
  createActionsColumn,
} from './ui/DataTable';
import { UserSlideOut } from './UserSlideOut';
import { PlatformIcon } from './ui/PlatformIcon';
import {
  useUsers,
  useUserStatusCounts,
  useUpdateUserStatus,
  useDeleteUser,
  useBulkUpdateStatus,
  useBulkDelete,
  useDeletionDefault,
  userKeys,
} from '../hooks/queries/useUsers';
import type { User, UserFilters, GoogleDeleteAction, BulkDeleteOutcome } from '../hooks/queries/useUsers';
import { useQueryClient } from '@tanstack/react-query';
import { GoogleDeleteChoice, describeGoogleResult } from './GoogleDeleteChoice';
import { useToast } from '../contexts/ToastContext';
import {
  MoreVertical,
  Eye,
  PauseCircle,
  PlayCircle,
  Copy,
  Trash2,
  UserMinus,
  CheckCircle,
} from 'lucide-react';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { authFetch } from '../config/api';
import { googleSetupSecondsLeft, GOOGLE_SETUP_REASON } from '../lib/googleSetup';
import { placeMenu, type MenuAnchor, type MenuPlacement } from '../lib/menuPlacement';
import './UserTable.css';

// Column helper for type-safe column definitions
const columnHelper = createColumnHelper<User>();

interface UserTableProps {
  organizationId: string;
  userType: 'staff' | 'guests' | 'contacts';
  statusFilter?: string;
  platformFilter?: string;
  purposeFilter?: string;
  searchQuery?: string;
  onStatusCountsChange?: (counts: any) => void;
  onDepartmentsChange?: (departments: string[]) => void;
  onNavigate?: (page: string, params?: Record<string, string>) => void;
}

export function UserTable({
  organizationId,
  userType,
  statusFilter = 'all',
  platformFilter = 'all',
  purposeFilter = 'all',
  searchQuery = '',
  onStatusCountsChange,
  onDepartmentsChange,
  onNavigate,
}: UserTableProps) {
  const navigate = useNavigate();

  // UI State
  const [selectedUser, setSelectedUser] = useState<User | null>(null);
  const [showViewModal, setShowViewModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [userToDelete, setUserToDelete] = useState<User | null>(null);
  const [googleAction, setGoogleAction] = useState<GoogleDeleteAction>('delete');
  const [bulkDeleteFailures, setBulkDeleteFailures] = useState<Array<{ email: string; error: string }> | null>(null);
  const deletionDefault = useDeletionDefault();
  const queryClient = useQueryClient();
  const { showSuccess } = useToast();
  const [actionMenuOpen, setActionMenuOpen] = useState<string | null>(null);

  // Bulk action confirmation state
  const [bulkConfirmAction, setBulkConfirmAction] = useState<'activate' | 'suspend' | 'delete' | null>(null);
  // Suspend is a platform write; ask first (2026-09-08).
  const [suspendConfirmUser, setSuspendConfirmUser] = useState<User | null>(null);
  // Server refusals worth reading (no-orphans policy names the people who still report to the user).
  const [suspendError, setSuspendError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [menuPos, setMenuPos] = useState<MenuPlacement>({ top: 0, right: 8 });
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [restoreDeletedUser, setRestoreDeletedUser] = useState<User | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  // Set when Google could not undelete and Helios re-created the account from its snapshot.
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);
  // A Restore from the row menu that a platform refused. Until 2026-12-05 the
  // error was dropped: the menu stayed open and nothing said why.
  const [quickRestoreError, setQuickRestoreError] = useState<string | null>(null);

  // Column visibility (persisted in localStorage)
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(() => {
    try {
      const saved = localStorage.getItem('helios_user_columns_v2');
      return saved ? JSON.parse(saved) : {};
    } catch {
      return {};
    }
  });

  // Row selection
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});

  // Convert userType to API format
  const apiUserType = userType === 'guests' ? 'guest' : userType === 'contacts' ? 'contact' : 'staff';

  // Query filters
  const filters: UserFilters = {
    userType: apiUserType as 'staff' | 'guest' | 'contact',
    status: statusFilter !== 'all' ? statusFilter : undefined,
    platform: platformFilter !== 'all' ? platformFilter : undefined,
    purpose: purposeFilter !== 'all' ? purposeFilter : undefined,
  };

  // Fetch users with TanStack Query
  const { data: users = [], isLoading, error } = useUsers(filters);

  // New Google accounts refuse changes for a few seconds. Tick once a second
  // while any listed person is in that pause, so the menu re-opens itself.
  const [now, setNow] = useState(() => Date.now());
  const settingUpActive = users.some((u) => (u.googleSetupUntil ?? 0) > now);
  useEffect(() => {
    if (!settingUpActive) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [settingUpActive]);

  // Keep the open row menu on screen: measure it, then open it above the
  // button when there is no room below (a row near the bottom of the window).
  useLayoutEffect(() => {
    if (!actionMenuOpen || !menuAnchor || !menuRef.current) return;
    const next = placeMenu(menuAnchor, menuRef.current.scrollHeight, { width: window.innerWidth, height: window.innerHeight });
    setMenuPos((cur) => (cur.top === next.top && cur.right === next.right && cur.maxHeight === next.maxHeight ? cur : next));
  }, [actionMenuOpen, menuAnchor]);

  // The slide-out receives a snapshot; refresh it when the list refetches so a
  // save does not keep showing pre-save values (2026-09-08).
  useEffect(() => {
    if (!selectedUser) return;
    const fresh = users.find((u) => u.id === selectedUser.id);
    if (fresh && fresh !== selectedUser) setSelectedUser(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [users]);

  // Fetch status counts and departments
  const { data: countsData } = useUserStatusCounts(apiUserType);

  // Mutations
  const updateStatusMutation = useUpdateUserStatus();
  const deleteMutation = useDeleteUser();
  const bulkUpdateMutation = useBulkUpdateStatus();
  const bulkDeleteMutation = useBulkDelete();

  // Update parent with counts and departments
  useMemo(() => {
    if (countsData && onStatusCountsChange) {
      onStatusCountsChange(countsData.statusCounts);
    }
    if (countsData && onDepartmentsChange) {
      onDepartmentsChange(countsData.departments);
    }
  }, [countsData, onStatusCountsChange, onDepartmentsChange]);

  // Handle column visibility changes (persist to localStorage)
  const handleColumnVisibilityChange = useCallback((visibility: VisibilityState) => {
    setColumnVisibility(visibility);
    localStorage.setItem('helios_user_columns_v2', JSON.stringify(visibility));
  }, []);

  // Filter users by search query
  const filteredUsers = useMemo(() => {
    if (!searchQuery) return users;
    const query = searchQuery.toLowerCase();
    return users.filter(
      (user) =>
        user.firstName.toLowerCase().includes(query) ||
        user.lastName.toLowerCase().includes(query) ||
        user.email.toLowerCase().includes(query) ||
        user.department?.toLowerCase().includes(query) ||
        user.jobTitle?.toLowerCase().includes(query)
    );
  }, [users, searchQuery]);

  // Get selected user IDs
  const selectedUserIds = useMemo(() => {
    return Object.keys(rowSelection).filter((key) => rowSelection[key]);
  }, [rowSelection]);
  const selectedUsers = useMemo(
    () => users.filter((u) => rowSelection[u.id]),
    [users, rowSelection]
  );
  const selectedGoogleCount = selectedUsers.filter((u) => u.googleWorkspaceId).length;

  // Action handlers
  const handleQuickSuspend = (user: User) => {
    setSuspendConfirmUser(user);
    setActionMenuOpen(null);
  };

  const confirmQuickSuspend = async () => {
    if (!suspendConfirmUser) return;
    const target = suspendConfirmUser;
    try {
      await updateStatusMutation.mutateAsync({ userId: target.id, status: 'suspended' });
      setSuspendConfirmUser(null);
      setSuspendError(null);
    } catch (e: any) {
      setSuspendError(e?.message || 'Failed to suspend user');
      throw e; // keeps the dialog open with the reason
    }
  };

  const confirmRestoreDeleted = async () => {
    if (!restoreDeletedUser) return;
    const target = restoreDeletedUser;
    try {
      const response = await authFetch(`/api/v1/organization/users/${target.id}/restore`, { method: 'PATCH' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) {
        setRestoreError(data.error || 'Failed to restore user');
        throw new Error(data.error || 'Failed to restore user');
      }
      setRestoreDeletedUser(null);
      setRestoreError(null);
      if (data.recreated) {
        const r = data.recreated;
        const parts = [`${target.email} was re-created in Google from the snapshot taken ${String(r.takenAt).slice(0, 10)}`];
        if (r.restored) parts.push(`${r.restored.groups} group(s) and ${r.restored.licenses} licence(s) restored`);
        if (Array.isArray(r.failures) && r.failures.length) parts.push(`not restored: ${r.failures.join(', ')}`);
        parts.push('The user signs in with a one-time password set by an admin.');
        setRestoreNotice(parts.join('. '));
      }
      queryClient.invalidateQueries({ queryKey: userKeys.all });
    } catch (e: any) {
      setRestoreError(e?.message || 'Failed to restore user');
      throw e;
    }
  };

  const handleQuickRestore = async (user: User) => {
    setActionMenuOpen(null);
    try {
      await updateStatusMutation.mutateAsync({ userId: user.id, status: 'active' });
    } catch (e: any) {
      setQuickRestoreError(e?.message || `Could not restore ${user.email}`);
    }
  };

  const handleCopyEmail = (user: User) => {
    navigator.clipboard?.writeText(user.email);
    setActionMenuOpen(null);
  };

  const handleDeleteUser = (user: User) => {
    setUserToDelete(user);
    setGoogleAction(deletionDefault);
    setShowDeleteModal(true);
    setActionMenuOpen(null);
  };

  const confirmDelete = async () => {
    if (!userToDelete) return;
    try {
      const result = await deleteMutation.mutateAsync({
        userId: userToDelete.id,
        googleAction: userToDelete.googleWorkspaceId ? googleAction : undefined,
      });
      showSuccess(
        result.google
          ? `${userToDelete.email} deleted in Helios and ${describeGoogleResult(result.google.action)}.`
          : `${userToDelete.email} deleted in Helios.`
      );
      setShowDeleteModal(false);
      setUserToDelete(null);
      setDeleteError(null);
    } catch (e: any) {
      setDeleteError(e?.message || 'Failed to delete user');
      throw e;
    }
  };

  // Bulk actions - show confirmation dialog
  const handleBulkActivate = () => {
    if (selectedUserIds.length === 0) return;
    setBulkConfirmAction('activate');
  };

  const handleBulkSuspend = () => {
    if (selectedUserIds.length === 0) return;
    setBulkConfirmAction('suspend');
  };

  const handleBulkDelete = () => {
    if (selectedUserIds.length === 0) return;
    setGoogleAction(deletionDefault);
    setBulkConfirmAction('delete');
  };

  // Execute bulk action after confirmation
  const executeBulkAction = async () => {
    if (!bulkConfirmAction) return;

    if (bulkConfirmAction === 'activate') {
      await bulkUpdateMutation.mutateAsync({ userIds: selectedUserIds, status: 'active' });
    } else if (bulkConfirmAction === 'suspend') {
      await bulkUpdateMutation.mutateAsync({ userIds: selectedUserIds, status: 'suspended' });
    } else if (bulkConfirmAction === 'delete') {
      const outcomes: BulkDeleteOutcome[] = await bulkDeleteMutation.mutateAsync({
        users: selectedUsers.map((u) => ({ id: u.id, email: u.email })),
        googleAction,
      });
      const failed = outcomes.flatMap((o) => (o.ok ? [] : [{ email: o.email, error: o.error }]));
      const done = outcomes.length - failed.length;
      if (done > 0) {
        showSuccess(
          selectedGoogleCount > 0
            ? `${done} deleted in Helios; those with a Google account were ${describeGoogleResult(googleAction)}.`
            : `${done} deleted in Helios.`
        );
      }
      if (failed.length > 0) setBulkDeleteFailures(failed);
    }

    setRowSelection({});
    setBulkConfirmAction(null);
  };

  // Role badge renderer
  const getRoleBadge = (role: string) => {
    const isAdmin = role === 'admin' || role === 'tenant_admin';
    return (
      <span className={`role-badge ${isAdmin ? 'admin' : 'user'}`}>
        {isAdmin ? 'Admin' : 'User'}
      </span>
    );
  };

  // Status badge renderer
  const getStatusBadge = (status: string) => {
    const statusClass = status || 'active';
    const statusText = {
      active: 'Active',
      suspended: 'Suspended',
      staged: 'Staged',
      deleted: 'Deleted',
      blocked: 'Blocked',
    }[statusClass] || 'Active';

    return (
      <span className={`status-badge ${statusClass}`}>
        <span className={`status-dot ${statusClass}`} />
        {statusText}
      </span>
    );
  };

  // Status. For the few seconds Google is still setting up a new account the
  // badge says so instead (the column is too narrow for two badges).
  const renderStatus = (user: User) => {
    if (googleSetupSecondsLeft(user.googleSetupUntil, now) > 0) {
      return (
        <span className="status-badge staged" title={GOOGLE_SETUP_REASON}>
          <span className="status-dot staged" />
          Setting up
        </span>
      );
    }
    return getStatusBadge(user.status || 'active');
  };

  // Platform icon renderer
  const getPlatformIcon = (user: User) => {
    const platforms = [...(user.platforms || [])];
    if (user.googleWorkspaceId && !platforms.includes('google_workspace')) {
      platforms.push('google_workspace');
    }
    if (user.microsoft365Id && !platforms.includes('microsoft_365')) {
      platforms.push('microsoft_365');
    }

    // Determine primary platform
    let primary = 'local';
    if (platforms.includes('google_workspace')) primary = 'google';
    else if (platforms.includes('microsoft_365')) primary = 'microsoft';
    else if (platforms.includes('local')) primary = 'helios';

    return <PlatformIcon platform={primary} size={24} />;
  };

  // Action menu renderer
  const renderActions = (user: User) => {
    const setupLeft = googleSetupSecondsLeft(user.googleSetupUntil, now);
    const paused = setupLeft > 0;
    const pausedTitle = paused ? GOOGLE_SETUP_REASON : undefined;
    return (
    <div className="action-cell">
      <button
        className="btn-ellipsis"
        onClick={(e) => {
          e.stopPropagation();
          // The table scrolls horizontally, so an absolutely positioned menu
          // is clipped by the scroll container at desktop widths (2026-09-08).
          // Anchor it to the viewport instead.
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          // Place it once it has rendered and its height is known (below,
          // or above when the row is near the bottom of the window).
          const anchor = { top: r.top, bottom: r.bottom, right: r.right };
          setMenuAnchor(anchor);
          setMenuPos({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
          setActionMenuOpen(actionMenuOpen === user.id ? null : user.id);
        }}
      >
        <MoreVertical size={16} />
      </button>

      {actionMenuOpen === user.id && (
        <div
          ref={menuRef}
          className="action-menu"
          style={{ position: 'fixed', top: menuPos.top, right: menuPos.right, maxHeight: menuPos.maxHeight, overflowY: menuPos.maxHeight ? 'auto' : undefined }}
          onClick={(e) => e.stopPropagation()}
        >
          <button onClick={() => { setSelectedUser(user); setShowViewModal(true); setActionMenuOpen(null); }}>
            <Eye size={14} /> View Details
          </button>
          <div className="menu-divider" />
          {paused && (
            <div className="menu-note" role="status">
              Setting up in Google ({setupLeft} s). Changes to this account are paused until Google finishes.
            </div>
          )}

          {user.status === 'deleted' ? (
            <button onClick={() => { setRestoreError(null); setRestoreDeletedUser(user); setActionMenuOpen(null); }}>
              <PlayCircle size={14} /> Restore user...
            </button>
          ) : user.status !== 'suspended' ? (
            <button onClick={() => handleQuickSuspend(user)} disabled={paused} title={pausedTitle}>
              <PauseCircle size={14} /> Suspend
            </button>
          ) : (
            <button onClick={() => handleQuickRestore(user)} disabled={paused} title={pausedTitle}>
              <PlayCircle size={14} /> Restore
            </button>
          )}

          {userType === 'staff' && user.status === 'active' && (
            <button
              className="menu-item-warning"
              disabled={paused}
              title={pausedTitle}
              onClick={() => {
                setActionMenuOpen(null);
                if (onNavigate) {
                  onNavigate('user-offboarding', { userId: user.id });
                } else {
                  navigate(`/admin/user-offboarding?userId=${user.id}`);
                }
              }}
            >
              <UserMinus size={14} /> Offboard User...
            </button>
          )}

          <div className="menu-divider" />
          <button onClick={() => handleCopyEmail(user)}>
            <Copy size={14} /> Copy Email
          </button>
          <div className="menu-divider" />
          <button className="menu-item-danger" onClick={() => handleDeleteUser(user)} disabled={paused} title={pausedTitle}>
            <Trash2 size={14} /> Delete...
          </button>
        </div>
      )}
    </div>
    );
  };

  // Define columns based on user type
  const columns = useMemo(() => {
    const baseColumns = [
      createSelectionColumn<User>(),
      columnHelper.accessor('firstName', {
        header: 'First Name',
        size: 100,
        minSize: 80,
        cell: (info) => <span className="name-primary">{info.getValue()}</span>,
      }),
      columnHelper.accessor('lastName', {
        header: 'Last Name',
        size: 100,
        minSize: 80,
        cell: (info) => <span className="name-primary">{info.getValue()}</span>,
      }),
      columnHelper.accessor('email', {
        header: 'Email',
        size: 200,
        minSize: 150,
        cell: (info) => {
          const purpose = info.row.original.accountPurpose;
          return (
            <span className="email-cell">
              {info.getValue()}
              {/* Not a person: a shared mailbox, service or resource account. Kept off the org chart. */}
              {purpose && purpose !== 'person' && (
                <span className="purpose-badge" title="Not a person. Kept off the org chart and out of manager lists.">
                  {accountPurposeLabel(purpose)}
                </span>
              )}
            </span>
          );
        },
      }),
    ];

    if (userType === 'staff') {
      return [
        ...baseColumns,
        columnHelper.accessor('jobTitle', {
          header: 'Job Title',
          size: 140,
          minSize: 100,
          cell: (info) => info.getValue() || '-',
        }),
        columnHelper.accessor('department', {
          header: 'Department',
          size: 120,
          minSize: 80,
          cell: (info) => {
            const dept = info.getValue();
            if (!dept) return '-';
            // Strip OU path prefixes
            return dept.startsWith('/') ? dept.split('/').filter(Boolean).pop() || dept : dept;
          },
        }),
        columnHelper.accessor('location', {
          header: 'Location',
          size: 120,
          minSize: 80,
          cell: (info) => info.getValue() || '-',
        }),
        columnHelper.accessor('role', {
          header: 'Role',
          size: 80,
          minSize: 60,
          cell: (info) => getRoleBadge(info.getValue()),
        }),
        columnHelper.display({
          id: 'platforms',
          header: 'Integrations',
          size: 80,
          minSize: 60,
          cell: (info) => <div className="platform-icon-cell">{getPlatformIcon(info.row.original)}</div>,
        }),
        columnHelper.accessor('status', {
          header: 'Status',
          size: 100,
          minSize: 80,
          cell: (info) => renderStatus(info.row.original),
        }),
        columnHelper.accessor('employeeType', {
          header: 'Employee Type',
          size: 115,
          minSize: 90,
          cell: (info) => info.getValue() || '-',
        }),
        columnHelper.accessor('lastLogin', {
          header: 'Last Login',
          size: 100,
          minSize: 80,
          cell: (info) => {
            const lastLogin = info.getValue();
            if (!lastLogin) return <span className="login-never">Never</span>;
            const date = new Date(lastLogin);
            const days = Math.floor((Date.now() - date.getTime()) / (1000 * 60 * 60 * 24));
            if (days === 0) return <span className="login-recent">Today</span>;
            if (days === 1) return <span className="login-recent">Yesterday</span>;
            if (days <= 7) return <span className="login-active">{days} days ago</span>;
            if (days <= 30) return <span className="login-inactive">{days} days ago</span>;
            return <span className="login-warning">{Math.floor(days / 7)} weeks ago</span>;
          },
        }),
        createActionsColumn(renderActions),
      ];
    }

    if (userType === 'guests') {
      return [
        ...baseColumns,
        columnHelper.accessor('company', {
          header: 'Company',
          size: 120,
          minSize: 80,
          cell: (info) => info.getValue() || '-',
        }),
        columnHelper.accessor('role', {
          header: 'Access Level',
          size: 100,
          minSize: 80,
          cell: (info) => getRoleBadge(info.getValue()),
        }),
        columnHelper.accessor('guestExpiresAt', {
          header: 'Expires',
          size: 100,
          minSize: 80,
          cell: (info) => {
            const expires = info.getValue();
            return expires ? new Date(expires).toLocaleDateString() : 'No expiry';
          },
        }),
        columnHelper.accessor('status', {
          header: 'Status',
          size: 100,
          minSize: 80,
          cell: (info) => renderStatus(info.row.original),
        }),
        columnHelper.accessor('lastLogin', {
          header: 'Last Login',
          size: 100,
          minSize: 80,
          cell: (info) => info.getValue() ? new Date(info.getValue()!).toLocaleDateString() : 'Never',
        }),
        createActionsColumn(renderActions),
      ];
    }

    // Contacts
    return [
      ...baseColumns,
      columnHelper.accessor('company', {
        header: 'Company',
        size: 120,
        minSize: 80,
        cell: (info) => info.getValue() || '-',
      }),
      columnHelper.accessor('workPhone', {
        header: 'Phone',
        size: 100,
        minSize: 80,
        cell: (info) => info.getValue() || info.row.original.mobilePhone || '-',
      }),
      columnHelper.accessor('jobTitle', {
        header: 'Title',
        size: 120,
        minSize: 80,
        cell: (info) => info.getValue() || '-',
      }),
      columnHelper.accessor('createdAt', {
        header: 'Added Date',
        size: 100,
        minSize: 80,
        cell: (info) => info.getValue() ? new Date(info.getValue()!).toLocaleDateString() : '-',
      }),
      createActionsColumn(renderActions),
    ];
  }, [userType, actionMenuOpen, onNavigate, navigate, now]);

  // Handle row click
  const handleRowClick = useCallback((user: User) => {
    setSelectedUser(user);
    setShowViewModal(true);
  }, []);

  // Close action menu when clicking outside
  const handleTableClick = useCallback(() => {
    if (actionMenuOpen) {
      setActionMenuOpen(null);
    }
  }, [actionMenuOpen]);

  if (error) {
    return (
      <div className="user-table-error">
        <span>Error loading users: {error.message}</span>
      </div>
    );
  }

  return (
    <div className="user-table-container" onClick={handleTableClick}>
      {/* Bulk Action Bar */}
      {selectedUserIds.length > 0 && (
        <div className="bulk-action-bar">
          <div className="bulk-action-left">
            <span className="bulk-count">
              {selectedUserIds.length} user{selectedUserIds.length !== 1 ? 's' : ''} selected
            </span>
            <button className="btn-clear-selection" onClick={() => setRowSelection({})}>
              Clear
            </button>
          </div>
          <div className="bulk-action-right">
            <button className="btn-bulk-action" onClick={handleBulkActivate}>
              <CheckCircle size={14} /> Activate
            </button>
            <button className="btn-bulk-action" onClick={handleBulkSuspend}>
              <PauseCircle size={14} /> Suspend
            </button>
            <button className="btn-bulk-action btn-danger" onClick={handleBulkDelete}>
              <Trash2 size={14} /> Delete
            </button>
          </div>
        </div>
      )}

      {/* Data Table */}
      <DataTable
        data={filteredUsers}
        columns={columns}
        onRowClick={handleRowClick}
        enableColumnResizing
        enableSorting
        enableRowSelection
        enablePagination
        pageSize={25}
        rowHeight={48}
        maxHeight="calc(100vh - 320px)"
        isLoading={isLoading}
        emptyMessage={
          platformFilter !== 'all'
            ? `No users found with selected integration`
            : statusFilter !== 'all'
              // A filtered view that happens to be empty is not a setup problem.
              // It used to tell admins to go connect Google Workspace, while
              // Google was connected, on a tab whose own count said 2.
              ? 'No users match this filter.'
              : searchQuery
                ? 'No users match this search.'
                : 'No users found. Start by connecting to Google Workspace in Settings.'
        }
        columnVisibility={columnVisibility}
        onColumnVisibilityChange={handleColumnVisibilityChange}
        rowSelection={rowSelection}
        onRowSelectionChange={setRowSelection}
        getRowId={(row) => row.id}
      />

      {/* User Slide-Out Panel */}
      {showViewModal && selectedUser && (
        <UserSlideOut
          user={selectedUser}
          organizationId={organizationId}
          onClose={() => {
            setShowViewModal(false);
            setSelectedUser(null);
          }}
          onUserUpdated={() => {
            // Counts too: a delete from the panel left the tab counts stale.
            queryClient.invalidateQueries({ queryKey: userKeys.all });
          }}
        />
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteModal && userToDelete && (
        <div className="modal-overlay" onClick={() => setShowDeleteModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h2>Delete User: {userToDelete.firstName} {userToDelete.lastName}</h2>

            {userToDelete.googleWorkspaceId ? (
              <>
                <p>This user is synced from Google Workspace.</p>
                <GoogleDeleteChoice value={googleAction} onChange={setGoogleAction} name="googleActionSingle" />
              </>
            ) : (
              <p>This will soft-delete the user. They can be restored within 30 days.</p>
            )}

            {deleteError && <p className="text-red-600" style={{ marginTop: 8 }}>{deleteError}</p>}

            <div className="modal-buttons">
              <button className="btn-secondary" onClick={() => { setShowDeleteModal(false); setDeleteError(null); }}>
                Cancel
              </button>
              <button
                className="btn-danger"
                onClick={confirmDelete}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? 'Deleting...' : 'Confirm Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Action Confirmation Dialog */}
      <ConfirmDialog
        isOpen={suspendConfirmUser !== null}
        title="Suspend user"
        message={suspendConfirmUser ? `Suspend ${suspendConfirmUser.email}? They lose access on every connected platform until restored.` : ''}
        confirmText="Suspend"
        variant="warning"
        onConfirm={confirmQuickSuspend}
        onCancel={() => { setSuspendConfirmUser(null); setSuspendError(null); }}
      >
        {suspendError && <p className="text-red-600" style={{ marginTop: 8 }}>{suspendError}</p>}
      </ConfirmDialog>
      <ConfirmDialog
        isOpen={quickRestoreError !== null}
        title="User not restored"
        message={quickRestoreError || ''}
        confirmText="OK"
        variant="danger"
        onConfirm={() => setQuickRestoreError(null)}
        onCancel={() => setQuickRestoreError(null)}
      />
      <ConfirmDialog
        isOpen={restoreNotice !== null}
        title="User re-created from snapshot"
        message={restoreNotice || ''}
        confirmText="OK"
        variant="info"
        onConfirm={() => setRestoreNotice(null)}
        onCancel={() => setRestoreNotice(null)}
      />
      <ConfirmDialog
        isOpen={restoreDeletedUser !== null}
        title="Restore deleted user"
        message={
          !restoreDeletedUser
            ? ''
            : restoreDeletedUser.googleWorkspaceId
              ? `Restore ${restoreDeletedUser.email}? A Google Workspace account is restored in Google as well. Within 20 days of deletion Google undeletes it; after that Helios re-creates it from the snapshot taken before it was removed (profile, groups, licence), with a one-time password.`
              : `Restore ${restoreDeletedUser.email} in Helios? They can sign in again with their existing password.`
        }
        confirmText="Restore"
        variant="info"
        onConfirm={confirmRestoreDeleted}
        onCancel={() => { setRestoreDeletedUser(null); setRestoreError(null); }}
      >
        {restoreError && <p className="text-red-600" style={{ marginTop: 8 }}>{restoreError}</p>}
      </ConfirmDialog>
      <ConfirmDialog
        isOpen={bulkConfirmAction !== null}
        title={
          bulkConfirmAction === 'activate'
            ? 'Activate Users'
            : bulkConfirmAction === 'suspend'
            ? 'Suspend Users'
            : 'Delete Users'
        }
        message={
          bulkConfirmAction === 'activate'
            ? `Are you sure you want to activate ${selectedUserIds.length} user(s)? They will regain access to the platform.`
            : bulkConfirmAction === 'suspend'
            ? `Are you sure you want to suspend ${selectedUserIds.length} user(s)? They will lose access until restored.`
            : `Delete ${selectedUserIds.length} user(s) in Helios? Helios keeps them for 30 days so they can be restored.`
        }
        variant={bulkConfirmAction === 'delete' ? 'danger' : bulkConfirmAction === 'suspend' ? 'warning' : 'info'}
        confirmText={
          bulkConfirmAction === 'activate'
            ? 'Activate'
            : bulkConfirmAction === 'suspend'
            ? 'Suspend'
            : 'Delete'
        }
        onConfirm={executeBulkAction}
        onCancel={() => setBulkConfirmAction(null)}
      >
        {bulkConfirmAction === 'delete' && selectedGoogleCount > 0 && (
          <GoogleDeleteChoice
            value={googleAction}
            onChange={setGoogleAction}
            googleCount={selectedGoogleCount}
            name="googleActionBulk"
          />
        )}
      </ConfirmDialog>
      <ConfirmDialog
        isOpen={bulkDeleteFailures !== null}
        title="Some people were not deleted"
        message={
          bulkDeleteFailures
            ? `${bulkDeleteFailures.length} could not be deleted. Nothing was changed for them in Helios or Google.`
            : ''
        }
        confirmText="OK"
        variant="warning"
        onConfirm={() => setBulkDeleteFailures(null)}
        onCancel={() => setBulkDeleteFailures(null)}
      >
        <ul style={{ marginTop: 8, paddingLeft: 18 }}>
          {(bulkDeleteFailures || []).map((f) => (
            <li key={f.email}><strong>{f.email}</strong>: {f.error}</li>
          ))}
        </ul>
      </ConfirmDialog>
    </div>
  );
}

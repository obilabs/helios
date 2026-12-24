import React, { useState, useMemo } from 'react';
import { Activity, Clock, Search, Download, Filter, ChevronLeft, ChevronRight, CheckCircle, XCircle, AlertCircle, AlertTriangle, User, Building2, Ticket, Loader2, Flag } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DataTable, createColumnHelper } from '../components/ui/DataTable';
import { useAuditLogs, useAuditLogActions } from '../hooks/queries/useAuditLogs';
import { auditLogsService } from '../services';
import type { AuditLog, ActorType, ActionResult, AuditLogFilters, AuditReview } from '../services';
import { usePermissions } from '../contexts/PermissionsContext';
import { auditResultBadge } from '../lib/auditResult';
import './AuditLogs.css';

const columnHelper = createColumnHelper<AuditLog>();

const RESULT_ICONS = { success: CheckCircle, failure: XCircle, blocked: AlertCircle, partial: AlertTriangle };
const getResultBadge = (result: ActionResult | undefined) => {
  const badge = auditResultBadge(result);
  return { icon: RESULT_ICONS[badge.kind], label: badge.label, className: badge.className };
};

const AuditLogs: React.FC = () => {
  const [searchTerm, setSearchTerm] = useState('');
  const [actionFilter, setActionFilter] = useState<string>('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [currentPage, setCurrentPage] = useState(1);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  // New filters for actor attribution
  const [actorTypeFilter, setActorTypeFilter] = useState<ActorType | ''>('');
  const [providerNameFilter, setProviderNameFilter] = useState('');
  const [reviewFilter, setReviewFilter] = useState<'' | 'open' | 'reviewed'>('');
  const [reviewError, setReviewError] = useState<string | null>(null);
  const { can } = usePermissions();
  const queryClient = useQueryClient();
  const [technicianFilter, setTechnicianFilter] = useState('');
  const [ticketReferenceFilter, setTicketReferenceFilter] = useState('');
  const [resultFilter, setResultFilter] = useState<ActionResult | ''>('');
  const [pendingSearch, setPendingSearch] = useState('');
  const itemsPerPage = 50;

  // Build filter params
  const filterParams: AuditLogFilters = useMemo(() => {
    const params: AuditLogFilters = {};
    if (actionFilter) params.action = actionFilter;
    if (startDate) params.start_date = startDate;
    if (endDate) params.end_date = endDate;
    if (searchTerm) params.search = searchTerm;
    if (actorTypeFilter) params.actor_type = actorTypeFilter;
    if (providerNameFilter) params.provider_name = providerNameFilter;
    if (technicianFilter) params.technician = technicianFilter;
    if (ticketReferenceFilter) params.ticket_reference = ticketReferenceFilter;
    if (resultFilter) params.outcome = resultFilter;
    if (reviewFilter) params.review = reviewFilter;
    return params;
  }, [actionFilter, startDate, endDate, searchTerm, actorTypeFilter, providerNameFilter, technicianFilter, ticketReferenceFilter, resultFilter, reviewFilter]);

  // TanStack Query hooks
  const { data, isLoading, error } = useAuditLogs({
    page: currentPage,
    pageSize: itemsPerPage,
    ...filterParams,
  });

  const { data: actionOptions = [] } = useAuditLogActions();

  const logs = data?.data ?? [];
  const hasMore = data?.hasMore ?? false;

  // Review state lives beside the log (the entries never change).
  const logIds = logs.map((log) => log.id);
  const { data: reviewRows = [] } = useQuery({
    queryKey: ['auditLogs', 'reviews', logIds],
    queryFn: () => auditLogsService.getReviews(logIds),
    enabled: logIds.length > 0,
  });
  const reviews = useMemo(() => {
    const byId = new Map<string, AuditReview>();
    for (const r of reviewRows) byId.set(r.audit_log_id, r);
    return byId;
  }, [reviewRows]);
  const canReview = can(['audit:read', 'security:write']);

  const markReviewed = async (id: string) => {
    try {
      setReviewError(null);
      await auditLogsService.review(id, { reviewed: true });
      await queryClient.invalidateQueries({ queryKey: ['auditLogs'] });
    } catch (err: any) {
      setReviewError(err.message || 'Failed to save the review');
    }
  };

  const handleSearch = () => {
    setSearchTerm(pendingSearch);
    setCurrentPage(1);
  };

  const handleExport = async () => {
    try {
      setExporting(true);
      setExportError(null);
      // The same filters as the table on screen, so the file matches it.
      await auditLogsService.exportAuditLogs(filterParams);
    } catch (err: any) {
      setExportError(err.message || 'Failed to export audit logs');
    } finally {
      setExporting(false);
    }
  };

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const getActionColor = (action: string) => {
    if (action.includes('create')) return 'action-create';
    if (action.includes('update') || action.includes('edit')) return 'action-update';
    if (action.includes('delete') || action.includes('remove')) return 'action-delete';
    if (action.includes('login') || action.includes('auth')) return 'action-auth';
    return 'action-default';
  };

  const getActorTypeBadge = (type: ActorType | undefined) => {
    switch (type) {
      case 'provider':
        return { label: 'Provider', className: 'actor-type-vendor' };
      case 'api_key':
        return { label: 'API key', className: 'actor-type-service' };
      case 'system':
        return { label: 'System', className: 'actor-type-service' };
      case 'account':
      default:
        return { label: 'Person', className: 'actor-type-internal' };
    }
  };

  // Define columns using TanStack Table
  const columns = useMemo(() => [
    columnHelper.accessor('created_at', {
      header: 'Timestamp',
      cell: ({ getValue }) => (
        <span className="timestamp-cell">{formatDate(getValue())}</span>
      ),
      size: 160,
    }),
    columnHelper.display({
      id: 'actor',
      header: 'Actor',
      cell: ({ row }) => {
        const log = row.original;
        const actorTypeBadge = getActorTypeBadge(log.actor_type);
        const audit = log.changes_after?._audit as Record<string, unknown> | undefined;
        // A provider's row names the provider first; the person is only as
        // the provider reported them.
        const isProvider = log.actor_type === 'provider';
        const actorTooltip = [
          isProvider ? log.actor_email && `Reported by the provider: ${log.actor_email}` : log.actor_email,
          typeof audit?.ticket_reference === 'string' && `Ticket: ${audit.ticket_reference}`,
        ].filter(Boolean).join('\n');
        const actorName = isProvider
          ? `${log.provider_name ?? 'Provider'}${log.actor_email ? ` (reported: ${log.actor_email})` : ''}`
          : log.actor_name;

        return (
          <div className="actor-cell" title={actorTooltip || undefined}>
            <span className={`actor-type-badge ${actorTypeBadge.className}`}>
              {actorTypeBadge.label}
            </span>
            <span className="actor-name">{actorName}</span>
          </div>
        );
      },
      size: 200,
    }),
    columnHelper.accessor('action', {
      header: 'Action',
      cell: ({ getValue }) => {
        const action = getValue();
        return (
          <span className={`action-badge ${getActionColor(action)}`}>
            {action}
          </span>
        );
      },
      size: 150,
    }),
    columnHelper.accessor('outcome', {
      header: 'Result',
      cell: ({ getValue }) => {
        const resultBadge = getResultBadge(getValue());
        const ResultIcon = resultBadge.icon;
        return (
          <span className={`result-badge ${resultBadge.className}`}>
            <ResultIcon size={12} />
            {resultBadge.label}
          </span>
        );
      },
      size: 100,
    }),
    columnHelper.display({
      id: 'resource',
      header: 'Resource',
      cell: ({ row }) => {
        const log = row.original;
        return log.target_type ? (
          <span className="resource-text" title={log.target_id || undefined}>
            {log.target_type}{log.target_name && `: ${log.target_name}`}
          </span>
        ) : '-';
      },
      size: 150,
    }),
    columnHelper.accessor('actor_ip', {
      header: 'IP Address',
      cell: ({ getValue }) => getValue() || '-',
      size: 120,
    }),
    columnHelper.display({
      id: 'review',
      header: 'Review',
      cell: ({ row }) => {
        const review = reviews.get(row.original.id);
        if (review?.reviewed_at) {
          return (
            <span className="result-badge result-success" title={review.reviewed_by_name ? `Reviewed by ${review.reviewed_by_name}` : undefined}>
              <CheckCircle size={12} />
              Reviewed
            </span>
          );
        }
        if (review?.flagged) {
          return (
            <span className="review-cell">
              <span className="result-badge result-partial">
                <Flag size={12} />
                Flagged
              </span>
              {canReview && (
                <button type="button" className="pagination-button" onClick={() => markReviewed(row.original.id)}>
                  Mark reviewed
                </button>
              )}
            </span>
          );
        }
        return '-';
      },
      size: 170,
    }),
  ], [reviews, canReview]);

  return (
    <div className="audit-logs-page">
      <div className="page-header">
        <div className="header-title-section">
          <h1>Audit Logs</h1>
          <p className="header-subtitle">View detailed activity logs for your organization</p>
        </div>
        <button
          onClick={handleExport}
          disabled={exporting || isLoading}
          className="export-button"
        >
          <Download size={16} />
          {exporting ? 'Exporting...' : 'Export CSV'}
        </button>
      </div>

      <div className="filters-section">
        <div className="search-bar">
          <Search size={16} className="search-icon" />
          <input
            type="text"
            placeholder="Search actions, targets, people or changes..."
            value={pendingSearch}
            onChange={(e) => setPendingSearch(e.target.value)}
            onKeyPress={(e) => e.key === 'Enter' && handleSearch()}
            className="search-input"
          />
          <button onClick={handleSearch} className="search-button">
            Search
          </button>
        </div>

        <div className="filters-row">
          <div className="filter-group">
            <label>
              <Filter size={14} />
              Action Type
            </label>
            <select
              value={actionFilter}
              onChange={(e) => {
                setActionFilter(e.target.value);
                setCurrentPage(1);
              }}
              className="filter-select"
            >
              <option value="">All Actions</option>
              {actionOptions.map((action) => (
                <option key={action} value={action}>
                  {action}
                </option>
              ))}
            </select>
          </div>

          <div className="filter-group">
            <label>
              <User size={14} />
              Actor Type
            </label>
            <select
              value={actorTypeFilter}
              onChange={(e) => {
                setActorTypeFilter(e.target.value as ActorType | '');
                setCurrentPage(1);
              }}
              className="filter-select"
            >
              <option value="">All Sources</option>
              <option value="account">People</option>
              <option value="api_key">API keys</option>
              <option value="provider">Providers</option>
              <option value="system">System</option>
            </select>
          </div>

          <div className="filter-group">
            <label>
              <CheckCircle size={14} />
              Result
            </label>
            <select
              value={resultFilter}
              onChange={(e) => {
                setResultFilter(e.target.value as ActionResult | '');
                setCurrentPage(1);
              }}
              className="filter-select"
            >
              <option value="">All Results</option>
              <option value="success">Success</option>
              <option value="partial">Partial</option>
              <option value="failure">Failure</option>
              <option value="blocked">Blocked</option>
            </select>
          </div>

          <div className="filter-group">
            <label>
              <Flag size={14} />
              Review
            </label>
            <select
              value={reviewFilter}
              onChange={(e) => {
                setReviewFilter(e.target.value as '' | 'open' | 'reviewed');
                setCurrentPage(1);
              }}
              className="filter-select"
            >
              <option value="">All Entries</option>
              <option value="open">Flagged, not reviewed</option>
              <option value="reviewed">Reviewed</option>
            </select>
          </div>

          <div className="filter-group">
            <label>
              <Clock size={14} />
              Start Date
            </label>
            <input
              type="datetime-local"
              value={startDate}
              onChange={(e) => {
                setStartDate(e.target.value);
                setCurrentPage(1);
              }}
              className="date-input"
            />
          </div>

          <div className="filter-group">
            <label>
              <Clock size={14} />
              End Date
            </label>
            <input
              type="datetime-local"
              value={endDate}
              onChange={(e) => {
                setEndDate(e.target.value);
                setCurrentPage(1);
              }}
              className="date-input"
            />
          </div>
        </div>

        {/* Provider filters - shown only when Providers is selected */}
        {actorTypeFilter === 'provider' && (
          <div className="filters-row vendor-filters">
            <div className="filter-group">
              <label>
                <Building2 size={14} />
                Provider
              </label>
              <input
                type="text"
                placeholder="Filter by provider..."
                value={providerNameFilter}
                onChange={(e) => {
                  setProviderNameFilter(e.target.value);
                  setCurrentPage(1);
                }}
                className="filter-input"
              />
            </div>

            <div className="filter-group">
              <label>
                <User size={14} />
                Technician
              </label>
              <input
                type="text"
                placeholder="Filter by technician..."
                value={technicianFilter}
                onChange={(e) => {
                  setTechnicianFilter(e.target.value);
                  setCurrentPage(1);
                }}
                className="filter-input"
              />
            </div>

            <div className="filter-group">
              <label>
                <Ticket size={14} />
                Ticket Reference
              </label>
              <input
                type="text"
                placeholder="Filter by ticket..."
                value={ticketReferenceFilter}
                onChange={(e) => {
                  setTicketReferenceFilter(e.target.value);
                  setCurrentPage(1);
                }}
                className="filter-input"
              />
            </div>
          </div>
        )}
      </div>

      {(error || exportError || reviewError) && (
        <div className="error-banner">
          <Activity size={16} />
          {(error as Error)?.message || exportError || reviewError}
        </div>
      )}

      {isLoading ? (
        <div className="loading-state">
          <Loader2 className="loading-spinner spin" size={32} />
          <p>Loading audit logs...</p>
        </div>
      ) : logs.length === 0 ? (
        <div className="empty-state">
          <Activity size={48} />
          <h3>No audit logs found</h3>
          <p>No activity logs match your current filters</p>
        </div>
      ) : (
        <>
          <DataTable
            data={logs}
            columns={columns}
            enableSorting={true}
            enableFiltering={false}
            enablePagination={false}
            rowHeight={48}
            emptyMessage="No audit logs found"
            getRowId={(row) => String(row.id)}
          />

          <div className="pagination">
            <button
              onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
              disabled={currentPage === 1}
              className="pagination-button"
            >
              <ChevronLeft size={16} />
              Previous
            </button>
            <span className="pagination-info">
              Page {currentPage}
            </span>
            <button
              onClick={() => setCurrentPage(p => p + 1)}
              disabled={!hasMore}
              className="pagination-button"
            >
              Next
              <ChevronRight size={16} />
            </button>
          </div>
        </>
      )}
    </div>
  );
};

export default AuditLogs;

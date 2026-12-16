/**
 * TanStack Query hooks for Audit Logs data
 */

import { useRef } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { auditLogsService } from '../../services';
import type { AuditLog, AuditLogFilters } from '../../services';

export type { AuditLog, AuditLogFilters };

const AUDIT_LOGS_KEY = 'auditLogs';

interface UseAuditLogsParams extends AuditLogFilters {
  page?: number;
  pageSize?: number;
}

interface AuditLogsResponse {
  data: AuditLog[];
  hasMore: boolean;
}

/**
 * Hook to fetch audit logs with TanStack Query
 * Supports server-side pagination: the list is paged by cursor (core
 * audit_logs.list), so the cursor that reaches each page is kept as pages
 * are read. Pages are reached one after another (Next / Previous).
 */
export function useAuditLogs(params: UseAuditLogsParams = {}) {
  const { page = 1, pageSize = 50, ...filters } = params;
  /** `<filters>|<page>` -> the cursor that reads that page. */
  const cursors = useRef(new Map<string, string>());
  const filterKey = JSON.stringify({ pageSize, ...filters });

  return useQuery({
    queryKey: [AUDIT_LOGS_KEY, { page, pageSize, ...filters }],
    queryFn: async (): Promise<AuditLogsResponse> => {
      const cursor = page > 1 ? cursors.current.get(`${filterKey}|${page}`) : undefined;
      if (page > 1 && !cursor) return { data: [], hasMore: false };

      const response = await auditLogsService.getAuditLogs({ ...filters, limit: pageSize, cursor });
      if (response.next_cursor) cursors.current.set(`${filterKey}|${page + 1}`, response.next_cursor);

      return {
        data: response.data,
        hasMore: response.next_cursor !== null,
      };
    },
    placeholderData: keepPreviousData,
    staleTime: 30 * 1000, // 30 seconds - audit logs should be fresher
  });
}

/**
 * Hook to get unique action types for filtering
 */
export function useAuditLogActions() {
  return useQuery({
    queryKey: [AUDIT_LOGS_KEY, 'actions'],
    queryFn: async () => {
      // Fetch a sample of logs to get unique actions
      const response = await auditLogsService.getAuditLogs({ limit: 500 });
      const actions = Array.from(new Set(response.data.map(log => log.action))).sort();
      return actions;
    },
    staleTime: 5 * 60 * 1000, // 5 minutes
  });
}

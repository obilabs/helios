/**
 * TanStack Query hooks for Scheduled Actions data
 */

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  actionLogs,
  approveScheduledAction,
  cancelScheduledAction,
  listScheduledActions,
  rejectScheduledAction,
} from '../../lib/lifecycleApi';

export interface ScheduledAction {
  id: string;
  person_id?: string;
  target_email?: string;
  target_first_name?: string;
  target_last_name?: string;
  action_type: 'onboard' | 'offboard' | 'suspend' | 'unsuspend' | 'delete' | 'restore' | 'manual';
  onboarding_template_id?: string;
  offboarding_template_id?: string;
  template_name?: string;
  scheduled_for: string;
  is_recurring: boolean;
  recurrence_interval?: 'daily' | 'weekly' | 'monthly';
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled';
  total_steps: number;
  completed_steps: number;
  current_step?: string;
  error_message?: string;
  requires_approval: boolean;
  approved_by?: string;
  approved_at?: string;
  rejected_by?: string;
  rejected_at?: string;
  rejection_reason?: string;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface ActionLog {
  id: string;
  action_step: string;
  step_description?: string;
  step_order: number;
  status: 'success' | 'failed' | 'pending' | 'skipped' | 'warning';
  duration_ms?: number;
  error_message?: string;
  executed_at?: string;
  details?: Record<string, unknown>;
}

export interface ScheduledActionsFilters {
  status?: string;
  actionType?: string;
  search?: string;
}

const SCHEDULED_ACTIONS_KEY = 'scheduledActions';

// Reads and steps go through lib/lifecycleApi (core's reply shapes); a
// refusal throws ApiError with the server's message.

function fetchScheduledActions(filters: ScheduledActionsFilters): Promise<ScheduledAction[]> {
  return listScheduledActions<ScheduledAction>({
    status: filters.status && filters.status !== 'all' ? filters.status : undefined,
    action_type: filters.actionType && filters.actionType !== 'all' ? filters.actionType : undefined,
  });
}

function fetchActionLogs(actionId: string): Promise<ActionLog[]> {
  return actionLogs<ActionLog>(actionId);
}

async function cancelAction(actionId: string, reason?: string): Promise<void> {
  await cancelScheduledAction(actionId, reason);
}

async function approveAction(actionId: string, notes?: string): Promise<void> {
  await approveScheduledAction(actionId, notes);
}

async function rejectAction(actionId: string, reason: string): Promise<void> {
  await rejectScheduledAction(actionId, reason);
}

/**
 * Hook to fetch scheduled actions with TanStack Query
 */
export function useScheduledActions(filters: ScheduledActionsFilters = {}) {
  return useQuery({
    queryKey: [SCHEDULED_ACTIONS_KEY, filters],
    queryFn: () => fetchScheduledActions(filters),
    select: (data) => {
      // Apply client-side search filtering
      if (!filters.search) return data;
      const query = filters.search.toLowerCase();
      return data.filter((action) => {
        const targetName = `${action.target_first_name || ''} ${action.target_last_name || ''}`.toLowerCase();
        return targetName.includes(query) || action.target_email?.toLowerCase().includes(query);
      });
    },
    staleTime: 30 * 1000, // 30 seconds
  });
}

/**
 * Hook to fetch action logs for a specific action
 */
export function useActionLogs(actionId: string | null) {
  return useQuery({
    queryKey: [SCHEDULED_ACTIONS_KEY, 'logs', actionId],
    queryFn: () => fetchActionLogs(actionId!),
    enabled: !!actionId,
    staleTime: 10 * 1000, // 10 seconds
  });
}

/**
 * Hook to cancel an action
 */
export function useCancelAction() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ actionId, reason }: { actionId: string; reason?: string }) =>
      cancelAction(actionId, reason),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [SCHEDULED_ACTIONS_KEY] });
    },
  });
}

/**
 * Hook to approve an action
 */
export function useApproveAction() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ actionId, notes }: { actionId: string; notes?: string }) =>
      approveAction(actionId, notes),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [SCHEDULED_ACTIONS_KEY] });
    },
  });
}

/**
 * Hook to reject an action
 */
export function useRejectAction() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ actionId, reason }: { actionId: string; reason: string }) =>
      rejectAction(actionId, reason),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [SCHEDULED_ACTIONS_KEY] });
    },
  });
}

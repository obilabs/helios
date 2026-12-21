import { api, apiPage } from '../config/api';

export type SecurityEvent = {
  id: string;
  event_type: string;
  severity: 'info' | 'warning' | 'critical';
  user_id?: string;
  user_email?: string;
  title: string;
  description: string;
  details?: any;
  source: string;
  acknowledged: boolean;
  acknowledged_by?: string;
  acknowledged_at?: string;
  created_at: string;
}

/** One page of events, newest first, and the cursor of the next (null at the end). */
export type SecurityEventsPage = {
  data: SecurityEvent[];
  next_cursor: string | null;
}

const BASE = '/api/v1/organization/security-events';

/** At most this many unacknowledged events are counted; past it the count reads "500+". */
export const UNACKNOWLEDGED_COUNT_LIMIT = 500;

export const securityEventsService = {
  async getSecurityEvents(params?: {
    severity?: string;
    acknowledged?: boolean;
    limit?: number;
    cursor?: string | null;
  }): Promise<SecurityEventsPage> {
    const queryParams = new URLSearchParams();

    if (params?.severity) queryParams.append('severity', params.severity);
    if (params?.acknowledged !== undefined) queryParams.append('acknowledged', params.acknowledged.toString());
    if (params?.limit) queryParams.append('limit', params.limit.toString());
    if (params?.cursor) queryParams.append('cursor', params.cursor);

    return apiPage<SecurityEvent>(`${BASE}?${queryParams.toString()}`);
  },

  /**
   * How many events are not yet acknowledged: `count`, and `more` when there
   * are more than UNACKNOWLEDGED_COUNT_LIMIT (the count is then a lower bound).
   */
  async countUnacknowledged(): Promise<{ count: number; more: boolean }> {
    const page = await apiPage<SecurityEvent>(`${BASE}?acknowledged=false&limit=${UNACKNOWLEDGED_COUNT_LIMIT}`);
    return { count: page.data.length, more: page.next_cursor !== null };
  },

  async acknowledgeEvent(eventId: string, note?: string): Promise<{ id: string; acknowledged: boolean }> {
    return api(`${BASE}/${encodeURIComponent(eventId)}/acknowledge`, { method: 'PATCH', json: { note } });
  },
};

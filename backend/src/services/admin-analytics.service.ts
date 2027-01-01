/**
 * Admin Analytics Service
 *
 * Provides organization-wide email engagement analytics for administrators.
 * Aggregates data across all users for team performance insights.
 *
 * A failed query throws: the route answers a 500 and the screen says the
 * figures could not be read, never a zero that was not measured.
 */

import { db } from '../database/connection.js';

export interface TopPerformer {
  person_id: string;
  name: string;
  email: string;
  department: string | null;
  opens: number;
  unique_opens: number;
}

export interface DepartmentStats {
  department: string;
  opens: number;
  unique_opens: number;
  person_count: number;
  avg_opens_per_person: number;
}

export interface OrgDailyStats {
  date: string;
  total_opens: number;
  unique_opens: number;
  active_person_count: number;
}

export interface OrgAnalytics {
  total_opens: number;
  unique_opens: number;
  active_person_count: number;
  tracked_person_count: number;
  top_performers: TopPerformer[];
  by_department: DepartmentStats[];
  daily_stats: OrgDailyStats[];
}

class AdminAnalyticsService {
  /**
   * Get comprehensive organization-wide stats
   */
  async getOrganizationStats(organizationId: string, days: number = 30): Promise<OrgAnalytics> {
    const [
      summary,
      topPerformers,
      byDepartment,
      dailyStats,
      trackedUsers,
    ] = await Promise.all([
      this.getOrgSummary(organizationId, days),
      this.getTopPerformers(organizationId, days),
      this.getDepartmentBreakdown(organizationId, days),
      this.getOrgDailyStats(organizationId, days),
      this.getTrackedUserCount(organizationId),
    ]);

    return {
      total_opens: summary.total_opens,
      unique_opens: summary.unique_opens,
      active_person_count: summary.active_person_count,
      tracked_person_count: trackedUsers,
      top_performers: topPerformers,
      by_department: byDepartment,
      daily_stats: dailyStats,
    };
  }

  /**
   * Get organization summary stats
   */
  private async getOrgSummary(
    organizationId: string,
    days: number
  ): Promise<{ total_opens: number; unique_opens: number; active_person_count: number }> {
    const result = await db.query(
      `SELECT
         COUNT(*) as total_opens,
         COUNT(*) FILTER (WHERE ste.is_unique) as unique_opens,
         COUNT(DISTINCT ste.user_id) as active_users
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       WHERE ou.organization_id = $1
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2`,
      [organizationId, days]
    );

    return {
      total_opens: parseInt(result.rows[0].total_opens, 10),
      unique_opens: parseInt(result.rows[0].unique_opens, 10),
      active_person_count: parseInt(result.rows[0].active_users, 10),
    };
  }

  /**
   * Get top performers by email opens
   */
  private async getTopPerformers(
    organizationId: string,
    days: number,
    limit: number = 10
  ): Promise<TopPerformer[]> {
    const result = await db.query(
      `SELECT
         ou.id as user_id,
         COALESCE(ou.first_name || ' ' || ou.last_name, ou.email) as name,
         ou.email,
         d.name as department,
         COUNT(*) as opens,
         COUNT(*) FILTER (WHERE ste.is_unique) as unique_opens
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       LEFT JOIN departments d ON ou.department_id = d.id
       WHERE ou.organization_id = $1 AND ou.deleted_at IS NULL
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2
       GROUP BY ou.id, ou.first_name, ou.last_name, ou.email, d.name
       ORDER BY opens DESC
       LIMIT $3`,
      [organizationId, days, limit]
    );

    return result.rows.map((row: any) => ({
      person_id: row.user_id,
      name: row.name,
      email: row.email,
      department: row.department,
      opens: parseInt(row.opens, 10),
      unique_opens: parseInt(row.unique_opens, 10),
    }));
  }

  /**
   * Get stats broken down by department
   */
  private async getDepartmentBreakdown(
    organizationId: string,
    days: number
  ): Promise<DepartmentStats[]> {
    const result = await db.query(
      `SELECT
         COALESCE(d.name, 'Unassigned') as department,
         COUNT(*) as opens,
         COUNT(*) FILTER (WHERE ste.is_unique) as unique_opens,
         COUNT(DISTINCT ou.id) as users
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       LEFT JOIN departments d ON ou.department_id = d.id
       WHERE ou.organization_id = $1
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2
       GROUP BY d.name
       ORDER BY opens DESC`,
      [organizationId, days]
    );

    return result.rows.map((row: any) => {
      const opens = parseInt(row.opens, 10);
      const users = parseInt(row.users, 10);
      return {
        department: row.department,
        opens,
        unique_opens: parseInt(row.unique_opens, 10),
        person_count: users,
        avg_opens_per_person: users > 0 ? Math.round((opens / users) * 10) / 10 : 0,
      };
    });
  }

  /**
   * Get daily stats for the organization
   */
  private async getOrgDailyStats(
    organizationId: string,
    days: number
  ): Promise<OrgDailyStats[]> {
    const result = await db.query(
      `SELECT
         DATE(ste.timestamp) as date,
         COUNT(*) as total_opens,
         COUNT(*) FILTER (WHERE ste.is_unique) as unique_opens,
         COUNT(DISTINCT ste.user_id) as active_users
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       WHERE ou.organization_id = $1
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2
       GROUP BY DATE(ste.timestamp)
       ORDER BY DATE(ste.timestamp) DESC`,
      [organizationId, days]
    );

    return result.rows.map((row: any) => ({
      date: row.date.toISOString().split('T')[0],
      total_opens: parseInt(row.total_opens, 10),
      unique_opens: parseInt(row.unique_opens, 10),
      active_person_count: parseInt(row.active_users, 10),
    }));
  }

  /**
   * Get count of users with tracking tokens
   */
  private async getTrackedUserCount(organizationId: string): Promise<number> {
    const result = await db.query(
      `SELECT COUNT(*) as count
       FROM signature_user_tracking
       WHERE organization_id = $1
       AND is_active = true`,
      [organizationId]
    );

    return parseInt(result.rows[0].count, 10);
  }

  /**
   * Get engagement trend comparison (this period vs previous period)
   */
  async getEngagementTrend(
    organizationId: string,
    days: number = 7
  ): Promise<{
    current_period: { opens: number; unique_opens: number; active_person_count: number };
    previous_period: { opens: number; unique_opens: number; active_person_count: number };
    trend: { opens: number; unique_opens: number; active_person_count: number };
  }> {
    const currentResult = await db.query(
      `SELECT
         COUNT(*) as opens,
         COUNT(*) FILTER (WHERE ste.is_unique) as unique_opens,
         COUNT(DISTINCT ste.user_id) as active_users
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       WHERE ou.organization_id = $1
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2`,
      [organizationId, days]
    );

    const previousResult = await db.query(
      `SELECT
         COUNT(*) as opens,
         COUNT(*) FILTER (WHERE ste.is_unique) as unique_opens,
         COUNT(DISTINCT ste.user_id) as active_users
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       WHERE ou.organization_id = $1
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * ($2 * 2)
       AND ste.timestamp < NOW() - INTERVAL '1 day' * $2`,
      [organizationId, days]
    );

    const current = {
      opens: parseInt(currentResult.rows[0].opens, 10),
      unique_opens: parseInt(currentResult.rows[0].unique_opens, 10),
      active_person_count: parseInt(currentResult.rows[0].active_users, 10),
    };

    const previous = {
      opens: parseInt(previousResult.rows[0].opens, 10),
      unique_opens: parseInt(previousResult.rows[0].unique_opens, 10),
      active_person_count: parseInt(previousResult.rows[0].active_users, 10),
    };

    const calculateTrend = (curr: number, prev: number): number => {
      if (prev === 0) return curr > 0 ? 100 : 0;
      return Math.round(((curr - prev) / prev) * 100);
    };

    return {
      current_period: current,
      previous_period: previous,
      trend: {
        opens: calculateTrend(current.opens, previous.opens),
        unique_opens: calculateTrend(current.unique_opens, previous.unique_opens),
        active_person_count: calculateTrend(current.active_person_count, previous.active_person_count),
      },
    };
  }

  /**
   * Get peak engagement hours across the organization
   */
  async getOrgPeakHours(
    organizationId: string,
    days: number = 30
  ): Promise<Array<{ hour: number; day: string; avg_opens: number }>> {
    const result = await db.query(
      `SELECT
         EXTRACT(DOW FROM ste.timestamp) as day_of_week,
         EXTRACT(HOUR FROM ste.timestamp) as hour,
         COUNT(*) as open_count
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       WHERE ou.organization_id = $1
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2
       GROUP BY EXTRACT(DOW FROM ste.timestamp), EXTRACT(HOUR FROM ste.timestamp)
       ORDER BY open_count DESC, day_of_week, hour
       LIMIT 10`,
      [organizationId, days]
    );

    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

    return result.rows.map((row: any) => ({
      hour: parseInt(row.hour, 10),
      day: dayNames[parseInt(row.day_of_week, 10)],
      avg_opens: parseInt(row.open_count, 10),
    }));
  }

  /**
   * Get device distribution across the organization
   */
  async getOrgDeviceStats(
    organizationId: string,
    days: number = 30
  ): Promise<{ desktop: number; mobile: number; tablet: number; total: number }> {
    const result = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE ste.device_type = 'desktop') as desktop,
         COUNT(*) FILTER (WHERE ste.device_type = 'mobile') as mobile,
         COUNT(*) FILTER (WHERE ste.device_type = 'tablet') as tablet,
         COUNT(*) as total
       FROM signature_tracking_events ste
       JOIN person_directory ou ON ste.user_id = ou.id
       WHERE ou.organization_id = $1
       AND ste.tracking_type = 'user'
       AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2`,
      [organizationId, days]
    );

    return {
      desktop: parseInt(result.rows[0].desktop, 10),
      mobile: parseInt(result.rows[0].mobile, 10),
      tablet: parseInt(result.rows[0].tablet, 10),
      total: parseInt(result.rows[0].total, 10),
    };
  }

  /**
   * Get users with no engagement (potential issues or inactive)
   */
  async getInactiveTrackedUsers(
    organizationId: string,
    days: number = 30,
    page: { limit: number; offset: number } = { limit: 50, offset: 0 }
  ): Promise<Array<{ person_id: string; name: string; email: string; last_activity: Date | null }>> {
    const result = await db.query(
      `SELECT
         ou.id as user_id,
         COALESCE(ou.first_name || ' ' || ou.last_name, ou.email) as name,
         ou.email,
         (
           SELECT MAX(timestamp)
           FROM signature_tracking_events ste
           WHERE ste.user_id = ou.id AND ste.tracking_type = 'user'
         ) as last_activity
       FROM person_directory ou
       JOIN signature_user_tracking sut ON ou.id = sut.user_id
       WHERE ou.organization_id = $1
       AND sut.is_active = true
       AND NOT EXISTS (
         SELECT 1 FROM signature_tracking_events ste
         WHERE ste.user_id = ou.id
         AND ste.tracking_type = 'user'
         AND ste.timestamp >= NOW() - INTERVAL '1 day' * $2
       )
       ORDER BY last_activity NULLS LAST, ou.id
       LIMIT $3 OFFSET $4`,
      [organizationId, days, page.limit, page.offset]
    );

    return result.rows.map((row: any) => ({
      person_id: row.user_id,
      name: row.name,
      email: row.email,
      last_activity: row.last_activity,
    }));
  }
}

// Export singleton instance
export const adminAnalyticsService = new AdminAnalyticsService();

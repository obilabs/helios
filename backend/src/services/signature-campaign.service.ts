/**
 * Signature Campaign Service
 *
 * Handles CRUD operations for signature campaigns,
 * campaign scheduling, audience resolution, and tracking.
 */

import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { CampaignRefusal, endBeforeStart, noSuchTemplate, wrongStatus } from '../lib/campaign-refusal.js';

// ==========================================
// TYPES
// ==========================================

export type CampaignStatus = 'draft' | 'scheduled' | 'active' | 'paused' | 'completed' | 'cancelled';

export interface SignatureCampaign {
  id: string;
  organization_id: string;
  name: string;
  description?: string;
  template_id: string;
  banner_url?: string;
  banner_link?: string;
  banner_alt_text?: string;
  start_date: Date;
  end_date: Date;
  timezone: string;
  tracking_enabled: boolean;
  tracking_options: {
    opens: boolean;
    unique: boolean;
    geo: boolean;
  };
  status: CampaignStatus;
  auto_revert: boolean;
  created_by?: string;
  created_at: Date;
  updated_at: Date;
  launched_at?: Date;
  completed_at?: Date;
}

export interface CampaignWithDetails extends SignatureCampaign {
  template_name: string;
  template_status: string;
  created_by_name?: string;
  created_by_email?: string;
  assignment_count: number;
  enrolled_person_count: number;
}

export interface CreateCampaignDTO {
  name: string;
  description?: string;
  templateId: string;
  bannerUrl?: string;
  bannerLink?: string;
  bannerAltText?: string;
  startDate: Date | string;
  endDate: Date | string;
  timezone?: string;
  trackingEnabled?: boolean;
  trackingOptions?: {
    opens?: boolean;
    unique?: boolean;
    geo?: boolean;
  };
  autoRevert?: boolean;
}

export interface UpdateCampaignDTO {
  name?: string;
  description?: string;
  templateId?: string;
  bannerUrl?: string;
  bannerLink?: string;
  bannerAltText?: string;
  startDate?: Date | string;
  endDate?: Date | string;
  timezone?: string;
  trackingEnabled?: boolean;
  trackingOptions?: {
    opens?: boolean;
    unique?: boolean;
    geo?: boolean;
  };
  status?: CampaignStatus;
  autoRevert?: boolean;
}

export interface CampaignAssignment {
  id: string;
  campaign_id: string;
  assignment_type: 'user' | 'group' | 'dynamic_group' | 'department' | 'ou' | 'organization';
  target_id?: string;
  target_value?: string;
  created_at: Date;
}

export interface CampaignStats {
  total_opens: number;
  unique_opens: number;
  unique_recipients: number;
  top_performer_person_id?: string;
  top_performer_opens?: number;
}

interface CampaignRow {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  template_id: string;
  banner_url: string | null;
  banner_link: string | null;
  banner_alt_text: string | null;
  start_date: Date;
  end_date: Date;
  timezone: string;
  tracking_enabled: boolean;
  tracking_options: Record<string, boolean>;
  status: CampaignStatus;
  auto_revert: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  launched_at: Date | null;
  completed_at: Date | null;
}

interface CampaignRowWithDetails extends CampaignRow {
  template_name: string;
  template_status: string;
  created_by_name: string | null;
  created_by_email: string | null;
  assignment_count: number;
  enrolled_user_count: number;
}

// ==========================================
// SERVICE CLASS
// ==========================================

/** The assignment `ca` is not one made to somebody who was deleted. */
const NOT_DELETED = 'NOT EXISTS (SELECT 1 FROM people gone WHERE gone.id = ca.target_id AND gone.deleted_at IS NOT NULL)';

class SignatureCampaignService {
  // ==========================================
  // CAMPAIGN CRUD OPERATIONS
  // ==========================================

  /**
   * Get all campaigns for an organization
   */
  async getCampaigns(
    organizationId: string,
    options: {
      status?: CampaignStatus | CampaignStatus[];
      templateId?: string;
      includeDetails?: boolean;
      /** One page: `limit` rows from `offset` (the route asks for one more than it sends). */
      page?: { limit: number; offset: number };
    } = {}
  ): Promise<SignatureCampaign[] | CampaignWithDetails[]> {
    const values: unknown[] = [organizationId];
    let paramIndex = 2;

    let query: string;

    if (options.includeDetails) {
      query = `
        SELECT
          sc.*,
          st.name AS template_name,
          st.status AS template_status,
          u.first_name || ' ' || u.last_name AS created_by_name,
          u.email AS created_by_email,
          (SELECT COUNT(*) FROM campaign_assignments ca WHERE ca.campaign_id = sc.id)::integer AS assignment_count,
          (SELECT COUNT(*) FROM signature_tracking_pixels stp WHERE stp.campaign_id = sc.id)::integer AS enrolled_user_count
        FROM signature_campaigns sc
        JOIN signature_templates st ON st.id = sc.template_id
        LEFT JOIN person_directory u ON u.id = sc.created_by
        WHERE sc.organization_id = $1
      `;
    } else {
      query = `
        SELECT sc.*
        FROM signature_campaigns sc
        WHERE sc.organization_id = $1
      `;
    }

    // Filter by status
    if (options.status) {
      if (Array.isArray(options.status)) {
        query += ` AND sc.status = ANY($${paramIndex}::text[])`;
        values.push(options.status);
      } else {
        query += ` AND sc.status = $${paramIndex}`;
        values.push(options.status);
      }
      paramIndex++;
    }

    // Filter by template
    if (options.templateId) {
      query += ` AND sc.template_id = $${paramIndex}`;
      values.push(options.templateId);
      paramIndex++;
    }

    // The id breaks ties, so pages neither overlap nor skip a row.
    query += ` ORDER BY sc.start_date DESC, sc.created_at DESC, sc.id`;
    if (options.page) {
      query += ` LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
      values.push(options.page.limit, options.page.offset);
    }

    const result = await db.query(query, values);

    if (options.includeDetails) {
      return result.rows.map((row: CampaignRowWithDetails) =>
        this.mapRowToCampaignWithDetails(row)
      );
    }

    return result.rows.map((row: CampaignRow) => this.mapRowToCampaign(row));
  }

  /**
   * Get a single campaign by ID
   */
  async getCampaign(
    id: string,
    includeDetails: boolean = false
  ): Promise<SignatureCampaign | CampaignWithDetails | null> {
    let query: string;

    if (includeDetails) {
      query = `
        SELECT
          sc.*,
          st.name AS template_name,
          st.status AS template_status,
          u.first_name || ' ' || u.last_name AS created_by_name,
          u.email AS created_by_email,
          (SELECT COUNT(*) FROM campaign_assignments ca WHERE ca.campaign_id = sc.id)::integer AS assignment_count,
          (SELECT COUNT(*) FROM signature_tracking_pixels stp WHERE stp.campaign_id = sc.id)::integer AS enrolled_user_count
        FROM signature_campaigns sc
        JOIN signature_templates st ON st.id = sc.template_id
        LEFT JOIN person_directory u ON u.id = sc.created_by
        WHERE sc.id = $1
      `;
    } else {
      query = 'SELECT * FROM signature_campaigns WHERE id = $1';
    }

    const result = await db.query(query, [id]);

    if (result.rows.length === 0) return null;

    if (includeDetails) {
      return this.mapRowToCampaignWithDetails(result.rows[0]);
    }

    return this.mapRowToCampaign(result.rows[0]);
  }

  /**
   * Create a new campaign
   */
  async createCampaign(
    organizationId: string,
    data: CreateCampaignDTO,
    createdBy?: string
  ): Promise<SignatureCampaign> {
    // Validate dates
    const startDate = new Date(data.startDate);
    const endDate = new Date(data.endDate);

    if (endDate <= startDate) {
      throw endBeforeStart();
    }

    // Validate template exists
    const templateCheck = await db.query(
      'SELECT id FROM signature_templates WHERE id = $1 AND organization_id = $2',
      [data.templateId, organizationId]
    );

    if (templateCheck.rows.length === 0) {
      throw noSuchTemplate();
    }

    // Determine initial status based on start date
    const now = new Date();
    let status: CampaignStatus = 'draft';
    if (startDate <= now && endDate > now) {
      status = 'scheduled'; // Will be activated by scheduler
    } else if (startDate > now) {
      status = 'scheduled';
    }

    const trackingOptions = {
      opens: data.trackingOptions?.opens ?? true,
      unique: data.trackingOptions?.unique ?? true,
      geo: data.trackingOptions?.geo ?? true,
    };

    const result = await db.query(
      `INSERT INTO signature_campaigns (
        organization_id,
        name,
        description,
        template_id,
        banner_url,
        banner_link,
        banner_alt_text,
        start_date,
        end_date,
        timezone,
        tracking_enabled,
        tracking_options,
        status,
        auto_revert,
        created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *`,
      [
        organizationId,
        data.name,
        data.description || null,
        data.templateId,
        data.bannerUrl || null,
        data.bannerLink || null,
        data.bannerAltText || null,
        startDate,
        endDate,
        data.timezone || 'UTC',
        data.trackingEnabled ?? true,
        JSON.stringify(trackingOptions),
        status,
        data.autoRevert ?? true,
        createdBy || null,
      ]
    );

    const campaign = this.mapRowToCampaign(result.rows[0]);

    logger.info('Created signature campaign', {
      campaignId: campaign.id,
      name: campaign.name,
      templateId: data.templateId,
      organizationId,
    });

    return campaign;
  }

  /**
   * Update an existing campaign
   */
  async updateCampaign(
    id: string,
    data: UpdateCampaignDTO
  ): Promise<SignatureCampaign | null> {
    const existing = await this.getCampaign(id);
    if (!existing) return null;

    // Validate dates if provided
    if (data.startDate || data.endDate) {
      const startDate = new Date(data.startDate || existing.start_date);
      const endDate = new Date(data.endDate || existing.end_date);

      if (endDate <= startDate) {
        throw endBeforeStart();
      }
    }

    // Validate template if provided
    if (data.templateId) {
      const templateCheck = await db.query(
        'SELECT id FROM signature_templates WHERE id = $1 AND organization_id = $2',
        [data.templateId, existing.organization_id]
      );

      if (templateCheck.rows.length === 0) {
        throw noSuchTemplate();
      }
    }

    // Build dynamic update query
    const updates: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (data.name !== undefined) {
      updates.push(`name = $${paramIndex++}`);
      values.push(data.name);
    }
    if (data.description !== undefined) {
      updates.push(`description = $${paramIndex++}`);
      values.push(data.description);
    }
    if (data.templateId !== undefined) {
      updates.push(`template_id = $${paramIndex++}`);
      values.push(data.templateId);
    }
    if (data.bannerUrl !== undefined) {
      updates.push(`banner_url = $${paramIndex++}`);
      values.push(data.bannerUrl);
    }
    if (data.bannerLink !== undefined) {
      updates.push(`banner_link = $${paramIndex++}`);
      values.push(data.bannerLink);
    }
    if (data.bannerAltText !== undefined) {
      updates.push(`banner_alt_text = $${paramIndex++}`);
      values.push(data.bannerAltText);
    }
    if (data.startDate !== undefined) {
      updates.push(`start_date = $${paramIndex++}`);
      values.push(new Date(data.startDate));
    }
    if (data.endDate !== undefined) {
      updates.push(`end_date = $${paramIndex++}`);
      values.push(new Date(data.endDate));
    }
    if (data.timezone !== undefined) {
      updates.push(`timezone = $${paramIndex++}`);
      values.push(data.timezone);
    }
    if (data.trackingEnabled !== undefined) {
      updates.push(`tracking_enabled = $${paramIndex++}`);
      values.push(data.trackingEnabled);
    }
    if (data.trackingOptions !== undefined) {
      updates.push(`tracking_options = $${paramIndex++}`);
      values.push(JSON.stringify({
        opens: data.trackingOptions.opens ?? existing.tracking_options.opens,
        unique: data.trackingOptions.unique ?? existing.tracking_options.unique,
        geo: data.trackingOptions.geo ?? existing.tracking_options.geo,
      }));
    }
    if (data.status !== undefined) {
      updates.push(`status = $${paramIndex++}`);
      values.push(data.status);
    }
    if (data.autoRevert !== undefined) {
      updates.push(`auto_revert = $${paramIndex++}`);
      values.push(data.autoRevert);
    }

    if (updates.length === 0) {
      return existing;
    }

    values.push(id);
    const result = await db.query(
      `UPDATE signature_campaigns SET ${updates.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values
    );

    if (result.rows.length === 0) return null;

    const campaign = this.mapRowToCampaign(result.rows[0]);

    logger.info('Updated signature campaign', {
      campaignId: id,
      updates: Object.keys(data),
    });

    return campaign;
  }

  /**
   * Delete a campaign
   */
  async deleteCampaign(id: string): Promise<boolean> {
    const existing = await this.getCampaign(id);
    if (!existing) return false;

    // Can't delete active campaigns - must cancel first
    if (existing.status === 'active') {
      throw new CampaignRefusal(409, 'campaign_active', 'An active campaign has to be cancelled before it is deleted.');
    }

    const result = await db.query(
      'DELETE FROM signature_campaigns WHERE id = $1 RETURNING id',
      [id]
    );

    if (result.rows.length > 0) {
      logger.info('Deleted signature campaign', { campaignId: id });
      return true;
    }

    return false;
  }

  // ==========================================
  // CAMPAIGN LIFECYCLE OPERATIONS
  // ==========================================

  /**
   * Launch a campaign (transition from scheduled to active)
   */
  async launchCampaign(id: string): Promise<SignatureCampaign | null> {
    const campaign = await this.getCampaign(id);
    if (!campaign) return null;

    if (campaign.status !== 'draft' && campaign.status !== 'scheduled') {
      throw wrongStatus('Only a draft or scheduled campaign can be launched.');
    }

    // A campaign whose start date has not arrived stays (or becomes) scheduled.
    // The scheduler activates it at its start date and queues its users for a
    // signature sync. Marking it active early applied nothing, because a
    // campaign only counts between its start and end dates, and then nothing
    // queued its users when the start date came.
    const result = await db.query(
      `UPDATE signature_campaigns
       SET status = CASE WHEN start_date > NOW() THEN 'scheduled' ELSE 'active' END,
           launched_at = CASE WHEN start_date > NOW() THEN launched_at ELSE NOW() END
       WHERE id = $1
       RETURNING *`,
      [id]
    );

    if (result.rows.length === 0) return null;

    logger.info('Launched signature campaign', { campaignId: id, status: result.rows[0].status });

    return this.mapRowToCampaign(result.rows[0]);
  }

  /**
   * Pause an active campaign
   */
  async pauseCampaign(id: string): Promise<SignatureCampaign | null> {
    const campaign = await this.getCampaign(id);
    if (!campaign) return null;

    if (campaign.status !== 'active') {
      throw wrongStatus('Only an active campaign can be paused.');
    }

    const result = await db.query(
      `UPDATE signature_campaigns SET status = 'paused' WHERE id = $1 RETURNING *`,
      [id]
    );

    if (result.rows.length === 0) return null;

    logger.info('Paused signature campaign', { campaignId: id });

    return this.mapRowToCampaign(result.rows[0]);
  }

  /**
   * Resume a paused campaign
   */
  async resumeCampaign(id: string): Promise<SignatureCampaign | null> {
    const campaign = await this.getCampaign(id);
    if (!campaign) return null;

    if (campaign.status !== 'paused') {
      throw wrongStatus('Only a paused campaign can be resumed.');
    }

    // Check if still within date range
    const now = new Date();
    if (campaign.end_date <= now) {
      throw new CampaignRefusal(409, 'campaign_ended', 'The campaign has already ended, so it cannot be resumed.');
    }

    const result = await db.query(
      `UPDATE signature_campaigns SET status = 'active' WHERE id = $1 RETURNING *`,
      [id]
    );

    if (result.rows.length === 0) return null;

    logger.info('Resumed signature campaign', { campaignId: id });

    return this.mapRowToCampaign(result.rows[0]);
  }

  /**
   * Cancel a campaign
   */
  async cancelCampaign(id: string): Promise<SignatureCampaign | null> {
    const campaign = await this.getCampaign(id);
    if (!campaign) return null;

    if (campaign.status === 'completed' || campaign.status === 'cancelled') {
      throw wrongStatus('A campaign that has finished or was cancelled stays as it is.');
    }

    const result = await db.query(
      `UPDATE signature_campaigns
       SET status = 'cancelled', completed_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id]
    );

    if (result.rows.length === 0) return null;

    logger.info('Cancelled signature campaign', { campaignId: id });

    return this.mapRowToCampaign(result.rows[0]);
  }

  /**
   * Complete a campaign (called when end date is reached)
   */
  async completeCampaign(id: string): Promise<SignatureCampaign | null> {
    const result = await db.query(
      `UPDATE signature_campaigns
       SET status = 'completed', completed_at = NOW()
       WHERE id = $1 AND status = 'active'
       RETURNING *`,
      [id]
    );

    if (result.rows.length === 0) return null;

    logger.info('Completed signature campaign', { campaignId: id });

    return this.mapRowToCampaign(result.rows[0]);
  }

  // ==========================================
  // CAMPAIGN ASSIGNMENTS
  // ==========================================

  /**
   * Get assignments for a campaign
   */
  async getCampaignAssignments(
    campaignId: string,
    page?: { limit: number; offset: number }
  ): Promise<CampaignAssignment[]> {
    const result = page
      ? await db.query(
        `SELECT * FROM campaign_assignments ca WHERE campaign_id = $1 AND ${NOT_DELETED} ORDER BY created_at, id LIMIT $2 OFFSET $3`,
        [campaignId, page.limit, page.offset]
      )
      : await db.query(
        `SELECT * FROM campaign_assignments ca WHERE campaign_id = $1 AND ${NOT_DELETED} ORDER BY created_at, id`,
        [campaignId]
      );

    return result.rows.map((row: {
      id: string;
      campaign_id: string;
      assignment_type: CampaignAssignment['assignment_type'];
      target_id: string | null;
      target_value: string | null;
      created_at: Date;
    }) => ({
      id: row.id,
      campaign_id: row.campaign_id,
      assignment_type: row.assignment_type,
      target_id: row.target_id || undefined,
      target_value: row.target_value || undefined,
      created_at: row.created_at,
    }));
  }

  /**
   * Add assignment to a campaign
   */
  async addCampaignAssignment(
    campaignId: string,
    assignmentType: CampaignAssignment['assignment_type'],
    targetId?: string,
    targetValue?: string
  ): Promise<CampaignAssignment> {
    // Validate campaign exists and is not active/completed
    const campaign = await this.getCampaign(campaignId);
    if (!campaign) {
      throw new Error('Campaign not found');
    }

    if (campaign.status === 'completed' || campaign.status === 'cancelled') {
      throw wrongStatus('A finished or cancelled campaign takes no new assignments.');
    }

    const result = await db.query(
      `INSERT INTO campaign_assignments (campaign_id, assignment_type, target_id, target_value)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [campaignId, assignmentType, targetId || null, targetValue || null]
    );

    if (result.rows.length === 0) {
      throw new CampaignRefusal(409, 'assignment_exists', 'This target is already in the campaign.');
    }

    const row = result.rows[0];
    return {
      id: row.id,
      campaign_id: row.campaign_id,
      assignment_type: row.assignment_type,
      target_id: row.target_id || undefined,
      target_value: row.target_value || undefined,
      created_at: row.created_at,
    };
  }

  /**
   * Remove assignment from a campaign
   */
  async removeCampaignAssignment(organizationId: string, campaignId: string, assignmentId: string): Promise<boolean> {
    // Only an assignment of this campaign, and only a campaign of this organization.
    const result = await db.query(
      `DELETE FROM campaign_assignments ca
       USING signature_campaigns sc
       WHERE ca.id = $1 AND ca.campaign_id = $2
         AND sc.id = ca.campaign_id AND sc.organization_id = $3
       RETURNING ca.id`,
      [assignmentId, campaignId, organizationId]
    );

    return result.rows.length > 0;
  }

  /**
   * Get users affected by a campaign (based on assignments)
   */
  async getCampaignAffectedUsers(
    campaignId: string
  ): Promise<{ person_id: string; email: string; first_name: string; last_name: string }[]> {
    const campaign = await this.getCampaign(campaignId) as SignatureCampaign;
    if (!campaign) return [];

    const assignments = await this.getCampaignAssignments(campaignId);
    if (assignments.length === 0) return [];

    const userIds = new Set<string>();
    const users: { person_id: string; email: string; first_name: string; last_name: string }[] = [];

    for (const assignment of assignments) {
      const affectedUsers = await this.getAffectedUsersForAssignment(
        campaign.organization_id,
        assignment.assignment_type,
        assignment.target_id,
        assignment.target_value
      );

      for (const user of affectedUsers) {
        if (!userIds.has(user.person_id)) {
          userIds.add(user.person_id);
          users.push(user);
        }
      }
    }

    return users;
  }

  private async getAffectedUsersForAssignment(
    organizationId: string,
    assignmentType: CampaignAssignment['assignment_type'],
    targetId?: string,
    targetValue?: string
  ): Promise<{ person_id: string; email: string; first_name: string; last_name: string }[]> {
    let query: string;
    const values: unknown[] = [organizationId];

    switch (assignmentType) {
      case 'user':
        if (!targetId) return [];
        query = `
          SELECT id AS user_id, email, first_name, last_name
          FROM person_directory
          WHERE id = $2 AND organization_id = $1 AND is_active = true
        `;
        values.push(targetId);
        break;

      case 'group':
      case 'dynamic_group':
        if (!targetId) return [];
        query = `
          SELECT ou.id AS user_id, ou.email, ou.first_name, ou.last_name
          FROM person_directory ou
          JOIN group_members gm ON gm.person_id = ou.id
          WHERE gm.group_id = $2 AND ou.organization_id = $1 AND ou.is_active = true
        `;
        values.push(targetId);
        break;

      case 'department':
        if (!targetId) return [];
        query = `
          SELECT id AS user_id, email, first_name, last_name
          FROM person_directory
          WHERE department_id = $2 AND organization_id = $1 AND is_active = true
        `;
        values.push(targetId);
        break;

      case 'ou':
        if (!targetValue) return [];
        query = `
          SELECT ou.id AS user_id, ou.email, ou.first_name, ou.last_name
          FROM person_directory ou
          JOIN gw_synced_users gsu ON gsu.email = ou.email AND gsu.organization_id = ou.organization_id
          WHERE gsu.org_unit_path = $2 AND ou.organization_id = $1 AND ou.is_active = true
        `;
        values.push(targetValue);
        break;

      case 'organization':
        query = `
          SELECT id AS user_id, email, first_name, last_name
          FROM person_directory
          WHERE organization_id = $1 AND is_active = true
        `;
        break;

      default:
        return [];
    }

    const result = await db.query(query, values);
    return result.rows.map((row: {
      user_id: string;
      email: string;
      first_name: string;
      last_name: string;
    }) => ({
      person_id: row.user_id,
      email: row.email,
      first_name: row.first_name,
      last_name: row.last_name,
    }));
  }

  // ==========================================
  // CAMPAIGN ANALYTICS
  // ==========================================

  /**
   * Get campaign statistics
   */
  async getCampaignStats(campaignId: string): Promise<CampaignStats> {
    const result = await db.query(
      'SELECT * FROM get_campaign_stats($1)',
      [campaignId]
    );

    const row = result.rows[0] || {};
    return {
      total_opens: row.total_opens || 0,
      unique_opens: row.unique_opens || 0,
      unique_recipients: row.unique_recipients || 0,
      top_performer_person_id: row.top_performer_user_id,
      top_performer_opens: row.top_performer_opens,
    };
  }

  /**
   * Get opens by day for a campaign
   */
  async getCampaignOpensByDay(
    campaignId: string,
    startDate?: Date,
    endDate?: Date
  ): Promise<{ day: Date; total_opens: number; unique_opens: number }[]> {
    const result = await db.query(
      'SELECT * FROM get_campaign_opens_by_day($1, $2, $3)',
      [campaignId, startDate || null, endDate || null]
    );

    return result.rows.map((row: {
      day: Date;
      total_opens: number;
      unique_opens: number;
    }) => ({
      day: row.day,
      total_opens: row.total_opens,
      unique_opens: row.unique_opens,
    }));
  }

  /**
   * Get geographic distribution for a campaign
   */
  async getCampaignGeoDistribution(
    campaignId: string
  ): Promise<{ country_code: string; opens: number; percentage: number }[]> {
    const result = await db.query(
      'SELECT * FROM get_campaign_geo_distribution($1)',
      [campaignId]
    );

    return result.rows.map((row: {
      country_code: string;
      opens: number;
      percentage: number;
    }) => ({
      country_code: row.country_code,
      opens: row.opens,
      percentage: row.percentage,
    }));
  }

  // ==========================================
  // SCHEDULER HELPERS
  // ==========================================

  /**
   * Get campaigns that should be activated (start date reached)
   */
  async getCampaignsToActivate(): Promise<SignatureCampaign[]> {
    const result = await db.query(
      `SELECT * FROM signature_campaigns
       WHERE status = 'scheduled'
         AND start_date <= NOW()
         AND end_date > NOW()`
    );

    return result.rows.map((row: CampaignRow) => this.mapRowToCampaign(row));
  }

  /**
   * Get campaigns that should be completed (end date reached)
   */
  async getCampaignsToComplete(): Promise<SignatureCampaign[]> {
    const result = await db.query(
      `SELECT * FROM signature_campaigns
       WHERE status = 'active'
         AND end_date <= NOW()`
    );

    return result.rows.map((row: CampaignRow) => this.mapRowToCampaign(row));
  }

  // ==========================================
  // ACTIVE CAMPAIGN RESOLUTION
  // ==========================================

  /**
   * Get the active campaign for a user (if any)
   */
  async getActiveCampaignForUser(
    userId: string,
    organizationId: string
  ): Promise<SignatureCampaign | null> {
    // Get active campaigns for the organization
    const campaigns = await this.getCampaigns(organizationId, { status: 'active' }) as SignatureCampaign[];

    for (const campaign of campaigns) {
      const assignments = await this.getCampaignAssignments(campaign.id);

      // Check if user matches any assignment
      for (const assignment of assignments) {
        const matches = await this.userMatchesAssignment(userId, organizationId, assignment);
        if (matches) {
          return campaign;
        }
      }
    }

    return null;
  }

  private async userMatchesAssignment(
    userId: string,
    _organizationId: string,
    assignment: CampaignAssignment
  ): Promise<boolean> {
    switch (assignment.assignment_type) {
      case 'user':
        return assignment.target_id === userId;

      case 'group':
      case 'dynamic_group':
        if (!assignment.target_id) return false;
        const groupResult = await db.query(
          `SELECT 1 FROM group_members
           WHERE group_id = $1 AND person_id = $2`,
          [assignment.target_id, userId]
        );
        return groupResult.rows.length > 0;

      case 'department':
        if (!assignment.target_id) return false;
        const deptResult = await db.query(
          `SELECT 1 FROM person_directory
           WHERE id = $1 AND department_id = $2`,
          [userId, assignment.target_id]
        );
        return deptResult.rows.length > 0;

      case 'ou':
        if (!assignment.target_value) return false;
        const ouResult = await db.query(
          `SELECT 1 FROM person_directory ou
           JOIN gw_synced_users gsu ON gsu.email = ou.email AND gsu.organization_id = ou.organization_id
           WHERE ou.id = $1 AND gsu.org_unit_path = $2`,
          [userId, assignment.target_value]
        );
        return ouResult.rows.length > 0;

      case 'organization':
        // Organization assignment matches all users
        return true;

      default:
        return false;
    }
  }

  // ==========================================
  // PRIVATE HELPERS
  // ==========================================

  private mapRowToCampaign(row: CampaignRow): SignatureCampaign {
    return {
      id: row.id,
      organization_id: row.organization_id,
      name: row.name,
      description: row.description || undefined,
      template_id: row.template_id,
      banner_url: row.banner_url || undefined,
      banner_link: row.banner_link || undefined,
      banner_alt_text: row.banner_alt_text || undefined,
      start_date: row.start_date,
      end_date: row.end_date,
      timezone: row.timezone,
      tracking_enabled: row.tracking_enabled,
      tracking_options: {
        opens: row.tracking_options?.opens ?? true,
        unique: row.tracking_options?.unique ?? true,
        geo: row.tracking_options?.geo ?? true,
      },
      status: row.status,
      auto_revert: row.auto_revert,
      created_by: row.created_by || undefined,
      created_at: row.created_at,
      updated_at: row.updated_at,
      launched_at: row.launched_at || undefined,
      completed_at: row.completed_at || undefined,
    };
  }

  private mapRowToCampaignWithDetails(row: CampaignRowWithDetails): CampaignWithDetails {
    return {
      ...this.mapRowToCampaign(row),
      template_name: row.template_name,
      template_status: row.template_status,
      created_by_name: row.created_by_name || undefined,
      created_by_email: row.created_by_email || undefined,
      assignment_count: row.assignment_count,
      enrolled_person_count: row.enrolled_user_count,
    };
  }
}

export const signatureCampaignService = new SignatureCampaignService();
export default signatureCampaignService;

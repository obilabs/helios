/**
 * Signature Campaign Routes
 *
 * Routes for managing time-bounded signature campaigns with optional banners and tracking.
 *
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`,
 * `{ data, next_cursor }` for the lists (campaigns, a campaign's
 * assignments, its affected people, opens by day, opens by country), and
 * `{ error: { code, message, details? } }` with the codes in
 * lib/signature-replies.ts, plus:
 *
 *   400 not_deleted   the campaign was not deleted
 *
 *   400 invalid_id    a campaign or assignment id in the path is not a UUID
 *
 * A change the campaign's state or fields do not allow answers 400 or 409 with
 * the codes in lib/campaign-refusal.ts (`validation_failed` for an end date
 * before the start or an unknown template; `invalid_status`, `campaign_active`,
 * `campaign_ended`, `assignment_exists`). A 500 is a real failure only.
 */

import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import {
  signatureCampaignService,
  UpdateCampaignDTO,
  CampaignStatus,
} from '../services/signature-campaign.service.js';
import { signatureSyncService } from '../services/signature-sync.service.js';
import { logger } from '../utils/logger.js';
import { created, fail, listReply, notFound, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { campaignRefused, invalid, noOrganization, orgOf, otherOrganization, refuseBadId } from '../lib/signature-replies.js';
import { isCampaignRefusal } from '../lib/campaign-refusal.js';

const router = Router();

/** 404 `not_found` for a campaign that is missing or not this organization's. */
const noCampaign = (res: Response): Response => notFound(res, 'Campaign not found');

/**
 * @openapi
 * tags:
 *   - name: Signature Campaigns
 *     description: Time-limited signature marketing campaigns
 */

// =====================================================
// CAMPAIGN CRUD
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/campaigns:
 *   get:
 *     summary: List campaigns
 *     description: Get all signature campaigns for the organization.
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [draft, scheduled, active, paused, completed, cancelled]
 *       - in: query
 *         name: template_id
 *         schema:
 *           type: string
 *       - in: query
 *         name: include_details
 *         schema:
 *           type: boolean
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 */
router.get('/', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      return noOrganization(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const { status, template_id, include_details } = req.query;

    const campaigns = await signatureCampaignService.getCampaigns(organizationId, {
      status: status as CampaignStatus | undefined,
      templateId: template_id as string | undefined,
      includeDetails: include_details === 'true',
      page: { limit: q.limit + 1, offset: q.offset },
    });

    return listReply(res, campaigns as unknown[], q);
  } catch {
    logger.error('Failed to list signature campaigns', orgOf(req));
    return serverError(res, 'Failed to list campaigns');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}:
 *   get:
 *     summary: Get a signature campaign
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: include_details
 *         schema:
 *           type: boolean
 *     responses:
 *       200:
 *         description: "`{ data: campaign }`"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.get('/:campaign_id', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;
    const { include_details } = req.query;

    const campaign = await signatureCampaignService.getCampaign(
      campaignId,
      include_details === 'true'
    );

    if (!campaign) {
      return noCampaign(res);
    }

    // Verify organization access
    if (campaign.organization_id !== req.user?.organizationId) {
      return otherOrganization(res);
    }

    return ok(res, campaign);
  } catch {
    logger.error('Failed to read a signature campaign', orgOf(req));
    return serverError(res, 'Failed to get campaign');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns:
 *   post:
 *     summary: Create campaign
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - template_id
 *               - start_date
 *               - end_date
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               template_id:
 *                 type: string
 *               banner_url:
 *                 type: string
 *               banner_link:
 *                 type: string
 *               start_date:
 *                 type: string
 *                 format: date-time
 *               end_date:
 *                 type: string
 *                 format: date-time
 *               timezone:
 *                 type: string
 *               tracking_enabled:
 *                 type: boolean
 *     responses:
 *       201:
 *         description: "`{ data: campaign }`"
 *       400:
 *         description: "A required field is missing (`validation_failed`)"
 */
router.post('/', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) {
      return noOrganization(res);
    }

    const {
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
      auto_revert,
    } = req.body;

    // Validate required fields
    if (!name || !template_id || !start_date || !end_date) {
      const missing = !name ? 'name' : !template_id ? 'template_id' : !start_date ? 'start_date' : 'end_date';
      return invalid(res, missing, 'name, template_id, start_date, and end_date are required');
    }

    const campaign = await signatureCampaignService.createCampaign(
      organizationId,
      {
        name,
        description,
        templateId: template_id,
        bannerUrl: banner_url,
        bannerLink: banner_link,
        bannerAltText: banner_alt_text,
        startDate: start_date,
        endDate: end_date,
        timezone,
        trackingEnabled: tracking_enabled,
        trackingOptions: tracking_options,
        autoRevert: auto_revert,
      },
      userId
    );

    return created(res, campaign);
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to create a signature campaign', orgOf(req));
    return serverError(res, 'Failed to create campaign');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}:
 *   put:
 *     summary: Update a signature campaign
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               description:
 *                 type: string
 *               start_date:
 *                 type: string
 *                 format: date-time
 *               end_date:
 *                 type: string
 *                 format: date-time
 *               status:
 *                 type: string
 *     responses:
 *       200:
 *         description: "`{ data: campaign }`"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.put('/:campaign_id', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing) {
      return noCampaign(res);
    }

    if (existing.organization_id !== organizationId) {
      return otherOrganization(res);
    }

    const {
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
    } = req.body;

    const updateData: UpdateCampaignDTO = {};

    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (template_id !== undefined) updateData.templateId = template_id;
    if (banner_url !== undefined) updateData.bannerUrl = banner_url;
    if (banner_link !== undefined) updateData.bannerLink = banner_link;
    if (banner_alt_text !== undefined) updateData.bannerAltText = banner_alt_text;
    if (start_date !== undefined) updateData.startDate = start_date;
    if (end_date !== undefined) updateData.endDate = end_date;
    if (timezone !== undefined) updateData.timezone = timezone;
    if (tracking_enabled !== undefined) updateData.trackingEnabled = tracking_enabled;
    if (tracking_options !== undefined) updateData.trackingOptions = tracking_options;
    if (status !== undefined) updateData.status = status;
    if (auto_revert !== undefined) updateData.autoRevert = auto_revert;

    const campaign = await signatureCampaignService.updateCampaign(campaignId, updateData);

    return ok(res, campaign);
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to update a signature campaign', orgOf(req));
    return serverError(res, 'Failed to update campaign');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}:
 *   delete:
 *     summary: Delete a signature campaign
 *     description: >-
 *       Permanently deletes the campaign, its assignments and its tracking pixels, with the
 *       opens they counted. An active campaign has to be cancelled first.
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { deleted: true, id } }`"
 *       400:
 *         description: "Not deleted (`not_deleted`)"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.delete('/:campaign_id', requirePermission('signatures:delete'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing) {
      return noCampaign(res);
    }

    if (existing.organization_id !== organizationId) {
      return otherOrganization(res);
    }

    const deleted = await signatureCampaignService.deleteCampaign(campaignId);

    if (!deleted) {
      return fail(res, 400, 'not_deleted', 'Failed to delete campaign');
    }

    return ok(res, { deleted: true, id: campaignId });
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to delete a signature campaign', orgOf(req));
    return serverError(res, 'Failed to delete campaign');
  }
});

// =====================================================
// CAMPAIGN LIFECYCLE ACTIONS
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/launch:
 *   post:
 *     summary: Launch a signature campaign
 *     description: >-
 *       Makes a draft or scheduled campaign active, or schedules it when its start date has not
 *       come.
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { campaign, queued_person_count } }`; `campaign.status` is `active` (started now) or `scheduled` (starts on its start date)"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.post('/:campaign_id/launch', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }

    const campaign = await signatureCampaignService.launchCampaign(campaignId);

    // A campaign that is live now has to reach mailboxes: queue its users for
    // the next signature sync, as the scheduler does when it activates one.
    let queuedUsers = 0;
    if (campaign?.status === 'active') {
      const affected = await signatureCampaignService.getCampaignAffectedUsers(campaignId);
      queuedUsers = affected.length;
      if (queuedUsers > 0) {
        await signatureSyncService.markUsersPending(affected.map((u) => u.person_id));
      }
    }

    // `campaign.status` says whether it started now (`active`) or waits for its start date (`scheduled`).
    return ok(res, { campaign, queued_person_count: queuedUsers });
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to launch a signature campaign', orgOf(req));
    return serverError(res, 'Failed to launch campaign');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/pause:
 *   post:
 *     summary: Pause a signature campaign
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: campaign }`"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.post('/:campaign_id/pause', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }

    const campaign = await signatureCampaignService.pauseCampaign(campaignId);

    return ok(res, campaign);
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to pause a signature campaign', orgOf(req));
    return serverError(res, 'Failed to pause campaign');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/resume:
 *   post:
 *     summary: Resume a signature campaign
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: campaign }`"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.post('/:campaign_id/resume', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }

    const campaign = await signatureCampaignService.resumeCampaign(campaignId);

    return ok(res, campaign);
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to resume a signature campaign', orgOf(req));
    return serverError(res, 'Failed to resume campaign');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/cancel:
 *   post:
 *     summary: Cancel a signature campaign
 *     description: >-
 *       Ends the campaign: it cannot be launched or resumed after this. Updating the campaign
 *       with the `status` `active` makes it active again.
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: campaign }`"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.post('/:campaign_id/cancel', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }

    const campaign = await signatureCampaignService.cancelCampaign(campaignId);

    return ok(res, campaign);
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to cancel a signature campaign', orgOf(req));
    return serverError(res, 'Failed to cancel campaign');
  }
});

// =====================================================
// CAMPAIGN ASSIGNMENTS
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/assignments:
 *   get:
 *     summary: Get campaign assignments
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.get('/:campaign_id/assignments', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const assignments = await signatureCampaignService.getCampaignAssignments(
      campaignId,
      { limit: q.limit + 1, offset: q.offset }
    );

    return listReply(res, assignments, q);
  } catch {
    logger.error('Failed to list a campaign\'s assignments', orgOf(req));
    return serverError(res, 'Failed to get campaign assignments');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/assignments:
 *   post:
 *     summary: Add campaign assignment
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - assignment_type
 *             properties:
 *               assignment_type:
 *                 type: string
 *               target_id:
 *                 type: string
 *               target_value:
 *                 type: string
 *     responses:
 *       201:
 *         description: "`{ data: assignment }`"
 *       400:
 *         description: "No or unknown assignment_type (`validation_failed`)"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.post('/:campaign_id/assignments', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }

    const { assignment_type, target_id, target_value } = req.body;

    if (!assignment_type) {
      return invalid(res, 'assignment_type', 'assignment_type is required');
    }

    const validTypes = ['user', 'group', 'dynamic_group', 'department', 'ou', 'organization'];
    if (!validTypes.includes(assignment_type)) {
      return invalid(res, 'assignment_type', `Invalid assignment_type. Must be one of: ${validTypes.join(', ')}`);
    }

    const assignment = await signatureCampaignService.addCampaignAssignment(
      campaignId,
      assignment_type,
      target_id,
      target_value
    );

    return created(res, assignment);
  } catch (error) {
    if (isCampaignRefusal(error)) return campaignRefused(res, error);
    logger.error('Failed to add a campaign assignment', orgOf(req));
    return serverError(res, 'Failed to add campaign assignment');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/assignments/{assignment_id}:
 *   delete:
 *     summary: Remove one of a signature campaign's assignments
 *     description: >-
 *       The people it covered are no longer in the campaign, unless another assignment covers
 *       them.
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: assignment_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: { deleted: true, id } }`"
 *       404:
 *         description: "Campaign or assignment not found (`not_found`)"
 */
router.delete('/:campaign_id/assignments/:assignment_id', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId, assignment_id: assignmentId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign') || refuseBadId(res, assignmentId, 'assignment')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }

    const deleted = await signatureCampaignService.removeCampaignAssignment(organizationId!, campaignId, assignmentId);

    if (!deleted) {
      return notFound(res, 'Assignment not found');
    }

    return ok(res, { deleted: true, id: assignmentId });
  } catch {
    logger.error('Failed to remove a campaign assignment', orgOf(req));
    return serverError(res, 'Failed to remove campaign assignment');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/affected-users:
 *   get:
 *     summary: Get affected users
 *     description: Get users who would be affected by this campaign.
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.get('/:campaign_id/affected-users', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    // Worked out from the assignments (groups, departments, units), so paged in memory.
    const users = await signatureCampaignService.getCampaignAffectedUsers(campaignId);

    return pageOf(res, users, q);
  } catch {
    logger.error('Failed to list a campaign\'s people', orgOf(req));
    return serverError(res, 'Failed to get affected users');
  }
});

// =====================================================
// CAMPAIGN ANALYTICS
// =====================================================

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/stats:
 *   get:
 *     summary: Get campaign statistics
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: stats }`"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.get('/:campaign_id/stats', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }

    const stats = await signatureCampaignService.getCampaignStats(campaignId);

    return ok(res, stats);
  } catch {
    logger.error('Failed to read campaign statistics', orgOf(req));
    return serverError(res, 'Failed to get campaign stats');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/opens-by-day:
 *   get:
 *     summary: Get opens by day
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: start_date
 *         schema:
 *           type: string
 *           format: date
 *       - in: query
 *         name: end_date
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.get('/:campaign_id/opens-by-day', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;
    const { start_date, end_date } = req.query;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const opens = await signatureCampaignService.getCampaignOpensByDay(
      campaignId,
      start_date ? new Date(start_date as string) : undefined,
      end_date ? new Date(end_date as string) : undefined
    );

    return pageOf(res, opens, q);
  } catch {
    logger.error('Failed to read campaign opens by day', orgOf(req));
    return serverError(res, 'Failed to get campaign opens');
  }
});

/**
 * @openapi
 * /api/v1/signatures/campaigns/{campaign_id}/geo-distribution:
 *   get:
 *     summary: Get geographic distribution
 *     tags: [Signature Campaigns]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: campaign_id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`; takes `limit` (1 to 500, default 100) and `cursor`"
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       404:
 *         description: "Campaign not found (`not_found`)"
 */
router.get('/:campaign_id/geo-distribution', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const { campaign_id: campaignId } = req.params;
    if (refuseBadId(res, campaignId, 'campaign')) return;

    // Verify campaign belongs to organization
    const existing = await signatureCampaignService.getCampaign(campaignId);
    if (!existing || existing.organization_id !== organizationId) {
      return noCampaign(res);
    }
    const q = readListQuery(req, res);
    if (!q) return;

    const distribution = await signatureCampaignService.getCampaignGeoDistribution(campaignId);

    return pageOf(res, distribution, q);
  } catch {
    logger.error('Failed to read campaign opens by country', orgOf(req));
    return serverError(res, 'Failed to get geo distribution');
  }
});

export default router;

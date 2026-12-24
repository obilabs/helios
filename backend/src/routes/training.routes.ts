/**
 * Training Routes
 *
 * API endpoints for training content management and user progress tracking.
 *
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the content,
 * question and own-progress lists as `{ data, next_cursor }` (paged in the
 * query, ties broken by id), and `{ error: { code, message, details? } }`.
 * An id in the path that is not a UUID is 400 `invalid_id`, after the
 * permission check. A failure is logged with fixed text and the organization
 * id only, and a server error sends fixed text.
 */

import { requirePermission } from '../middleware/require-permission.js';
import { Router, type Request, type Response } from 'express';
import { sessionHolds } from '../utils/roles.js';
import { authenticateToken } from '../middleware/auth.js';
import { trainingService, type ContentType, type QuizQuestion } from '../services/training.service.js';
import { logger } from '../utils/logger.js';
import { created, fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import { refusePermission } from '../lib/refusals.js';
import { refuseRetiredNames, retiredNamesCheck } from '../lib/retired-names.js';
import { invalid, orgOf } from '../lib/signature-replies.js';

const router = Router();

const noOrganization = (res: Response, message = 'Organization ID required') =>
  fail(res, 400, 'no_organization', message);
const noUser = (res: Response) => fail(res, 400, 'no_user', 'User ID required');
const invalidId = (res: Response, what: string) => fail(res, 400, 'invalid_id', `Invalid ${what} ID`);

/** Field names this API had before they were snake_case: refused, naming the new one. */
const refuseOldAssignNames = refuseRetiredNames({
  userId: 'person_id', user_id: 'person_id', contentId: 'content_id', dueDate: 'due_date', requestId: 'request_id',
});
const refuseOldProgressNames = refuseRetiredNames({ progressPercent: 'progress_percent', timeSpentSeconds: 'time_spent_seconds' });
const refuseOldSignatureName = refuseRetiredNames({ signatureData: 'signature_data' });
/** The same for the answers offered in a question's `options`. */
const refusedOldOption = retiredNamesCheck({ isCorrect: 'is_correct' });

/** A question as the person taking the quiz sees it: only the fields named here. */
const questionToAnswer = (q: QuizQuestion) => ({
  id: q.id,
  content_id: q.content_id,
  question_text: q.question_text,
  question_type: q.question_type,
  options: q.options?.map(({ id, text }) => ({ id, text })) ?? null,
  points: q.points,
  sequence_order: q.sequence_order,
});

// All routes require authentication
router.use(authenticateToken);

// ===== Content Management (Admin only) =====

/**
 * List training content
 * GET /api/v1/training/content
 */
router.get('/content', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);

    const q = readListQuery(req, res, 50);
    if (!q) return;

    const { content_type, category, is_active, is_mandatory, search } = req.query;

    const rows = await trainingService.listContent(organizationId, {
      content_type: content_type as ContentType,
      category: category as string,
      is_active: is_active === 'true' ? true : is_active === 'false' ? false : undefined,
      is_mandatory: is_mandatory === 'true' ? true : is_mandatory === 'false' ? false : undefined,
      search: search as string,
      limit: q.limit + 1,
      offset: q.offset,
    });

    return listReply(res, rows, q);
  } catch {
    logger.error('Failed to list training content', orgOf(req));
    return serverError(res, 'Failed to list training content');
  }
});

/**
 * Get content by ID. A quiz has its questions; the correct answers and the
 * explanations only for someone who may edit training (admin:full).
 * GET /api/v1/training/content/:id
 */
router.get('/content/:id', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    if (!isUuid(req.params.id)) return invalidId(res, 'content');

    const content = await trainingService.getContent(req.params.id, organizationId);
    if (!content) return notFound(res, 'Content not found');

    // If it's a quiz, include questions
    let questions = undefined;
    if (content.content_type === 'quiz') {
      const all = await trainingService.getQuizQuestions(content.id);
      questions = sessionHolds(req.user, 'admin:full') ? all : all.map(questionToAnswer);
    }

    return ok(res, { ...content, questions });
  } catch {
    logger.error('Failed to read training content', orgOf(req));
    return serverError(res, 'Failed to read training content');
  }
});

/**
 * Create training content (Admin only)
 * POST /api/v1/training/content
 */
router.post('/content', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId) return noOrganization(res);

    const content = await trainingService.createContent({
      ...req.body,
      organization_id: organizationId,
      created_by: userId,
    });

    return created(res, content);
  } catch {
    logger.error('Failed to create training content', orgOf(req));
    return serverError(res, 'Failed to create training content');
  }
});

/**
 * Update training content (Admin only)
 * PUT /api/v1/training/content/:id
 */
router.put('/content/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    if (!isUuid(req.params.id)) return invalidId(res, 'content');

    const content = await trainingService.updateContent(req.params.id, organizationId, req.body);
    if (!content) return notFound(res, 'Content not found');

    return ok(res, content);
  } catch {
    logger.error('Failed to update training content', orgOf(req));
    return serverError(res, 'Failed to update training content');
  }
});

/**
 * Delete training content (Admin only)
 * DELETE /api/v1/training/content/:id
 */
router.delete('/content/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    if (!isUuid(req.params.id)) return invalidId(res, 'content');

    const deleted = await trainingService.deleteContent(req.params.id, organizationId);
    if (!deleted) return notFound(res, 'Content not found');

    return ok(res, { deleted: true, id: req.params.id });
  } catch {
    logger.error('Failed to delete training content', orgOf(req));
    return serverError(res, 'Failed to delete training content');
  }
});

// ===== Quiz Management =====

/**
 * Add quiz question
 * POST /api/v1/training/content/:id/questions
 */
router.post('/content/:id/questions', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.id)) return invalidId(res, 'content');
    if (refusedOldOption(res, req.body?.options)) return;
    const question = await trainingService.addQuizQuestion(req.params.id, req.body);
    return created(res, question);
  } catch {
    logger.error('Failed to add a quiz question', orgOf(req));
    return serverError(res, 'Failed to add the question');
  }
});

/**
 * Get quiz questions
 * GET /api/v1/training/content/:id/questions
 */
router.get('/content/:id/questions', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.id)) return invalidId(res, 'content');
    const q = readListQuery(req, res);
    if (!q) return;

    const questions = await trainingService.getQuizQuestions(req.params.id, { limit: q.limit + 1, offset: q.offset });
    return listReply(res, questions, q);
  } catch {
    logger.error('Failed to list quiz questions', orgOf(req));
    return serverError(res, 'Failed to list the questions');
  }
});

/**
 * Update quiz question
 * PUT /api/v1/training/questions/:id
 */
router.put('/questions/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.id)) return invalidId(res, 'question');
    if (refusedOldOption(res, req.body?.options)) return;
    const question = await trainingService.updateQuizQuestion(req.params.id, req.body);
    if (!question) return notFound(res, 'Question not found');
    return ok(res, question);
  } catch {
    logger.error('Failed to update a quiz question', orgOf(req));
    return serverError(res, 'Failed to update the question');
  }
});

/**
 * Delete quiz question
 * DELETE /api/v1/training/questions/:id
 */
router.delete('/questions/:id', requirePermission('admin:full'), async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.id)) return invalidId(res, 'question');
    const deleted = await trainingService.deleteQuizQuestion(req.params.id);
    if (!deleted) return notFound(res, 'Question not found');
    return ok(res, { deleted: true, id: req.params.id });
  } catch {
    logger.error('Failed to delete a quiz question', orgOf(req));
    return serverError(res, 'Failed to delete the question');
  }
});

// ===== User Progress =====

/**
 * Get my training progress
 * GET /api/v1/training/my-progress
 */
router.get('/my-progress', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) return noOrganization(res, 'User context required');

    const q = readListQuery(req, res);
    if (!q) return;

    const { status, request_id } = req.query;

    // The caller's own assignments, one page at a time. The counts are at
    // GET /training/users/{own id}/summary.
    const progress = await trainingService.getUserAllProgress(organizationId, userId, {
      status: status as any,
      requestId: request_id as string,
    }, { limit: q.limit + 1, offset: q.offset });

    return listReply(res, progress, q);
  } catch {
    logger.error('Failed to read training progress', orgOf(req));
    return serverError(res, 'Failed to read your training');
  }
});

/**
 * Assign content to user (Admin only)
 * POST /api/v1/training/assign
 */
router.post('/assign', requirePermission('admin:full'), refuseOldAssignNames, async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const assignedBy = req.user?.userId;

    if (!organizationId) return noOrganization(res);

    const { person_id: personId, content_id: contentId, due_date: dueDate, request_id: requestId } = req.body ?? {};
    if (!isUuid(personId)) return invalid(res, 'person_id', 'person_id must be the ID of the person to assign the training to.');

    const progress = await trainingService.assignToUser(organizationId, personId, contentId, {
      assignedBy,
      dueDate,
      requestId,
    });

    return created(res, progress);
  } catch {
    logger.error('Failed to assign training', orgOf(req));
    return serverError(res, 'Failed to assign the training');
  }
});

/**
 * Start training
 * POST /api/v1/training/progress/:content_id/start
 */
router.post('/progress/:content_id/start', async (req: Request, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return noUser(res);
    if (!isUuid(req.params.content_id)) return invalidId(res, 'content');

    const progress = await trainingService.startProgress(userId, req.params.content_id);
    if (!progress) return notFound(res, 'Progress not found');

    return ok(res, progress);
  } catch {
    logger.error('Failed to start training', orgOf(req));
    return serverError(res, 'Failed to start the training');
  }
});

/**
 * Update progress
 * POST /api/v1/training/progress/:content_id/update
 */
router.post('/progress/:content_id/update', refuseOldProgressNames, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return noUser(res);
    if (!isUuid(req.params.content_id)) return invalidId(res, 'content');

    const { progress_percent: progressPercent, time_spent_seconds: timeSpentSeconds } = req.body;

    const progress = await trainingService.updateProgress(
      userId,
      req.params.content_id,
      progressPercent,
      timeSpentSeconds
    );

    if (!progress) return notFound(res, 'Progress not found');

    return ok(res, progress);
  } catch {
    logger.error('Failed to update training progress', orgOf(req));
    return serverError(res, 'Failed to update your progress');
  }
});

/**
 * Complete training
 * POST /api/v1/training/progress/:content_id/complete
 */
router.post('/progress/:content_id/complete', async (req: Request, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return noUser(res);
    if (!isUuid(req.params.content_id)) return invalidId(res, 'content');

    const progress = await trainingService.completeProgress(userId, req.params.content_id);
    if (!progress) return notFound(res, 'Progress not found');

    return ok(res, progress);
  } catch {
    logger.error('Failed to complete training', orgOf(req));
    return serverError(res, 'Failed to complete the training');
  }
});

/**
 * Acknowledge/sign terms
 * POST /api/v1/training/progress/:content_id/acknowledge
 */
router.post('/progress/:content_id/acknowledge', refuseOldSignatureName, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return noUser(res);
    if (!isUuid(req.params.content_id)) return invalidId(res, 'content');

    const { signature_data: signatureData } = req.body;
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'];

    const progress = await trainingService.recordAcknowledgment(
      userId,
      req.params.content_id,
      signatureData,
      ipAddress,
      userAgent
    );

    if (!progress) return notFound(res, 'Progress not found');

    return ok(res, progress);
  } catch {
    logger.error('Failed to record a training acknowledgement', orgOf(req));
    return serverError(res, 'Failed to record your acknowledgement');
  }
});

/**
 * Submit quiz
 * POST /api/v1/training/progress/:content_id/submit-quiz
 */
router.post('/progress/:content_id/submit-quiz', async (req: Request, res: Response) => {
  try {
    const userId = req.user?.userId;
    if (!userId) return noUser(res);
    if (!isUuid(req.params.content_id)) return invalidId(res, 'content');

    const { answers } = req.body;
    const result = await trainingService.submitQuiz(userId, req.params.content_id, answers);

    return ok(res, result);
  } catch {
    logger.error('Failed to submit a quiz', orgOf(req));
    return serverError(res, 'Failed to submit the quiz');
  }
});

// ===== Reporting =====

/**
 * Get content statistics (Admin only)
 * GET /api/v1/training/content/:id/stats
 */
router.get('/content/:id/stats', requirePermission('training:read'), async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) return noOrganization(res);
    if (!isUuid(req.params.id)) return invalidId(res, 'content');

    const stats = await trainingService.getContentStats(req.params.id, organizationId);
    return ok(res, stats);
  } catch {
    logger.error('Failed to read training statistics', orgOf(req));
    return serverError(res, 'Failed to read the statistics');
  }
});

/**
 * Get user's training summary (for dashboards)
 * GET /api/v1/training/users/:user_id/summary
 */
router.get('/users/:user_id/summary', async (req: Request, res: Response) => {
  try {
    const organizationId = req.user?.organizationId;
    const currentUserId = req.user?.userId;
    const targetUserId = req.params.user_id;

    if (!organizationId) return noOrganization(res);

    // Your own summary, or anyone's with training:read.
    if (targetUserId !== currentUserId && !sessionHolds(req.user, 'training:read')) {
      return refusePermission(res, 'training:read', 'Access denied');
    }
    if (!isUuid(targetUserId)) return invalidId(res, 'user');

    const summary = await trainingService.getUserSummary(organizationId, targetUserId);
    return ok(res, summary);
  } catch {
    logger.error('Failed to read a training summary', orgOf(req));
    return serverError(res, 'Failed to read the summary');
  }
});

export default router;

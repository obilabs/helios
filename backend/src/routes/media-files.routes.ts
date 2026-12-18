import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import multer from 'multer';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { mediaAssetStorageService, DEFAULT_ALLOWED_MIME_TYPES } from '../services/media-asset-storage.service.js';
import { mediaAssetCacheService } from '../services/media-asset-cache.service.js';
import { googleDriveService } from '../services/google-drive.service.js';
import { created, fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import type {
  MediaAsset,
  MediaAssetWithUrl,
  MediaAssetFolder,
  FolderTreeNode,
  CreateMediaAssetRequest,
  UpdateMediaAssetRequest,
  ListMediaAssetsQuery,
  CreateMediaAssetFolderRequest,
  UpdateMediaAssetSettingsRequest,
  MediaAssetSetupStatus,
  StorageBackend,
} from '../types/media-assets.js';

/*
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the asset list as
 * `{ data, next_cursor }`, and `{ error: { code, message, details? } }`.
 * A failure is logged with fixed text and the organization id only: never
 * what the database, Google Drive or MinIO said.
 */

const router = Router();

/**
 * @openapi
 * tags:
 *   - name: Media Files
 *     description: Media asset management for signatures and other images
 *
 * components:
 *   schemas:
 *     MediaAsset:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: uuid
 *         organizationId:
 *           type: string
 *           format: uuid
 *         storageType:
 *           type: string
 *           enum: [google_drive, minio, local]
 *         storagePath:
 *           type: string
 *         name:
 *           type: string
 *         filename:
 *           type: string
 *         mimeType:
 *           type: string
 *         sizeBytes:
 *           type: integer
 *         folderId:
 *           type: string
 *           format: uuid
 *           nullable: true
 *         category:
 *           type: string
 *           enum: [logo, icon, banner, signature, other]
 *           nullable: true
 *         accessToken:
 *           type: string
 *         isPublic:
 *           type: boolean
 *         accessCount:
 *           type: integer
 *         publicUrl:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *         updatedAt:
 *           type: string
 *           format: date-time
 *     MediaAssetFolder:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: uuid
 *         name:
 *           type: string
 *         path:
 *           type: string
 *         parentId:
 *           type: string
 *           format: uuid
 *           nullable: true
 *         driveFolderId:
 *           type: string
 *           nullable: true
 *         children:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/MediaAssetFolder'
 */

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB default, will check org settings
  },
});

// All routes require authentication
router.use(authenticateToken);

// Helper: Get organization ID from request
function getOrganizationId(req: Request): string {
  return (req as any).user?.organizationId || (req as any).organizationId;
}

// Helper: Get user ID from request
function getUserId(req: Request): string | null {
  return (req as any).user?.id || null;
}

// Helper: Generate public URL for an asset
function getPublicUrl(accessToken: string, filename?: string): string {
  const baseUrl = process.env['PUBLIC_URL'] || process.env['BACKEND_URL'] || 'http://localhost:3001';
  if (filename) {
    return `${baseUrl}/a/${accessToken}/${encodeURIComponent(filename)}`;
  }
  return `${baseUrl}/a/${accessToken}`;
}

/** An asset row with its public URL (the /a/ asset proxy). */
function withUrl(row: MediaAsset): MediaAssetWithUrl {
  return { ...row, publicUrl: getPublicUrl(row.accessToken, row.filename) };
}

/** The columns of an asset as the routes answer them. */
const ASSET_COLUMNS = `
  id,
  organization_id as "organizationId",
  storage_type as "storageType",
  storage_path as "storagePath",
  name,
  filename,
  mime_type as "mimeType",
  size_bytes as "sizeBytes",
  folder_id as "folderId",
  category,
  access_token as "accessToken",
  is_public as "isPublic",
  access_count as "accessCount",
  last_accessed_at as "lastAccessedAt",
  created_by as "createdBy",
  created_at as "createdAt",
  updated_at as "updatedAt"`;

/** The 500 for a failed storage setup: fixed text, never what Google or storage said. */
const SETUP_FAILED =
  'Storage was not set up. Check that Google Workspace is connected and that its service account may use Google Drive.';

// ============================================================================
// Asset CRUD Routes (TASK-ASSET-009)
// ============================================================================

/**
 * @openapi
 * /api/v1/media-files:
 *   get:
 *     summary: List media assets
 *     description: List assets with optional filters by folder, category, or search term.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: folderId
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Filter by folder ID
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *           enum: [logo, icon, banner, signature, other]
 *         description: Filter by category
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *         description: Search by name or filename
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 500
 *           default: 100
 *         description: Rows per page
 *       - in: query
 *         name: cursor
 *         schema:
 *           type: string
 *         description: The `next_cursor` of the previous page
 *     responses:
 *       200:
 *         description: "`{ data: [...], next_cursor }`, newest first"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/MediaAsset'
 *                 next_cursor:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: "Bad `limit` or `cursor` (`invalid_request`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const q = readListQuery(req, res);
  if (!q) return;
  const { folderId, category, search } = req.query as ListMediaAssetsQuery;

  try {
    let query = `SELECT ${ASSET_COLUMNS} FROM media_assets WHERE organization_id = $1`;
    const params: any[] = [organizationId];
    let paramIndex = 2;

    if (folderId) {
      query += ` AND folder_id = $${paramIndex}`;
      params.push(folderId);
      paramIndex++;
    }

    if (category) {
      query += ` AND category = $${paramIndex}`;
      params.push(category);
      paramIndex++;
    }

    if (search) {
      query += ` AND (name ILIKE $${paramIndex} OR filename ILIKE $${paramIndex})`;
      params.push(`%${search}%`);
      paramIndex++;
    }

    // Newest first, ties by id; one row more than the page says whether there is another.
    query += ` ORDER BY created_at DESC, id LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`;
    params.push(q.limit + 1, q.offset);

    const result = await db.query(query, params);
    return listReply(res, result.rows.map((row: MediaAsset) => withUrl(row)), q);
  } catch {
    logger.error('Failed to list media files', { organizationId });
    return serverError(res, 'Failed to list assets');
  }
});

/**
 * @openapi
 * /api/v1/media-files/{id}:
 *   get:
 *     summary: Get asset by ID
 *     description: Retrieve a single media asset by its ID.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Asset ID
 *     responses:
 *       200:
 *         description: Asset details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/MediaAsset'
 *       404:
 *         description: "Asset not found (`not_found`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/:id', requirePermission('signatures:read'), async (req: Request, res: Response, next) => {
  const { id } = req.params;

  // Not a UUID: not an asset id, so let the routes below (folders, settings, status) answer.
  if (!isUuid(id)) {
    return next('route');
  }

  const organizationId = getOrganizationId(req);

  try {
    const result = await db.query(
      `SELECT ${ASSET_COLUMNS} FROM media_assets WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Asset not found');
    }

    return ok(res, withUrl(result.rows[0]));
  } catch {
    logger.error('Failed to read a media file', { organizationId });
    return serverError(res, 'Failed to get asset');
  }
});

/**
 * @openapi
 * /api/v1/media-files:
 *   post:
 *     summary: Register a new asset
 *     description: Register an existing storage file as a media asset.
 *     tags: [Media Files]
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
 *               - filename
 *               - mimeType
 *               - storagePath
 *             properties:
 *               name:
 *                 type: string
 *               filename:
 *                 type: string
 *               mimeType:
 *                 type: string
 *               storagePath:
 *                 type: string
 *               storageType:
 *                 type: string
 *                 enum: [google_drive, minio, local]
 *               sizeBytes:
 *                 type: integer
 *               folderId:
 *                 type: string
 *                 format: uuid
 *               category:
 *                 type: string
 *                 enum: [logo, icon, banner, signature, other]
 *     responses:
 *       201:
 *         description: Asset created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/MediaAsset'
 *       400:
 *         description: "Missing required fields (`validation_failed`, `details.fields` names them)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const userId = getUserId(req);
  const body: CreateMediaAssetRequest = req.body ?? {};

  const missing = (['name', 'filename', 'mimeType', 'storagePath'] as const).filter((field) => !body[field]);
  if (missing.length > 0) {
    const message = 'Missing required fields: name, filename, mimeType, storagePath';
    return fail(res, 400, 'validation_failed', message, { fields: missing.map((field) => ({ field, message })) });
  }

  try {
    // Get settings to determine storage type
    const settings = await mediaAssetStorageService.getSettings(organizationId);
    const storageType = body.storageType || settings?.storageBackend || 'google_drive';

    const result = await db.query(
      `INSERT INTO media_assets (
        organization_id,
        storage_type,
        storage_path,
        name,
        filename,
        mime_type,
        size_bytes,
        folder_id,
        category,
        is_public,
        created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10)
      RETURNING ${ASSET_COLUMNS}`,
      [
        organizationId,
        storageType,
        body.storagePath,
        body.name,
        body.filename,
        body.mimeType,
        body.sizeBytes || null,
        body.folderId || null,
        body.category || null,
        userId,
      ]
    );

    const asset = withUrl(result.rows[0]);
    logger.info('Asset registered', { organizationId, assetId: asset.id });
    return created(res, asset);
  } catch {
    logger.error('Failed to register a media file', { organizationId });
    return serverError(res, 'Failed to register asset');
  }
});

/**
 * @openapi
 * /api/v1/media-files/{id}:
 *   put:
 *     summary: Update asset metadata
 *     description: Update name, folder, or category of an asset.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Asset ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               folderId:
 *                 type: string
 *                 format: uuid
 *                 nullable: true
 *               category:
 *                 type: string
 *                 enum: [logo, icon, banner, signature, other]
 *                 nullable: true
 *     responses:
 *       200:
 *         description: Asset updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/MediaAsset'
 *       400:
 *         description: "No fields to update (`validation_failed`)"
 *       404:
 *         description: "Asset not found (`not_found`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.put('/:id', requirePermission('signatures:write'), async (req: Request, res: Response, next) => {
  const { id } = req.params;

  // Not a UUID: let the routes below (settings) answer.
  if (!isUuid(id)) {
    return next('route');
  }

  const organizationId = getOrganizationId(req);
  const body: UpdateMediaAssetRequest = req.body ?? {};

  try {
    // Build dynamic update query
    const updates: string[] = [];
    const params: any[] = [id, organizationId];
    let paramIndex = 3;

    if (body.name !== undefined) {
      updates.push(`name = $${paramIndex}`);
      params.push(body.name);
      paramIndex++;
    }

    if (body.folderId !== undefined) {
      updates.push(`folder_id = $${paramIndex}`);
      params.push(body.folderId || null);
      paramIndex++;
    }

    if (body.category !== undefined) {
      updates.push(`category = $${paramIndex}`);
      params.push(body.category || null);
      paramIndex++;
    }

    if (updates.length === 0) {
      return fail(res, 400, 'validation_failed', 'No fields to update');
    }

    const result = await db.query(
      `UPDATE media_assets
       SET ${updates.join(', ')}, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2
       RETURNING ${ASSET_COLUMNS}`,
      params
    );

    if (result.rows.length === 0) {
      return notFound(res, 'Asset not found');
    }

    return ok(res, withUrl(result.rows[0]));
  } catch {
    logger.error('Failed to update a media file', { organizationId });
    return serverError(res, 'Failed to update asset');
  }
});

/**
 * @openapi
 * /api/v1/media-files/{id}:
 *   delete:
 *     summary: Delete an asset
 *     description: Delete a media asset. Optionally delete the underlying file from storage.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Asset ID
 *       - in: query
 *         name: deleteFile
 *         schema:
 *           type: boolean
 *           default: false
 *         description: Also delete the underlying file from storage
 *     responses:
 *       200:
 *         description: Asset deleted
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     deleted:
 *                       type: boolean
 *                     id:
 *                       type: string
 *       404:
 *         description: "Asset not found (`not_found`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.delete('/:id', requirePermission('signatures:delete'), async (req: Request, res: Response, next) => {
  const { id } = req.params;

  // Not a UUID: not an asset id.
  if (!isUuid(id)) {
    return next('route');
  }

  const organizationId = getOrganizationId(req);

  try {
    // Get asset info first
    const assetResult = await db.query(
      `SELECT storage_type, storage_path, access_token
       FROM media_assets
       WHERE id = $1 AND organization_id = $2`,
      [id, organizationId]
    );

    if (assetResult.rows.length === 0) {
      return notFound(res, 'Asset not found');
    }

    const asset = assetResult.rows[0];

    // Delete from storage (optional - might want to keep file)
    const deleteFromStorage = req.query.deleteFile === 'true';
    if (deleteFromStorage) {
      await mediaAssetStorageService.deleteFile(
        organizationId,
        asset.storage_path,
        asset.storage_type as StorageBackend
      );
    }

    // Invalidate cache
    await mediaAssetCacheService.invalidate(asset.access_token);

    // Delete from database
    await db.query(
      'DELETE FROM media_assets WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    logger.info('Asset deleted', { organizationId, assetId: id, deletedFromStorage: deleteFromStorage });
    return ok(res, { deleted: true, id });
  } catch {
    logger.error('Failed to delete a media file', { organizationId });
    return serverError(res, 'Failed to delete asset');
  }
});

// ============================================================================
// Asset Upload Route (TASK-ASSET-010)
// ============================================================================

/**
 * @openapi
 * /api/v1/media-files/upload:
 *   post:
 *     summary: Upload a new asset
 *     description: Upload a new file and register it as a media asset.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - file
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: The file to upload
 *               name:
 *                 type: string
 *                 description: Display name (defaults to filename)
 *               folderId:
 *                 type: string
 *                 format: uuid
 *                 description: Target folder ID
 *               category:
 *                 type: string
 *                 enum: [logo, icon, banner, signature, other]
 *     responses:
 *       201:
 *         description: Asset uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/MediaAsset'
 *       400:
 *         description: "No file (`validation_failed`), a file type the settings do not allow (`file_type_not_allowed`, `details.allowed_types`) or a file over the size limit (`file_too_large`, `details.max_size_mb`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/upload', requirePermission('signatures:write'), upload.single('file'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const userId = getUserId(req);

  if (!req.file) {
    return fail(res, 400, 'validation_failed', 'No file provided', { fields: [{ field: 'file', message: 'No file provided' }] });
  }

  const { name, folderId, category } = req.body ?? {};
  const file = req.file;

  try {
    // Validate mime type
    const settings = await mediaAssetStorageService.getSettings(organizationId);
    const allowedTypes = settings?.allowedMimeTypes?.length
      ? settings.allowedMimeTypes
      : [...DEFAULT_ALLOWED_MIME_TYPES];

    if (!allowedTypes.includes(file.mimetype)) {
      return fail(res, 400, 'file_type_not_allowed', `File type not allowed. Allowed types: ${allowedTypes.join(', ')}`,
        { allowed_types: allowedTypes });
    }

    // Validate file size
    const maxSizeMb = settings?.maxFileSizeMb || 10;
    if (file.size > maxSizeMb * 1024 * 1024) {
      return fail(res, 400, 'file_too_large', `File too large. Maximum size: ${maxSizeMb}MB`, { max_size_mb: maxSizeMb });
    }

    // Get Drive folder ID if folderId provided
    let driveFolderId: string | undefined;
    if (folderId) {
      const folderResult = await db.query(
        'SELECT drive_folder_id FROM media_asset_folders WHERE id = $1 AND organization_id = $2',
        [folderId, organizationId]
      );
      if (folderResult.rows.length > 0 && folderResult.rows[0].drive_folder_id) {
        driveFolderId = folderResult.rows[0].drive_folder_id;
      }
    }

    // Upload to storage
    const uploadResult = await mediaAssetStorageService.uploadFile(
      organizationId,
      file.buffer,
      file.originalname,
      file.mimetype,
      driveFolderId
    );

    if (!uploadResult.success || !uploadResult.result) {
      // What storage said stays out of the reply and the log.
      logger.error('A media file was not saved to storage', { organizationId });
      return serverError(res, 'Failed to upload file to storage');
    }

    // Register asset in database
    const result = await db.query(
      `INSERT INTO media_assets (
        organization_id,
        storage_type,
        storage_path,
        name,
        filename,
        mime_type,
        size_bytes,
        folder_id,
        category,
        is_public,
        created_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10)
      RETURNING ${ASSET_COLUMNS}`,
      [
        organizationId,
        settings?.storageBackend || 'google_drive',
        uploadResult.result.storagePath,
        name || file.originalname,
        file.originalname,
        file.mimetype,
        file.size,
        folderId || null,
        category || null,
        userId,
      ]
    );

    const asset = withUrl(result.rows[0]);
    logger.info('Asset uploaded', { organizationId, assetId: asset.id });
    return created(res, asset);
  } catch {
    logger.error('Failed to upload a media file', { organizationId });
    return serverError(res, 'Failed to upload asset');
  }
});

// ============================================================================
// Folder Management Routes (TASK-ASSET-011)
// ============================================================================

/**
 * @openapi
 * /api/v1/media-files/folders:
 *   get:
 *     summary: Get folder tree
 *     description: Get the hierarchical folder tree for asset organization.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Folder tree
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/MediaAssetFolder'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/folders', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);

  try {
    const result = await db.query(
      `SELECT
        id,
        organization_id as "organizationId",
        name,
        path,
        parent_id as "parentId",
        drive_folder_id as "driveFolderId",
        created_at as "createdAt",
        updated_at as "updatedAt"
      FROM media_asset_folders
      WHERE organization_id = $1
      ORDER BY path, id`,
      [organizationId]
    );

    // Build tree structure
    const folders = result.rows as MediaAssetFolder[];
    const folderMap = new Map<string, FolderTreeNode>();
    const rootFolders: FolderTreeNode[] = [];

    // First pass: create all nodes
    for (const folder of folders) {
      folderMap.set(folder.id, {
        id: folder.id,
        name: folder.name,
        path: folder.path,
        driveFolderId: folder.driveFolderId,
        children: [],
      });
    }

    // Second pass: build tree
    for (const folder of folders) {
      const node = folderMap.get(folder.id)!;
      if (folder.parentId && folderMap.has(folder.parentId)) {
        folderMap.get(folder.parentId)!.children.push(node);
      } else {
        rootFolders.push(node);
      }
    }

    // The whole tree in one reply: a tree is not paged.
    return ok(res, rootFolders);
  } catch {
    logger.error('Failed to read media folders', { organizationId });
    return serverError(res, 'Failed to get folders');
  }
});

/**
 * @openapi
 * /api/v1/media-files/folders:
 *   post:
 *     summary: Create a new folder
 *     description: Create a new folder in the asset folder hierarchy.
 *     tags: [Media Files]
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
 *             properties:
 *               name:
 *                 type: string
 *               parentPath:
 *                 type: string
 *                 description: Path of parent folder (e.g., "/logos")
 *     responses:
 *       201:
 *         description: Folder created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   $ref: '#/components/schemas/MediaAssetFolder'
 *       400:
 *         description: "Missing folder name (`validation_failed`)"
 *       409:
 *         description: "Folder with this path already exists (`folder_exists`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.post('/folders', requirePermission('signatures:write'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const body: CreateMediaAssetFolderRequest = req.body ?? {};

  if (!body.name) {
    return fail(res, 400, 'validation_failed', 'Folder name is required',
      { fields: [{ field: 'name', message: 'Folder name is required' }] });
  }

  try {
    // Determine parent folder and path
    let parentId: string | null = null;
    let parentPath = '';

    if (body.parentPath) {
      const parentResult = await db.query(
        'SELECT id, path FROM media_asset_folders WHERE organization_id = $1 AND path = $2',
        [organizationId, body.parentPath]
      );
      if (parentResult.rows.length > 0) {
        parentId = parentResult.rows[0].id;
        parentPath = parentResult.rows[0].path;
      }
    }

    const folderPath = parentPath ? `${parentPath}/${body.name.toLowerCase().replace(/\s+/g, '-')}` : `/${body.name.toLowerCase().replace(/\s+/g, '-')}`;

    // Check if path already exists
    const existingResult = await db.query(
      'SELECT id FROM media_asset_folders WHERE organization_id = $1 AND path = $2',
      [organizationId, folderPath]
    );
    if (existingResult.rows.length > 0) {
      return fail(res, 409, 'folder_exists', 'Folder with this path already exists');
    }

    // Create folder in storage (Google Drive)
    let driveFolderId: string | null = null;
    const settings = await mediaAssetStorageService.getSettings(organizationId);

    if (settings?.isConfigured && settings.storageBackend === 'google_drive') {
      let driveParentId: string | undefined;

      if (parentId) {
        const parentFolderResult = await db.query(
          'SELECT drive_folder_id FROM media_asset_folders WHERE id = $1',
          [parentId]
        );
        if (parentFolderResult.rows.length > 0) {
          driveParentId = parentFolderResult.rows[0].drive_folder_id;
        }
      } else if (settings.driveSharedDriveId) {
        driveParentId = settings.driveSharedDriveId;
      }

      const createResult = await mediaAssetStorageService.createFolder(organizationId, body.name, driveParentId);
      if (createResult.success && createResult.folderId) {
        driveFolderId = createResult.folderId;
      }
    }

    // Insert folder record
    const result = await db.query(
      `INSERT INTO media_asset_folders (organization_id, name, path, parent_id, drive_folder_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING
         id,
         organization_id as "organizationId",
         name,
         path,
         parent_id as "parentId",
         drive_folder_id as "driveFolderId",
         created_at as "createdAt",
         updated_at as "updatedAt"`,
      [organizationId, body.name, folderPath, parentId, driveFolderId]
    );

    logger.info('Folder created', { organizationId, folderId: result.rows[0].id });
    return created(res, result.rows[0]);
  } catch {
    logger.error('Failed to create a media folder', { organizationId });
    return serverError(res, 'Failed to create folder');
  }
});

/**
 * @openapi
 * /api/v1/media-files/folders/{id}:
 *   delete:
 *     summary: Delete a folder
 *     description: Delete an asset folder. The folder must be empty (no subfolders or assets).
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *         description: Folder ID
 *     responses:
 *       200:
 *         description: Folder deleted
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     deleted:
 *                       type: boolean
 *                     id:
 *                       type: string
 *       400:
 *         description: "The folder has subfolders or assets (`folder_not_empty`, `details.contains`)"
 *       404:
 *         description: "Folder not found (`not_found`)"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.delete('/folders/:id', requirePermission('signatures:delete'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const { id } = req.params;

  try {
    // Check if folder exists
    const folderResult = await db.query(
      'SELECT id, path FROM media_asset_folders WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );

    if (folderResult.rows.length === 0) {
      return notFound(res, 'Folder not found');
    }

    // Check if folder has children
    const childrenResult = await db.query(
      'SELECT COUNT(*) as count FROM media_asset_folders WHERE parent_id = $1',
      [id]
    );
    if (parseInt(childrenResult.rows[0].count) > 0) {
      return fail(res, 400, 'folder_not_empty', 'Cannot delete folder with subfolders', { contains: 'subfolders' });
    }

    // Check if folder has assets
    const assetsResult = await db.query(
      'SELECT COUNT(*) as count FROM media_assets WHERE folder_id = $1',
      [id]
    );
    if (parseInt(assetsResult.rows[0].count) > 0) {
      return fail(res, 400, 'folder_not_empty', 'Cannot delete folder with assets', { contains: 'assets' });
    }

    // Delete folder
    await db.query('DELETE FROM media_asset_folders WHERE id = $1', [id]);

    logger.info('Folder deleted', { organizationId, folderId: id });
    return ok(res, { deleted: true, id });
  } catch {
    logger.error('Failed to delete a media folder', { organizationId });
    return serverError(res, 'Failed to delete folder');
  }
});

// ============================================================================
// Asset Settings Routes (TASK-ASSET-012)
// ============================================================================

/**
 * @openapi
 * /api/v1/media-files/settings:
 *   get:
 *     summary: Get asset storage settings
 *     description: Get the current storage settings for media assets.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Storage settings
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     organizationId:
 *                       type: string
 *                       format: uuid
 *                     storageBackend:
 *                       type: string
 *                       enum: [google_drive, minio, local]
 *                     driveSharedDriveId:
 *                       type: string
 *                       nullable: true
 *                     driveRootFolderId:
 *                       type: string
 *                       nullable: true
 *                     cacheTtlSeconds:
 *                       type: integer
 *                     maxFileSizeMb:
 *                       type: integer
 *                     allowedMimeTypes:
 *                       type: array
 *                       items:
 *                         type: string
 *                     isConfigured:
 *                       type: boolean
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/settings', requirePermission('settings:read'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);

  try {
    const settings = await mediaAssetStorageService.getSettings(organizationId);

    if (!settings) {
      // Not set up yet: the defaults.
      return ok(res, {
        organizationId,
        storageBackend: 'google_drive',
        driveSharedDriveId: null,
        driveRootFolderId: null,
        cacheTtlSeconds: 3600,
        maxFileSizeMb: 10,
        allowedMimeTypes: [...DEFAULT_ALLOWED_MIME_TYPES],
        isConfigured: false,
      });
    }

    return ok(res, settings);
  } catch {
    logger.error('Failed to read media storage settings', { organizationId });
    return serverError(res, 'Failed to get settings');
  }
});

/**
 * @openapi
 * /api/v1/media-files/settings:
 *   put:
 *     summary: Update asset storage settings
 *     description: Update storage settings for media assets.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               storageBackend:
 *                 type: string
 *                 enum: [google_drive, minio, local]
 *               cacheTtlSeconds:
 *                 type: integer
 *               maxFileSizeMb:
 *                 type: integer
 *               allowedMimeTypes:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Settings updated
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.put('/settings', requirePermission('settings:write'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const body: UpdateMediaAssetSettingsRequest = req.body ?? {};

  try {
    const result = await mediaAssetStorageService.updateSettings(organizationId, {
      storageBackend: body.storageBackend,
      cacheTtlSeconds: body.cacheTtlSeconds,
      maxFileSizeMb: body.maxFileSizeMb,
      allowedMimeTypes: body.allowedMimeTypes,
    });

    if (!result.success) {
      // What the database said stays out of the reply and the log.
      logger.error('Media storage settings were not saved', { organizationId });
      return serverError(res, 'Failed to update settings');
    }

    const settings = await mediaAssetStorageService.getSettings(organizationId);
    return ok(res, settings);
  } catch {
    logger.error('Failed to update media storage settings', { organizationId });
    return serverError(res, 'Failed to update settings');
  }
});

/**
 * @openapi
 * /api/v1/media-files/status:
 *   get:
 *     summary: Get asset storage status
 *     description: Get the setup status for asset storage including Google Workspace integration.
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: Storage status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     isConfigured:
 *                       type: boolean
 *                     storageBackend:
 *                       type: string
 *                     hasGoogleWorkspace:
 *                       type: boolean
 *                     hasDriveAccess:
 *                       type: boolean
 *                     sharedDriveName:
 *                       type: string
 *                     folderCount:
 *                       type: integer
 *                     assetCount:
 *                       type: integer
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/status', requirePermission('signatures:read'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);

  try {
    const status = await mediaAssetStorageService.getStatus(organizationId);
    const settings = await mediaAssetStorageService.getSettings(organizationId);

    // Get folder and asset counts
    const folderCountResult = await db.query(
      'SELECT COUNT(*) as count FROM media_asset_folders WHERE organization_id = $1',
      [organizationId]
    );
    const assetCountResult = await db.query(
      'SELECT COUNT(*) as count FROM media_assets WHERE organization_id = $1',
      [organizationId]
    );

    // Check if Google Workspace is configured and enabled
    const gwResult = await db.query(
      `SELECT om.is_enabled FROM organization_modules om
       JOIN modules m ON om.module_id = m.id
       WHERE om.organization_id = $1 AND m.slug = 'google_workspace'`,
      [organizationId]
    );
    const hasGoogleWorkspace = gwResult.rows.length > 0 && gwResult.rows[0].is_enabled;

    // Check if Drive API is accessible (independent of asset storage setup)
    // If already configured and can upload, use that
    // Otherwise, test Drive API access using the workspace credentials
    let hasDriveAccess = status.canUpload;
    if (!hasDriveAccess && hasGoogleWorkspace) {
      // Test Drive API access using Google Workspace service
      const driveTestResult = await googleDriveService.testConnection(organizationId);
      hasDriveAccess = driveTestResult.success;
    }

    const setupStatus: MediaAssetSetupStatus = {
      isConfigured: status.isConfigured,
      storageBackend: status.backend,
      hasGoogleWorkspace,
      hasDriveAccess,
      sharedDriveName: settings?.driveSharedDriveId ? 'Helios Assets' : undefined,
      folderCount: parseInt(folderCountResult.rows[0]?.count || '0'),
      assetCount: parseInt(assetCountResult.rows[0]?.count || '0'),
    };

    return ok(res, setupStatus);
  } catch {
    logger.error('Failed to read media storage status', { organizationId });
    return serverError(res, 'Failed to get status');
  }
});

/**
 * @openapi
 * /api/v1/media-files/setup:
 *   post:
 *     summary: Initialize asset storage
 *     description: Set up asset storage backend (create Shared Drive, folders, etc.).
 *     tags: [Media Files]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               backend:
 *                 type: string
 *                 enum: [google_drive, minio, local]
 *                 default: google_drive
 *     responses:
 *       200:
 *         description: Storage setup complete
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         description: "Storage was not set up (`internal_error`, fixed text)"
 */
router.post('/setup', requirePermission('admin:full'), async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const { backend = 'google_drive' } = req.body ?? {};

  try {
    const result = await mediaAssetStorageService.setupStorage(organizationId, backend as StorageBackend);

    if (!result.success) {
      // What Google or storage said stays out of the reply and the log.
      logger.error('Media storage was not set up', { organizationId });
      return serverError(res, SETUP_FAILED);
    }

    // Get updated status
    const status = await mediaAssetStorageService.getStatus(organizationId);

    logger.info('Asset storage setup complete', { organizationId, backend });
    return ok(res, status);
  } catch {
    logger.error('Failed to set up media storage', { organizationId });
    return serverError(res, SETUP_FAILED);
  }
});

export default router;

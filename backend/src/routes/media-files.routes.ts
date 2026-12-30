import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response } from 'express';
import multer from 'multer';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { authenticateToken } from '../middleware/auth.js';
import { mediaAssetStorageService, DEFAULT_ALLOWED_MIME_TYPES } from '../services/media-asset-storage.service.js';
import { mediaAssetCacheService } from '../services/media-asset-cache.service.js';
import { googleDriveService } from '../services/google-drive.service.js';
import { assetStorageReady, isServableImageType, sniffImageType } from '../lib/asset-images.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { created, fail, isUuid, listReply, notFound, ok, readListQuery, serverError } from '../lib/api-reply.js';
import type {
  MediaAsset,
  MediaAssetWithUrl,
  MediaAssetFolder,
  FolderTreeNode,
  ListMediaAssetsQuery,
  CreateMediaAssetFolderRequest,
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
 *         organization_id:
 *           type: string
 *           format: uuid
 *         storage_type:
 *           type: string
 *           enum: [google_drive, minio, local]
 *         storage_path:
 *           type: string
 *         name:
 *           type: string
 *         filename:
 *           type: string
 *         mime_type:
 *           type: string
 *         size_bytes:
 *           type: integer
 *         folder_id:
 *           type: string
 *           format: uuid
 *           nullable: true
 *         category:
 *           type: string
 *           enum: [logo, icon, banner, signature, other]
 *           nullable: true
 *         access_token:
 *           type: string
 *         is_public:
 *           type: boolean
 *         access_count:
 *           type: integer
 *         public_url:
 *           type: string
 *         created_at:
 *           type: string
 *           format: date-time
 *         updated_at:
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
 *         parent_id:
 *           type: string
 *           format: uuid
 *           nullable: true
 *         drive_folder_id:
 *           type: string
 *           nullable: true
 *         children:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/MediaAssetFolder'
 */

/** Field names this API had before they were snake_case: refused, naming the new one. */
const refuseOldNames = refuseRetiredNames({ folderId: 'folder_id', deleteFile: 'delete_file', parentPath: 'parent_path' });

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

/** The signed-in account (the session's `userId`), recorded as an upload's `created_by`. */
function getUserId(req: Request): string | null {
  return req.user?.userId ?? null;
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
  return { ...row, public_url: getPublicUrl(row.access_token, row.filename) };
}

/** The columns of an asset as the routes answer them. */
const ASSET_COLUMNS = `
  id,
  organization_id,
  storage_type,
  storage_path,
  name,
  filename,
  mime_type,
  size_bytes,
  folder_id,
  category,
  access_token,
  is_public,
  access_count,
  last_accessed_at,
  created_by,
  created_at,
  updated_at`;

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
 *         name: folder_id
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
router.get('/', requirePermission('signatures:read'), refuseOldNames, async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const q = readListQuery(req, res);
  if (!q) return;
  const { folder_id: folderId, category, search } = req.query as ListMediaAssetsQuery;
  if (folderId && !isUuid(folderId)) {
    return fail(res, 400, 'invalid_id', 'Invalid folder ID');
  }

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
 *   delete:
 *     summary: Delete an asset
 *     description: >-
 *       Removes the asset from the media library, so its public address stops working. The file
 *       stays in storage unless `delete_file` is true.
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
 *         name: delete_file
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
router.delete('/:id', requirePermission('signatures:delete'), refuseOldNames, async (req: Request, res: Response, next) => {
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
    const deleteFromStorage = req.query.delete_file === 'true';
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
 *     description: Upload an image (PNG, JPEG, GIF or WebP, read from the file itself) and register it as a media asset. The asset records who uploaded it (`created_by`).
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
 *               folder_id:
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
 *         description: "No file (`validation_failed`), a file type the settings do not allow (`file_type_not_allowed`, `details.allowed_types`) a file over the size limit (`file_too_large`, `details.max_size_mb`), or a `folder_id` that is not a UUID (`invalid_id`)"
 *       409:
 *         description: "Media storage is not set up with an assets location and MinIO is not available to set it up (`not_configured`), or the chosen folder is not in the assets location (`folder_outside_storage`); nothing is stored"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
// The form's fields are read by multer, so the old names are refused after it.
router.post('/upload', requirePermission('signatures:write'), upload.single('file'), refuseOldNames, async (req: Request, res: Response) => {
  const organizationId = getOrganizationId(req);
  const userId = getUserId(req);

  if (!req.file) {
    return fail(res, 400, 'validation_failed', 'No file provided', { fields: [{ field: 'file', message: 'No file provided' }] });
  }

  const { name, folder_id: folderId, category } = req.body ?? {};
  const file = req.file;

  if (folderId && !isUuid(folderId)) {
    return fail(res, 400, 'invalid_id', 'Invalid folder ID');
  }

  try {
    // The organization's list, narrowed to the types the asset proxy serves.
    let settings = await mediaAssetStorageService.getSettings(organizationId);
    const chosen = settings?.allowedMimeTypes?.length ? settings.allowedMimeTypes : [...DEFAULT_ALLOWED_MIME_TYPES];
    const allowedTypes = chosen.filter(isServableImageType);
    const typeRefused = () => fail(res, 400, 'file_type_not_allowed',
      `File type not allowed. Allowed types: ${allowedTypes.join(', ')}`, { allowed_types: allowedTypes });

    if (!(allowedTypes as string[]).includes(file.mimetype)) {
      return typeRefused();
    }

    // Validate file size
    const maxSizeMb = settings?.maxFileSizeMb || 10;
    if (file.size > maxSizeMb * 1024 * 1024) {
      return fail(res, 400, 'file_too_large', `File too large. Maximum size: ${maxSizeMb}MB`, { max_size_mb: maxSizeMb });
    }

    // What the file is, from its bytes: the declared type is not trusted.
    const fileType = sniffImageType(file.buffer);
    if (!fileType || !allowedTypes.includes(fileType)) {
      return typeRefused();
    }

    // No storage set up yet: use MinIO when it answers, as opening Media Files
    // does, so the first upload from the asset picker or a banner works.
    if (!settings?.isConfigured && await mediaAssetStorageService.autoConfigureMinio(organizationId)) {
      settings = await mediaAssetStorageService.getSettings(organizationId);
    }

    // Without an assets location the file would be stored where its link never
    // works (for Drive, the admin's own My Drive): nothing is written.
    if (!assetStorageReady(settings)) {
      return fail(res, 409, 'not_configured',
        'Media storage is not set up. Open Media Files and finish setting up storage, then upload again.');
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
      fileType,
      driveFolderId
    );

    if (uploadResult.error === 'folder_outside') {
      return fail(res, 409, 'folder_outside_storage',
        'This folder is not in the media storage location. Choose another folder, or upload without one.');
    }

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
        fileType,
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
        organization_id,
        name,
        path,
        parent_id,
        drive_folder_id,
        created_at,
        updated_at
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
        drive_folder_id: folder.drive_folder_id,
        children: [],
      });
    }

    // Second pass: build tree
    for (const folder of folders) {
      const node = folderMap.get(folder.id)!;
      if (folder.parent_id && folderMap.has(folder.parent_id)) {
        folderMap.get(folder.parent_id)!.children.push(node);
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
 *               parent_path:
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
router.post('/folders', requirePermission('signatures:write'), refuseOldNames, async (req: Request, res: Response) => {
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

    if (body.parent_path) {
      const parentResult = await db.query(
        'SELECT id, path FROM media_asset_folders WHERE organization_id = $1 AND path = $2',
        [organizationId, body.parent_path]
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
      // The service takes the parent's media_asset_folders id and finds its
      // Drive folder (or the assets location for a top-level folder).
      const createResult = await mediaAssetStorageService.createFolder(organizationId, body.name, parentId ?? undefined);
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
         organization_id,
         name,
         path,
         parent_id,
         drive_folder_id,
         created_at,
         updated_at`,
      [organizationId, body.name, folderPath, parentId, driveFolderId]
    );

    logger.info('Folder created', { organizationId, folderId: result.rows[0].id });
    return created(res, result.rows[0]);
  } catch {
    logger.error('Failed to create a media folder', { organizationId });
    return serverError(res, 'Failed to create folder');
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
 *                     organization_id:
 *                       type: string
 *                       format: uuid
 *                     storage_backend:
 *                       type: string
 *                       enum: [google_drive, minio, local]
 *                     drive_shared_drive_id:
 *                       type: string
 *                       nullable: true
 *                     drive_root_folder_id:
 *                       type: string
 *                       nullable: true
 *                     cache_ttl_seconds:
 *                       type: integer
 *                     max_file_size_mb:
 *                       type: integer
 *                     allowed_mime_types:
 *                       type: array
 *                       items:
 *                         type: string
 *                     is_configured:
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
        organization_id: organizationId,
        storage_backend: 'google_drive',
        drive_shared_drive_id: null,
        drive_root_folder_id: null,
        cache_ttl_seconds: 3600,
        max_file_size_mb: 10,
        allowed_mime_types: [...DEFAULT_ALLOWED_MIME_TYPES],
        is_configured: false,
      });
    }

    return ok(res, {
      organization_id: settings.organizationId,
      storage_backend: settings.storageBackend,
      drive_shared_drive_id: settings.driveSharedDriveId,
      drive_root_folder_id: settings.driveRootFolderId,
      cache_ttl_seconds: settings.cacheTtlSeconds,
      max_file_size_mb: settings.maxFileSizeMb,
      allowed_mime_types: settings.allowedMimeTypes,
      is_configured: settings.isConfigured,
      created_at: settings.createdAt,
      updated_at: settings.updatedAt,
    });
  } catch {
    logger.error('Failed to read media storage settings', { organizationId });
    return serverError(res, 'Failed to get settings');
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
 *                     is_configured:
 *                       type: boolean
 *                     storage_backend:
 *                       type: string
 *                     has_google_workspace:
 *                       type: boolean
 *                     has_drive_access:
 *                       type: boolean
 *                     shared_drive_name:
 *                       type: string
 *                     folder_count:
 *                       type: integer
 *                     asset_count:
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
      is_configured: status.isConfigured,
      storage_backend: status.backend,
      has_google_workspace: hasGoogleWorkspace,
      has_drive_access: hasDriveAccess,
      shared_drive_name: settings?.driveSharedDriveId ? 'Helios Assets' : undefined,
      folder_count: parseInt(folderCountResult.rows[0]?.count || '0'),
      asset_count: parseInt(assetCountResult.rows[0]?.count || '0'),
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
 *     operationId: set_up_media_storage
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
    return ok(res, {
      is_configured: status.isConfigured,
      backend: status.backend,
      shared_drive_id: status.sharedDriveId,
      can_upload: status.canUpload,
      error: status.error,
    });
  } catch {
    logger.error('Failed to set up media storage', { organizationId });
    return serverError(res, SETUP_FAILED);
  }
});

export default router;

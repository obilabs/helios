import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import { googleDriveService } from './google-drive.service.js';
import { s3Service } from './s3.service.js';
import { IMAGE_EXTENSIONS, SERVABLE_IMAGE_TYPES, isServableImageType } from '../lib/asset-images.js';
import type {
  StorageBackend,
  StorageUploadResult,
  MediaAssetSettings,
} from '../types/media-assets.js';

/**
 * File types an organization may upload when it has not chosen its own list:
 * every type the asset proxy serves (lib/asset-images.ts).
 */
export const DEFAULT_ALLOWED_MIME_TYPES: readonly string[] = [...SERVABLE_IMAGE_TYPES];

/** A Drive file id: letters, digits, '-' and '_'. */
const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{10,200}$/;

/**
 * True when `key` is a media library object of `organizationId` in the public
 * bucket: `<organization id>/public/...` (s3.service generateFileKey), plain
 * path characters only.
 */
export function isAssetObjectKey(organizationId: string, key: string): boolean {
  const prefix = `${organizationId}/public/`;
  return key.startsWith(prefix)
    && /^[A-Za-z0-9._/-]+$/.test(key)
    && !key.split('/').some((part) => part === '' || part === '.' || part === '..');
}

/**
 * Media Asset Storage Service
 *
 * Provides a unified interface for storing and retrieving media assets
 * across different storage backends (Google Drive, MinIO).
 *
 * This service handles:
 * - File upload to the configured storage backend
 * - File download/retrieval
 * - Folder management
 * - Backend-agnostic operations
 *
 * Note: This service requires organizationId for all operations since
 * credentials are stored per-organization. This differs from the generic
 * IAssetStorageService interface which is organization-agnostic.
 */
export class MediaAssetStorageService {
  /**
   * Get storage settings for an organization
   */
  async getSettings(organizationId: string): Promise<MediaAssetSettings | null> {
    try {
      const result = await db.query(
        `SELECT
          organization_id,
          storage_backend,
          drive_shared_drive_id,
          drive_root_folder_id,
          cache_ttl_seconds,
          max_file_size_mb,
          allowed_mime_types,
          is_configured,
          created_at,
          updated_at
        FROM media_asset_settings
        WHERE organization_id = $1`,
        [organizationId]
      );

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];
      return {
        organizationId: row.organization_id,
        storageBackend: row.storage_backend as StorageBackend,
        driveSharedDriveId: row.drive_shared_drive_id,
        driveRootFolderId: row.drive_root_folder_id,
        cacheTtlSeconds: row.cache_ttl_seconds,
        maxFileSizeMb: row.max_file_size_mb,
        // A settings row saved without a list holds NULL here. An empty list
        // would refuse every upload, so it means "use the defaults".
        allowedMimeTypes: row.allowed_mime_types?.length
          ? row.allowed_mime_types
          : [...DEFAULT_ALLOWED_MIME_TYPES],
        isConfigured: row.is_configured,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    } catch (error) {
      logger.error('Failed to get storage settings', { organizationId, error });
      return null;
    }
  }

  /**
   * Initialize or update storage settings
   */
  async updateSettings(
    organizationId: string,
    settings: Partial<MediaAssetSettings>
  ): Promise<{ success: boolean; error?: string }> {
    try {
      await db.query(
        `INSERT INTO media_asset_settings (
          organization_id,
          storage_backend,
          drive_shared_drive_id,
          drive_root_folder_id,
          cache_ttl_seconds,
          max_file_size_mb,
          allowed_mime_types,
          is_configured
        ) VALUES (
          $1,
          COALESCE($2, 'google_drive'),
          $3,
          $4,
          COALESCE($5::integer, 3600),
          COALESCE($6::integer, 10),
          $7,
          COALESCE($8::boolean, false)
        )
        ON CONFLICT (organization_id) DO UPDATE SET
          storage_backend = COALESCE($2, media_asset_settings.storage_backend),
          drive_shared_drive_id = COALESCE($3, media_asset_settings.drive_shared_drive_id),
          drive_root_folder_id = COALESCE($4, media_asset_settings.drive_root_folder_id),
          cache_ttl_seconds = COALESCE($5, media_asset_settings.cache_ttl_seconds),
          max_file_size_mb = COALESCE($6, media_asset_settings.max_file_size_mb),
          allowed_mime_types = COALESCE($7, media_asset_settings.allowed_mime_types),
          is_configured = COALESCE($8, media_asset_settings.is_configured),
          updated_at = NOW()`,
        [
          organizationId,
          // A field the caller did not send is passed as NULL, so an update
          // keeps the stored value and only a first save takes the default.
          settings.storageBackend || null,
          settings.driveSharedDriveId || null,
          settings.driveRootFolderId || null,
          settings.cacheTtlSeconds || null,
          settings.maxFileSizeMb || null,
          settings.allowedMimeTypes?.length ? settings.allowedMimeTypes : null,
          settings.isConfigured ?? null,
        ]
      );

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to update storage settings', { organizationId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Upload a file to storage
   */
  async uploadFile(
    organizationId: string,
    file: Buffer,
    filename: string,
    mimeType: string,
    folderId?: string
  ): Promise<{ success: boolean; result?: StorageUploadResult; error?: string }> {
    const settings = await this.getSettings(organizationId);
    const backend = settings?.storageBackend || 'google_drive';

    if (backend === 'google_drive') {
      return this.uploadToGoogleDrive(organizationId, file, filename, mimeType, folderId, settings);
    } else if (backend === 'minio') {
      return this.uploadToMinIO(organizationId, file, filename, mimeType, folderId);
    } else {
      return { success: false, error: `Unsupported storage backend: ${backend}` };
    }
  }

  /**
   * Upload file to Google Drive
   */
  private async uploadToGoogleDrive(
    organizationId: string,
    file: Buffer,
    filename: string,
    mimeType: string,
    folderId?: string,
    settings?: MediaAssetSettings | null
  ): Promise<{ success: boolean; result?: StorageUploadResult; error?: string }> {
    // The chosen folder, else the assets root folder, else the assets Shared
    // Drive: never the admin's own My Drive (the asset proxy serves only files
    // inside the assets location). With no assets location, nothing is written.
    const location = { sharedDriveId: settings?.driveSharedDriveId, rootFolderId: settings?.driveRootFolderId };
    const parentFolderId = folderId || location.rootFolderId || location.sharedDriveId || undefined;
    if (!parentFolderId) {
      return { success: false, error: 'not_configured' };
    }

    // A chosen folder has to be inside the assets location too (a folder made
    // on an earlier Shared Drive, or outside it, would give a link that never works).
    if (folderId) {
      const where = await googleDriveService.assetLocationOf(organizationId, folderId, location);
      if (where.status === 'outside') return { success: false, error: 'folder_outside' };
      if (where.status !== 'inside') return { success: false, error: 'upload_failed' };
    }

    // Upload to Google Drive
    return googleDriveService.uploadFile(organizationId, file, filename, mimeType, parentFolderId);
  }

  /**
   * Upload file to MinIO
   */
  private async uploadToMinIO(
    organizationId: string,
    file: Buffer,
    filename: string,
    mimeType: string,
    folderId?: string
  ): Promise<{ success: boolean; result?: StorageUploadResult; error?: string }> {
    // The stored key's extension comes from the file's type, never the
    // browser's file name (which may have no extension, or characters a key
    // the asset proxy serves must not hold).
    if (!isServableImageType(mimeType)) {
      return { success: false, error: 'not_an_image' };
    }
    try {
      // Upload to MinIO via S3 service (public bucket for assets)
      const uploadResult = await s3Service.uploadFile(
        file,
        {
          organizationId,
          category: 'public',
          originalName: `upload.${IMAGE_EXTENSIONS[mimeType]}`,
          mimeType,
          size: file.length,
        },
        true // Assets are public
      );

      if (!uploadResult.success) {
        return { success: false, error: uploadResult.error };
      }

      logger.info('A media file was uploaded to MinIO', { organizationId });

      return {
        success: true,
        result: {
          storagePath: uploadResult.key!,
          webViewLink: uploadResult.url,
        },
      };
    } catch {
      logger.error('A media file was not uploaded to MinIO', { organizationId });
      return { success: false, error: 'upload_failed' };
    }
  }

  /**
   * Read a media library file for the public asset proxy, only from inside the
   * organization's assets location:
   * - Google Drive: on the assets Shared Drive or under the assets root folder
   *   (checked from Drive's own metadata before the content is read);
   * - MinIO: the public bucket, under `<organization id>/public/`.
   * Anything else is `outside`, and nothing is fetched when the path alone
   * shows it. Failures are logged with fixed text and the organization id only.
   */
  async getAssetFile(
    organizationId: string,
    storagePath: string,
    storageType: StorageBackend
  ): Promise<{ status: 'ok'; data: Buffer } | { status: 'outside' } | { status: 'unavailable' }> {
    if (storageType === 'google_drive') {
      if (!DRIVE_FILE_ID.test(storagePath)) return { status: 'outside' };
      const settings = await this.getSettings(organizationId);
      return googleDriveService.downloadAssetFile(organizationId, storagePath, {
        sharedDriveId: settings?.driveSharedDriveId,
        rootFolderId: settings?.driveRootFolderId,
      });
    }
    if (storageType === 'minio') {
      if (!isAssetObjectKey(organizationId, storagePath)) return { status: 'outside' };
      try {
        const data = await s3Service.downloadFile(storagePath, true);
        return data ? { status: 'ok', data } : { status: 'unavailable' };
      } catch {
        logger.error('A media file was not read from MinIO', { organizationId });
        return { status: 'unavailable' };
      }
    }
    return { status: 'outside' };
  }

  /**
   * Delete a file from storage
   */
  async deleteFile(
    organizationId: string,
    storagePath: string,
    storageType: StorageBackend = 'google_drive'
  ): Promise<{ success: boolean; error?: string }> {
    if (storageType === 'google_drive') {
      return googleDriveService.deleteFile(organizationId, storagePath);
    } else if (storageType === 'minio') {
      try {
        const deleted = await s3Service.deleteFile(storagePath, true);
        if (!deleted) {
          return { success: false, error: 'Failed to delete file from MinIO' };
        }
        logger.info('File deleted from MinIO', { organizationId, storagePath });
        return { success: true };
      } catch (error: any) {
        logger.error('Failed to delete file from MinIO', { organizationId, storagePath, error: error.message });
        return { success: false, error: error.message };
      }
    } else {
      return { success: false, error: `Unsupported storage type: ${storageType}` };
    }
  }

  /**
   * Create a folder in storage
   */
  async createFolder(
    organizationId: string,
    name: string,
    parentFolderId?: string
  ): Promise<{ success: boolean; folderId?: string; error?: string }> {
    const settings = await this.getSettings(organizationId);
    const backend = settings?.storageBackend || 'google_drive';

    if (backend === 'google_drive') {
      // `parentFolderId` is a media_asset_folders id: its Drive folder is the
      // parent. Without one, the assets root folder or the assets Shared Drive;
      // never the admin's own My Drive.
      let driveParentId: string | undefined;
      if (parentFolderId) {
        const folderResult = await db.query(
          `SELECT drive_folder_id FROM media_asset_folders
           WHERE organization_id = $1 AND id = $2`,
          [organizationId, parentFolderId]
        );
        driveParentId = folderResult.rows[0]?.drive_folder_id || undefined;
      }
      driveParentId = driveParentId || settings?.driveRootFolderId || settings?.driveSharedDriveId || undefined;
      if (!driveParentId) {
        return { success: false, error: 'not_configured' };
      }

      return googleDriveService.createFolder(organizationId, name, driveParentId);
    } else if (backend === 'minio') {
      // MinIO doesn't have real folders, just object prefixes
      // Return a fake folder ID
      return { success: true, folderId: `minio:${organizationId}/${name}` };
    } else {
      return { success: false, error: `Unsupported storage backend: ${backend}` };
    }
  }

  /**
   * Setup storage for an organization (create Shared Drive and folders)
   */
  async setupStorage(
    organizationId: string,
    backend: StorageBackend = 'google_drive'
  ): Promise<{ success: boolean; error?: string }> {
    if (backend === 'google_drive') {
      return this.setupGoogleDriveStorage(organizationId);
    } else if (backend === 'minio') {
      return this.setupMinIOStorage(organizationId);
    } else {
      return { success: false, error: `Unsupported storage backend: ${backend}` };
    }
  }

  /**
   * Setup Google Drive storage
   */
  private async setupGoogleDriveStorage(
    organizationId: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Test connection first
      const connectionTest = await googleDriveService.testConnection(organizationId);
      if (!connectionTest.success) {
        return { success: false, error: connectionTest.error };
      }

      // Create the Shared Drive and folders
      const setupResult = await googleDriveService.setupAssetsDrive(organizationId);
      if (!setupResult.success) {
        return { success: false, error: setupResult.error };
      }

      // Update database with Drive IDs
      await db.inTransaction(async () => {
        // Save settings
        await this.updateSettings(organizationId, {
          storageBackend: 'google_drive',
          driveSharedDriveId: setupResult.sharedDriveId,
          isConfigured: true,
        });

        // Update folder records with Drive folder IDs
        if (setupResult.folders) {
          for (const folder of setupResult.folders) {
            await db.query(
              `UPDATE media_asset_folders
               SET drive_folder_id = $1, updated_at = NOW()
               WHERE organization_id = $2 AND path = $3`,
              [folder.driveFolderId, organizationId, folder.path]
            );
          }
        }
      });

      logger.info('Google Drive storage setup complete', {
        organizationId,
        sharedDriveId: setupResult.sharedDriveId,
        folderCount: setupResult.folders?.length || 0,
      });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to setup Google Drive storage', { organizationId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Setup MinIO storage
   */
  private async setupMinIOStorage(
    organizationId: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      // Initialize S3 service (creates buckets if they don't exist)
      await s3Service.initialize();

      // Save settings to database
      await this.updateSettings(organizationId, {
        storageBackend: 'minio',
        isConfigured: true,
      });

      logger.info('MinIO storage setup complete', { organizationId });
      return { success: true };
    } catch (error: any) {
      logger.error('Failed to setup MinIO storage', { organizationId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Check if storage is configured for an organization
   */
  /**
   * With no storage set up, use MinIO when it answers: the first visit to
   * Media Files (`getStatus`) and the first upload from anywhere both do this,
   * so an upload from the asset picker or a campaign banner works first time.
   * Answers true when MinIO is now the configured storage. Only for an
   * organization with no configured storage; a configured one is left as it is.
   */
  async autoConfigureMinio(organizationId: string): Promise<boolean> {
    try {
      await s3Service.initialize();
      await s3Service.listFiles(`${organizationId}/`, true);
    } catch {
      logger.debug('MinIO not available for auto-config', { organizationId });
      return false;
    }
    // Only an organization with no configured storage is switched to MinIO,
    // decided by the database row itself: a settings read that failed (and so
    // looked unconfigured) never overwrites storage someone has set up.
    try {
      const result = await db.query(
        `INSERT INTO media_asset_settings (organization_id, storage_backend, is_configured)
         VALUES ($1, 'minio', true)
         ON CONFLICT (organization_id) DO UPDATE SET
           storage_backend = 'minio',
           is_configured = true,
           updated_at = NOW()
         WHERE media_asset_settings.is_configured IS NOT TRUE
         RETURNING organization_id`,
        [organizationId]
      );
      const configured = (result.rows?.length ?? 0) > 0;
      if (configured) {
        logger.info('MinIO detected, auto-configured as default storage', { organizationId });
      }
      return configured;
    } catch {
      logger.error('Failed to auto-configure MinIO storage', { organizationId });
      return false;
    }
  }

  async isConfigured(organizationId: string): Promise<boolean> {
    const settings = await this.getSettings(organizationId);
    return settings?.isConfigured ?? false;
  }

  /**
   * Get storage status
   * Auto-configures MinIO if it's available and no storage is configured
   */
  async getStatus(organizationId: string): Promise<{
    isConfigured: boolean;
    backend: StorageBackend;
    sharedDriveId?: string;
    canUpload: boolean;
    error?: string;
  }> {
    const settings = await this.getSettings(organizationId);

    // Auto-configure MinIO if no storage is set up
    if (!settings || !settings.isConfigured) {
      if (await this.autoConfigureMinio(organizationId)) {
        return {
          isConfigured: true,
          backend: 'minio',
          canUpload: true,
        };
      } else {
        // MinIO not available, return unconfigured status
        return {
          isConfigured: false,
          backend: 'minio', // Default to MinIO (not Google Drive)
          canUpload: false,
          error: 'Storage not configured. MinIO service may not be running.',
        };
      }
    }

    // Test if we can actually access storage
    if (settings.storageBackend === 'google_drive') {
      const testResult = await googleDriveService.testConnection(organizationId);
      return {
        isConfigured: true,
        backend: 'google_drive',
        sharedDriveId: settings.driveSharedDriveId || undefined,
        canUpload: testResult.success,
        error: testResult.error,
      };
    }

    if (settings.storageBackend === 'minio') {
      try {
        // Test MinIO by checking if we can list files
        await s3Service.initialize();
        await s3Service.listFiles(`${organizationId}/`, true);
        return {
          isConfigured: true,
          backend: 'minio',
          canUpload: true,
        };
      } catch (error: any) {
        return {
          isConfigured: true,
          backend: 'minio',
          canUpload: false,
          error: error.message,
        };
      }
    }

    return {
      isConfigured: settings.isConfigured,
      backend: settings.storageBackend,
      canUpload: false,
      error: 'Storage backend not fully implemented',
    };
  }
}

// Singleton instance
export const mediaAssetStorageService = new MediaAssetStorageService();

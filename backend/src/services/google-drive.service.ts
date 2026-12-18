import { google, drive_v3 } from 'googleapis';
import { JWT } from 'google-auth-library';
import { userClient } from '../lib/google-delegation-subject.js';
import { Readable } from 'stream';
import { decodeServiceAccountKey } from './gw-credentials.js';
import { logger } from '../utils/logger.js';
import { db } from '../database/connection.js';
import type { ServiceAccountCredentials } from './google-workspace.service.js';
import type { StorageUploadResult } from '../types/media-assets.js';

/**
 * Google Drive Service for Asset Management
 *
 * This service handles file operations for the media asset proxy feature:
 * - Upload files to Google Drive (Shared Drives)
 * - Download files from Drive
 * - Create folders
 * - List files
 * - Manage Shared Drives
 *
 * Uses domain-wide delegation via service account.
 */
export class GoogleDriveService {
  // Required scopes for Drive operations
  private static readonly SCOPES = [
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/drive.file',
  ];

  /**
   * Get service account credentials for an organization
   */
  private async getCredentials(organizationId: string): Promise<ServiceAccountCredentials | null> {
    try {
      const result = await db.query(
        'SELECT service_account_key FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );

      if (result.rows.length === 0) {
        return null;
      }

      return decodeServiceAccountKey(result.rows[0].service_account_key);
    } catch (error) {
      logger.error('Failed to get credentials', { organizationId, error });
      return null;
    }
  }

  /**
   * Get admin email for impersonation
   */
  private async getAdminEmail(organizationId: string): Promise<string | null> {
    try {
      const result = await db.query(
        'SELECT admin_email FROM gw_credentials WHERE organization_id = $1',
        [organizationId]
      );
      return result.rows[0]?.admin_email || null;
    } catch (error) {
      return null;
    }
  }

  /**
   * Create authenticated Drive client
   */
  private createDriveClient(credentials: ServiceAccountCredentials, adminEmail: string): drive_v3.Drive {
    const jwtClient = new JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: GoogleDriveService.SCOPES,
      subject: adminEmail, // Domain-wide delegation
    });

    return google.drive({ version: 'v3', auth: jwtClient });
  }

  /**
   * Get authenticated Drive client for an organization.
   *
   * `subject` is the domain-wide-delegation user the JWT impersonates. When
   * omitted the client acts AS the org admin — the original behavior every
   * existing caller relies on. Callers may pass a specific user (e.g. the TARGET
   * mailbox during an M365 -> Google migration) so uploaded files land in, and
   * are owned by, that user's own My Drive rather than the admin's. A given
   * subject outside the workspace's verified domains is refused (no token).
   */
  async getDriveClient(organizationId: string, subject?: string): Promise<drive_v3.Drive | null> {
    const credentials = await this.getCredentials(organizationId);
    if (!credentials) {
      logger.error('No credentials found', { organizationId });
      return null;
    }

    // Explicit subject wins, checked like every per-person client.
    if (subject) {
      const auth = await userClient(organizationId, credentials, subject, GoogleDriveService.SCOPES);
      return google.drive({ version: 'v3', auth });
    }

    // Otherwise the org admin (default).
    const impersonationSubject = await this.getAdminEmail(organizationId);
    if (!impersonationSubject) {
      logger.error('No impersonation subject found (no admin email)', { organizationId });
      return null;
    }

    return this.createDriveClient(credentials, impersonationSubject);
  }

  /**
   * Test Drive access
   */
  async testConnection(organizationId: string): Promise<{ success: boolean; error?: string }> {
    try {
      const drive = await this.getDriveClient(organizationId);
      if (!drive) {
        return { success: false, error: 'No credentials configured' };
      }

      // Try to list Shared Drives
      const response = await drive.drives.list({
        pageSize: 1,
      });

      logger.info('Drive connection test successful', {
        organizationId,
        sharedDriveCount: response.data.drives?.length || 0,
      });

      return { success: true };
    } catch (error: any) {
      logger.error('Drive connection test failed', {
        organizationId,
        error: error.message,
      });

      let errorMessage = 'Failed to connect to Google Drive';
      if (error.message?.includes('unauthorized_client')) {
        errorMessage = 'Drive API not enabled or service account not authorized. Add drive scope to domain-wide delegation.';
      } else if (error.message?.includes('invalid_grant')) {
        errorMessage = 'Invalid service account credentials or domain-wide delegation not configured.';
      }

      return { success: false, error: errorMessage };
    }
  }

  /**
   * Create a new Shared Drive
   */
  async createSharedDrive(
    organizationId: string,
    name: string
  ): Promise<{ success: boolean; driveId?: string; error?: string }> {
    try {
      const drive = await this.getDriveClient(organizationId);
      if (!drive) {
        return { success: false, error: 'No credentials configured' };
      }

      // Create the Shared Drive
      // requestId is required to prevent duplicate creation
      const requestId = `helios-${organizationId}-${Date.now()}`;

      const response = await drive.drives.create({
        requestId,
        requestBody: {
          name,
        },
      });

      logger.info('Created Shared Drive', {
        organizationId,
        driveId: response.data.id,
        name,
      });

      return { success: true, driveId: response.data.id! };
    } catch (error: any) {
      logger.error('Failed to create Shared Drive', { organizationId, name, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Create a folder in Google Drive
   */
  async createFolder(
    organizationId: string,
    name: string,
    parentFolderId?: string,
    sharedDriveId?: string
  ): Promise<{ success: boolean; folderId?: string; error?: string }> {
    try {
      const drive = await this.getDriveClient(organizationId);
      if (!drive) {
        return { success: false, error: 'No credentials configured' };
      }

      const parents: string[] = [];
      if (parentFolderId) {
        parents.push(parentFolderId);
      } else if (sharedDriveId) {
        parents.push(sharedDriveId);
      }

      const requestBody: drive_v3.Schema$File = {
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: parents.length > 0 ? parents : undefined,
      };

      const response = await drive.files.create({
        requestBody,
        supportsAllDrives: true,
        fields: 'id, name',
      });

      logger.info('Created folder in Drive', {
        organizationId,
        folderId: response.data.id,
        name,
        parent: parentFolderId || sharedDriveId,
      });

      return { success: true, folderId: response.data.id! };
    } catch (error: any) {
      logger.error('Failed to create folder', { organizationId, name, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Upload a file to Google Drive.
   *
   * `subject` (optional) is the domain-wide-delegation user the upload runs AS.
   * Omit it (the default) to preserve today's behavior — the file is created by
   * the org admin. Pass a specific user (e.g. the TARGET user of an M365 ->
   * Google migration) to have the file created in, and owned by, that user's own
   * My Drive. Existing callers pass nothing and are unaffected.
   */
  async uploadFile(
    organizationId: string,
    fileBuffer: Buffer,
    filename: string,
    mimeType: string,
    parentFolderId?: string,
    subject?: string
  ): Promise<{ success: boolean; result?: StorageUploadResult; error?: string }> {
    try {
      const drive = await this.getDriveClient(organizationId, subject);
      if (!drive) {
        return { success: false, error: 'No credentials configured' };
      }

      // Create readable stream from buffer
      const stream = Readable.from(fileBuffer);

      const requestBody: drive_v3.Schema$File = {
        name: filename,
        parents: parentFolderId ? [parentFolderId] : undefined,
      };

      const response = await drive.files.create({
        requestBody,
        media: {
          mimeType,
          body: stream,
        },
        supportsAllDrives: true,
        fields: 'id, name, webViewLink, size',
      });

      logger.info('Uploaded file to Drive', {
        organizationId,
        fileId: response.data.id,
        filename,
        mimeType,
        size: response.data.size,
      });

      return {
        success: true,
        result: {
          storagePath: response.data.id!,
          webViewLink: response.data.webViewLink || undefined,
        },
      };
    } catch (error: any) {
      logger.error('Failed to upload file', { organizationId, filename, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Whether a Drive file or folder is inside the assets location: on the
   * assets Shared Drive, or under the assets root folder. Read as the
   * organization's stored admin subject. A trashed item, or one the admin
   * cannot see, is `outside`. Failures are logged with fixed text and the
   * organization id only.
   */
  async assetLocationOf(
    organizationId: string,
    fileId: string,
    location: { sharedDriveId?: string | null; rootFolderId?: string | null }
  ): Promise<{ status: 'inside'; drive: drive_v3.Drive } | { status: 'outside' } | { status: 'unavailable' }> {
    if (!location.sharedDriveId && !location.rootFolderId) return { status: 'outside' };
    try {
      const drive = await this.getDriveClient(organizationId);
      if (!drive) {
        logger.error('Drive is not connected for a media file', { organizationId });
        return { status: 'unavailable' };
      }

      const metadata = await drive.files.get({
        fileId,
        supportsAllDrives: true,
        fields: 'id, driveId, parents, trashed',
      });
      const file = metadata.data;
      if (!file || file.trashed) return { status: 'outside' };

      let inside = !!location.sharedDriveId && file.driveId === location.sharedDriveId;
      if (!inside && location.rootFolderId) {
        inside = await this.isUnderFolder(drive, file.parents ?? [], location.rootFolderId);
      }
      return inside ? { status: 'inside', drive } : { status: 'outside' };
    } catch (error: any) {
      // An item the admin cannot see is the same as one outside the location.
      if (error?.code === 404) return { status: 'outside' };
      logger.error('A media file location was not read from Drive', { organizationId });
      return { status: 'unavailable' };
    }
  }

  /**
   * Download a media library file, only when it is inside the assets location
   * (assetLocationOf); a file anywhere else is answered `outside` and its
   * content is never read.
   */
  async downloadAssetFile(
    organizationId: string,
    fileId: string,
    location: { sharedDriveId?: string | null; rootFolderId?: string | null }
  ): Promise<{ status: 'ok'; data: Buffer } | { status: 'outside' } | { status: 'unavailable' }> {
    const where = await this.assetLocationOf(organizationId, fileId, location);
    if (where.status !== 'inside') return where;
    try {
      const response = await where.drive.files.get(
        { fileId, alt: 'media', supportsAllDrives: true },
        { responseType: 'arraybuffer' }
      );
      return { status: 'ok', data: Buffer.from(response.data as ArrayBuffer) };
    } catch (error: any) {
      if (error?.code === 404) return { status: 'outside' };
      logger.error('A media file was not read from Drive', { organizationId });
      return { status: 'unavailable' };
    }
  }

  /** True when one of `parents`, or a folder above them (a few levels up), is `folderId`. */
  private async isUnderFolder(drive: drive_v3.Drive, parents: string[], folderId: string): Promise<boolean> {
    const MAX_DEPTH = 8;
    let level = parents;
    for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth++) {
      if (level.includes(folderId)) return true;
      const next: string[] = [];
      for (const parent of level) {
        const res = await drive.files.get({ fileId: parent, supportsAllDrives: true, fields: 'id, parents' });
        next.push(...(res.data.parents ?? []));
      }
      level = next;
    }
    return false;
  }

  /**
   * Delete a file from Google Drive
   */
  async deleteFile(
    organizationId: string,
    fileId: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const drive = await this.getDriveClient(organizationId);
      if (!drive) {
        return { success: false, error: 'No credentials configured' };
      }

      await drive.files.delete({
        fileId,
        supportsAllDrives: true,
      });

      logger.info('Deleted file from Drive', { organizationId, fileId });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to delete file', { organizationId, fileId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Get file metadata
   */
  async getFileMetadata(
    organizationId: string,
    fileId: string
  ): Promise<{
    success: boolean;
    file?: { id: string; name: string; mimeType: string; size: number };
    error?: string;
  }> {
    try {
      const drive = await this.getDriveClient(organizationId);
      if (!drive) {
        return { success: false, error: 'No credentials configured' };
      }

      const response = await drive.files.get({
        fileId,
        supportsAllDrives: true,
        fields: 'id, name, mimeType, size',
      });

      return {
        success: true,
        file: {
          id: response.data.id!,
          name: response.data.name!,
          mimeType: response.data.mimeType!,
          size: parseInt(response.data.size || '0', 10),
        },
      };
    } catch (error: any) {
      logger.error('Failed to get file metadata', { organizationId, fileId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Update file content (replace)
   */
  async updateFileContent(
    organizationId: string,
    fileId: string,
    fileBuffer: Buffer,
    mimeType: string
  ): Promise<{ success: boolean; error?: string }> {
    try {
      const drive = await this.getDriveClient(organizationId);
      if (!drive) {
        return { success: false, error: 'No credentials configured' };
      }

      const stream = Readable.from(fileBuffer);

      await drive.files.update({
        fileId,
        media: {
          mimeType,
          body: stream,
        },
        supportsAllDrives: true,
      });

      logger.info('Updated file content in Drive', { organizationId, fileId });

      return { success: true };
    } catch (error: any) {
      logger.error('Failed to update file content', { organizationId, fileId, error: error.message });
      return { success: false, error: error.message };
    }
  }

  /**
   * Setup Helios Assets Shared Drive with default folder structure
   */
  async setupAssetsDrive(organizationId: string): Promise<{
    success: boolean;
    sharedDriveId?: string;
    folders?: Array<{ name: string; path: string; driveFolderId: string }>;
    error?: string;
  }> {
    try {
      // Create the Shared Drive
      const driveResult = await this.createSharedDrive(organizationId, 'Helios Assets');
      if (!driveResult.success || !driveResult.driveId) {
        return { success: false, error: driveResult.error || 'Failed to create Shared Drive' };
      }

      const sharedDriveId = driveResult.driveId;
      const folders: Array<{ name: string; path: string; driveFolderId: string }> = [];

      // Create default folders
      const defaultFolders = [
        { name: 'Brand', path: '/brand' },
        { name: 'Signatures', path: '/signatures' },
        { name: 'Profiles', path: '/profiles' },
        { name: 'Campaigns', path: '/campaigns' },
      ];

      for (const folder of defaultFolders) {
        const folderResult = await this.createFolder(
          organizationId,
          folder.name,
          undefined,
          sharedDriveId
        );
        if (folderResult.success && folderResult.folderId) {
          folders.push({
            name: folder.name,
            path: folder.path,
            driveFolderId: folderResult.folderId,
          });
        }
      }

      // Create subfolders under Signatures
      const signaturesFolder = folders.find((f) => f.path === '/signatures');
      if (signaturesFolder) {
        const subfolders = [
          { name: 'Banners', path: '/signatures/banners' },
          { name: 'Social Icons', path: '/signatures/social-icons' },
        ];

        for (const subfolder of subfolders) {
          const subfolderResult = await this.createFolder(
            organizationId,
            subfolder.name,
            signaturesFolder.driveFolderId
          );
          if (subfolderResult.success && subfolderResult.folderId) {
            folders.push({
              name: subfolder.name,
              path: subfolder.path,
              driveFolderId: subfolderResult.folderId,
            });
          }
        }
      }

      logger.info('Setup Helios Assets Drive complete', {
        organizationId,
        sharedDriveId,
        folderCount: folders.length,
      });

      return { success: true, sharedDriveId, folders };
    } catch (error: any) {
      logger.error('Failed to setup assets Drive', { organizationId, error: error.message });
      return { success: false, error: error.message };
    }
  }
}

// Singleton instance
export const googleDriveService = new GoogleDriveService();

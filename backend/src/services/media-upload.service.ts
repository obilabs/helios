import { s3Service } from './s3.service.js';
import { db } from '../database/connection.js';
import { logger } from '../utils/logger.js';
import { updatePerson, type PersonFields } from '../lib/person-store.js';

/**
 * Recomputes a person's profile completeness after an edit to their profile
 * (and, unless told not to, stamps when the profile last changed).
 */
export async function refreshProfileCompleteness(userId: string, touched = true): Promise<void> {
  const r = await db.query('SELECT calculate_profile_completeness($1) AS score', [userId]);
  const fields: PersonFields = { profile_completeness: r.rows[0]?.score ?? 0 };
  if (touched) fields.profile_updated_at = new Date();
  await updatePerson(userId, fields);
}

// Supported media types and their constraints
const MEDIA_CONFIG = {
  voice_intro: {
    max_duration_seconds: 60,
    max_size_bytes: 5 * 1024 * 1024, // 5MB
    allowed_mime_types: ['audio/webm', 'audio/mp3', 'audio/mpeg', 'audio/ogg', 'audio/wav'],
  },
  video_intro: {
    max_duration_seconds: 120,
    max_size_bytes: 50 * 1024 * 1024, // 50MB
    allowed_mime_types: ['video/webm', 'video/mp4', 'video/quicktime'],
  },
  name_pronunciation: {
    max_duration_seconds: 10,
    max_size_bytes: 1 * 1024 * 1024, // 1MB
    allowed_mime_types: ['audio/webm', 'audio/mp3', 'audio/mpeg', 'audio/ogg', 'audio/wav'],
  },
};

export type MediaType = keyof typeof MEDIA_CONFIG;

interface UploadMediaParams {
  userId: string;
  organizationId: string;
  mediaType: MediaType;
  buffer: Buffer;
  mimeType: string;
  fileName: string;
  durationSeconds?: number;
}

interface MediaUploadResult {
  success: boolean;
  mediaId?: string;
  presignedUrl?: string;
  error?: string;
  /** The file broke a rule the person can fix (type, size, duration); `error` names it. */
  invalid?: boolean;
}

interface MediaInfo {
  id: string;
  media_type: MediaType;
  file_name: string;
  duration_seconds: number | null;
  transcription: string | null;
  presigned_url: string;
  created_at: Date;
}

class MediaUploadService {
  /**
   * Validate media file before upload
   */
  validateMedia(
    mediaType: MediaType,
    buffer: Buffer,
    mimeType: string,
    durationSeconds?: number
  ): { valid: boolean; error?: string } {
    const config = MEDIA_CONFIG[mediaType];

    if (!config) {
      return { valid: false, error: `Invalid media type: ${mediaType}` };
    }

    // Check mime type
    if (!config.allowed_mime_types.includes(mimeType)) {
      return {
        valid: false,
        error: `Invalid file type. Allowed: ${config.allowed_mime_types.join(', ')}`,
      };
    }

    // Check file size
    if (buffer.length > config.max_size_bytes) {
      const maxMB = config.max_size_bytes / (1024 * 1024);
      return { valid: false, error: `File too large. Maximum size: ${maxMB}MB` };
    }

    // Check duration if provided
    if (durationSeconds !== undefined && durationSeconds > config.max_duration_seconds) {
      return {
        valid: false,
        error: `Duration too long. Maximum: ${config.max_duration_seconds} seconds`,
      };
    }

    return { valid: true };
  }

  /**
   * Upload media file for a user
   */
  async uploadMedia(params: UploadMediaParams): Promise<MediaUploadResult> {
    const { userId, organizationId, mediaType, buffer, mimeType, fileName, durationSeconds } =
      params;

    try {
      // Validate
      const validation = this.validateMedia(mediaType, buffer, mimeType, durationSeconds);
      if (!validation.valid) {
        return { success: false, invalid: true, error: validation.error };
      }

      // Delete existing media of this type if it exists
      await this.deleteMedia(userId, mediaType);

      // Upload to S3
      const uploadResult = await s3Service.uploadFile(
        buffer,
        {
          organizationId,
          userId,
          category: 'profile',
          originalName: fileName,
          mimeType,
          size: buffer.length,
        },
        false // Private bucket for media
      );

      if (!uploadResult.success) {
        logger.error('Failed to store media', { userId, mediaType, error: uploadResult.error });
        return { success: false, error: 'The file could not be stored.' };
      }

      // Save to database
      const result = await db.query(
        `INSERT INTO user_media (
          user_id, organization_id, media_type, storage_path, storage_bucket,
          file_name, file_size, mime_type, duration_seconds
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (user_id, media_type)
        DO UPDATE SET
          storage_path = EXCLUDED.storage_path,
          file_name = EXCLUDED.file_name,
          file_size = EXCLUDED.file_size,
          mime_type = EXCLUDED.mime_type,
          duration_seconds = EXCLUDED.duration_seconds,
          transcription = NULL,
          transcription_status = 'pending',
          updated_at = NOW()
        RETURNING id`,
        [
          userId,
          organizationId,
          mediaType,
          uploadResult.key,
          'helios-uploads',
          fileName,
          buffer.length,
          mimeType,
          durationSeconds || null,
        ]
      );

      const mediaId = result.rows[0].id;

      // Update profile completeness
      await refreshProfileCompleteness(userId);

      // Get presigned URL for immediate playback
      const presignedUrl = await s3Service.getPresignedUrl(uploadResult.key!, false, 3600);

      logger.info(`Media uploaded for user ${userId}: ${mediaType}`);

      return {
        success: true,
        mediaId,
        presignedUrl,
      };
    } catch (error: any) {
      logger.error('Failed to upload media:', error);
      return { success: false, error: 'The file could not be stored.' };
    }
  }

  /**
   * Get media info with presigned URL
   */
  async getMedia(userId: string, mediaType: MediaType): Promise<MediaInfo | null> {
    try {
      const result = await db.query(
        `SELECT id, media_type, storage_path, file_name, duration_seconds,
                transcription, created_at
         FROM user_media
         WHERE user_id = $1 AND media_type = $2`,
        [userId, mediaType]
      );

      if (result.rows.length === 0) {
        return null;
      }

      const row = result.rows[0];

      // Get presigned URL
      const presignedUrl = await s3Service.getPresignedUrl(row.storage_path, false, 3600);

      return {
        id: row.id,
        media_type: row.media_type,
        file_name: row.file_name,
        duration_seconds: row.duration_seconds,
        transcription: row.transcription,
        presigned_url: presignedUrl,
        created_at: row.created_at,
      };
    } catch (error: any) {
      logger.error('Failed to get media:', error);
      return null;
    }
  }

  /**
   * Get all media for a user
   */
  async getAllMedia(userId: string): Promise<Record<MediaType, MediaInfo | null>> {
    const result: Record<MediaType, MediaInfo | null> = {
      voice_intro: null,
      video_intro: null,
      name_pronunciation: null,
    };

    for (const mediaType of Object.keys(MEDIA_CONFIG) as MediaType[]) {
      result[mediaType] = await this.getMedia(userId, mediaType);
    }

    return result;
  }

  /**
   * Delete media
   */
  async deleteMedia(userId: string, mediaType: MediaType): Promise<boolean> {
    try {
      // Get storage path first
      const result = await db.query(
        `SELECT storage_path FROM user_media WHERE user_id = $1 AND media_type = $2`,
        [userId, mediaType]
      );

      if (result.rows.length > 0) {
        // Delete from S3
        await s3Service.deleteFile(result.rows[0].storage_path, false);

        // Delete from database
        await db.query(`DELETE FROM user_media WHERE user_id = $1 AND media_type = $2`, [
          userId,
          mediaType,
        ]);

        // Update profile completeness
        await refreshProfileCompleteness(userId);

        logger.info(`Media deleted for user ${userId}: ${mediaType}`);
      }

      return true;
    } catch (error: any) {
      logger.error('Failed to delete media:', error);
      return false;
    }
  }

  /**
   * Get media constraints for client validation
   */
  getMediaConstraints(): typeof MEDIA_CONFIG {
    return MEDIA_CONFIG;
  }
}

export const mediaUploadService = new MediaUploadService();

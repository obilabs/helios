// Media Asset Types for Google Drive Asset Proxy
// These types support the public asset proxy feature for email signatures

// ============================================================================
// Storage Types
// ============================================================================

export type StorageBackend = 'google_drive' | 'minio' | 's3';
export type AssetCategory = 'brand' | 'signature' | 'profile' | 'campaign';

// ============================================================================
// Database Entity Types
// ============================================================================

export interface MediaAsset {
  id: string;
  organization_id: string;

  // Storage
  storage_type: StorageBackend;
  storage_path: string; // Google Drive file ID or MinIO path

  // Metadata
  name: string;
  filename: string;
  mime_type: string;
  size_bytes: number | null;

  // Organization
  folder_id: string | null;
  category: AssetCategory | null;

  // Access
  access_token: string; // URL-safe token for public URL
  is_public: boolean;

  // Tracking
  access_count: number;
  last_accessed_at: Date | null;

  // Audit
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface MediaAssetFolder {
  id: string;
  organization_id: string;
  name: string;
  path: string; // e.g., '/brand', '/signatures/banners'
  parent_id: string | null;
  drive_folder_id: string | null; // Google Drive folder ID
  created_at: Date;
  updated_at: Date;
}

export interface MediaAssetSettings {
  organizationId: string;
  storageBackend: StorageBackend;
  driveSharedDriveId: string | null;
  driveRootFolderId: string | null;
  cacheTtlSeconds: number;
  maxFileSizeMb: number;
  allowedMimeTypes: string[];
  isConfigured: boolean;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================================================
// API Request/Response Types
// ============================================================================

// Upload Asset (multipart form data)
export interface UploadMediaAssetRequest {
  name: string;
  folder_id?: string;
  category?: AssetCategory;
}

// Asset with public URL
export interface MediaAssetWithUrl extends MediaAsset {
  public_url: string;
}

// List Assets Query
export interface ListMediaAssetsQuery {
  folder_id?: string;
  category?: AssetCategory;
  search?: string;
  limit?: number;
  offset?: number;
}

// List Assets Response
export interface ListMediaAssetsResponse {
  assets: MediaAssetWithUrl[];
  total: number;
  limit: number;
  offset: number;
}

// Create Folder
export interface CreateMediaAssetFolderRequest {
  name: string;
  parent_path?: string; // e.g., '/signatures'
}

// Folder Tree Node (for UI)
export interface FolderTreeNode {
  id: string;
  name: string;
  path: string;
  drive_folder_id: string | null;
  children: FolderTreeNode[];
}

// Setup Status
export interface MediaAssetSetupStatus {
  is_configured: boolean;
  storage_backend: StorageBackend;
  has_google_workspace: boolean;
  has_drive_access: boolean;
  shared_drive_name?: string;
  folder_count: number;
  asset_count: number;
}

// ============================================================================
// Service Types
// ============================================================================

// Storage Service Interface
export interface IAssetStorageService {
  uploadFile(file: Buffer, filename: string, mimeType: string, folderId?: string): Promise<StorageUploadResult>;
  getFile(storagePath: string): Promise<Buffer>;
  deleteFile(storagePath: string): Promise<void>;
  createFolder(name: string, parentFolderId?: string): Promise<string>;
  listFiles(folderId?: string): Promise<StorageFile[]>;
}

export interface StorageUploadResult {
  storagePath: string; // Drive file ID or MinIO path
  webViewLink?: string; // Optional link to view in Drive
}

export interface StorageFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  createdTime: Date;
  modifiedTime: Date;
}

// Cache Service Interface
export interface IAssetCacheService {
  get(accessToken: string): Promise<CachedAsset | null>;
  set(accessToken: string, data: Buffer, mimeType: string, ttlSeconds?: number): Promise<void>;
  invalidate(accessToken: string): Promise<void>;
  invalidateAll(organizationId: string): Promise<void>;
}

export interface CachedAsset {
  data: Buffer;
  mimeType: string;
  cachedAt: Date;
}

// ============================================================================
// Proxy Types
// ============================================================================

// Proxy Response Headers
export interface AssetProxyHeaders {
  'Content-Type': string;
  'Content-Length': string;
  'Cache-Control': string;
  'ETag'?: string;
  'Last-Modified'?: string;
  'X-Asset-Id'?: string;
}

// Proxy Error Types
export class AssetNotFoundError extends Error {
  constructor(message = 'Asset not found') {
    super(message);
    this.name = 'AssetNotFoundError';
  }
}

export class AssetAccessDeniedError extends Error {
  constructor(message = 'Access denied') {
    super(message);
    this.name = 'AssetAccessDeniedError';
  }
}

export class StorageUnavailableError extends Error {
  constructor(message = 'Storage temporarily unavailable') {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

// ============================================================================
// Event Types (for analytics)
// ============================================================================

export interface AssetAccessEvent {
  assetId: string;
  accessToken: string;
  organizationId: string;
  timestamp: Date;
  ipAddress?: string;
  userAgent?: string;
  referer?: string;
}

// ============================================================================
// Validation Constants
// ============================================================================

export const DEFAULT_CACHE_TTL_SECONDS = 3600; // 1 hour
export const DEFAULT_MAX_FILE_SIZE_MB = 10;
export const MAX_CACHEABLE_SIZE_BYTES = 5 * 1024 * 1024; // 5MB - larger files not cached

export const DEFAULT_FOLDERS = [
  { name: 'Brand', path: '/brand' },
  { name: 'Signatures', path: '/signatures' },
  { name: 'Banners', path: '/signatures/banners', parent: '/signatures' },
  { name: 'Social Icons', path: '/signatures/social-icons', parent: '/signatures' },
  { name: 'Profiles', path: '/profiles' },
  { name: 'Campaigns', path: '/campaigns' },
] as const;

/**
 * The image types the media library stores and the public asset proxy (/a)
 * serves, and how a file's type is told from its bytes.
 *
 * One list for both sides: an upload the proxy would not serve is refused at
 * upload. SVG is not on it (no Helios setting needs it, and most mail clients
 * do not show it). A file's type is always read from its first bytes, never
 * from a name, a stored column or what a client declared.
 */

/** What the media library accepts and the asset proxy serves. */
export const SERVABLE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

export type ServableImageType = (typeof SERVABLE_IMAGE_TYPES)[number];

/**
 * The file extension a stored object gets, from its sniffed type. A stored
 * name never takes its extension from the browser's file name, which may have
 * none, or spaces and other characters a storage key must not hold.
 */
export const IMAGE_EXTENSIONS: Readonly<Record<ServableImageType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const startsWith = (data: Buffer, bytes: number[], at = 0): boolean =>
  data.length >= at + bytes.length && bytes.every((b, i) => data[at + i] === b);

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

/**
 * The image type of `data` from its signature bytes, or null when it is not
 * one of SERVABLE_IMAGE_TYPES.
 */
export function sniffImageType(data: Buffer | null | undefined): ServableImageType | null {
  if (!data) return null;
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(data, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(data, ascii('GIF87a')) || startsWith(data, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(data, ascii('RIFF')) && startsWith(data, ascii('WEBP'), 8)) return 'image/webp';
  return null;
}

/** True when `type` is one the proxy serves. */
export function isServableImageType(type: string): type is ServableImageType {
  return (SERVABLE_IMAGE_TYPES as readonly string[]).includes(type);
}

/**
 * Headers on every asset proxy answer. The image is shown, never run: no
 * content sniffing, and a policy that allows nothing but the image itself.
 */
export const ASSET_RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
};

/** The storage settings fields that say where media library files go. */
export interface AssetStorageLocation {
  storageBackend?: string | null;
  isConfigured?: boolean | null;
  driveSharedDriveId?: string | null;
  driveRootFolderId?: string | null;
}

/**
 * True when media storage is set up with an assets location, so an upload
 * lands where the asset proxy will serve it: MinIO once configured (its
 * location is the organization's media prefix in the public bucket), Google
 * Drive only with an assets Shared Drive or root folder. Without it an upload
 * would produce a link that never works, so it is refused.
 */
export function assetStorageReady(settings: AssetStorageLocation | null | undefined): boolean {
  if (!settings?.isConfigured) return false;
  if (settings.storageBackend === 'minio') return true;
  if (settings.storageBackend === 'google_drive') return !!(settings.driveSharedDriveId || settings.driveRootFolderId);
  return false;
}

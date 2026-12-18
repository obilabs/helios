/**
 * The image types the media library accepts: the server takes PNG, JPEG, GIF
 * and WebP only (it reads the type from the file itself). Every upload picker
 * offers these, so a person is not offered a file the server will refuse.
 */
export const MEDIA_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The `accept` attribute for an upload picker. */
export const MEDIA_IMAGE_ACCEPT = MEDIA_IMAGE_TYPES.join(',');

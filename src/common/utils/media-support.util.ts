import { MediaType } from '../../database/schemas/video/video.schema';

/**
 * App builds that can show photo posts say so on every request:
 *
 *   X-Media-Support: image
 *
 * A build from before photo posts existed sends nothing, and only knows how to
 * play a video. Lists served to it leave photo posts out, so it never renders
 * a post it has no player for. Once every installed build sends the header
 * this gate can be deleted.
 */
export const MEDIA_SUPPORT_HEADER = 'x-media-support';

export const supportsImagePosts = (header?: string | string[]): boolean => {
  const value = Array.isArray(header) ? header.join(',') : header || '';
  return value
    .split(',')
    .some((part) => part.trim().toLowerCase() === MediaType.IMAGE);
};

/**
 * Mongo filter fragment for a list of posts. `$ne` rather than an equality on
 * 'video' because rows written before photo posts existed have no `mediaType`.
 */
export const mediaTypeFilter = (
  includeImages: boolean,
): Record<string, unknown> =>
  includeImages ? {} : { mediaType: { $ne: MediaType.IMAGE } };

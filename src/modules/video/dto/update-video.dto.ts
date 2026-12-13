import { PartialType, PickType } from '@nestjs/mapped-types';
import { CreateVideoDto } from './create-video.dto';

/**
 * What the owner may change after publishing: the copy, the cover of a video,
 * and the photo of a photo post (so a re-edited photo can replace the original).
 *
 * The media type and the video file are fixed once published.
 */
export class UpdateVideoDto extends PartialType(
  PickType(CreateVideoDto, [
    'title',
    'description',
    'caption',
    'tags',
    'thumbnailUrl',
    'thumbnailKey',
    'imageKey',
    'imageWidth',
    'imageHeight',
  ] as const),
) {}

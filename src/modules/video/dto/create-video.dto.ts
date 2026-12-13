import { Type } from 'class-transformer';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsArray,
  IsEnum,
  IsInt,
  Min,
  Max,
  MaxLength,
  ArrayMaxSize,
  ValidateIf,
} from 'class-validator';
import { MediaType } from '../../../database/schemas/video/video.schema';

// S3 object keys are capped at 1024 bytes; URLs get a little more headroom.
const MAX_KEY_LENGTH = 1024;
const MAX_URL_LENGTH = 2048;
// Generous: only stops a nonsense value from being stored.
const MAX_IMAGE_EDGE = 20000;

const isImage = (o: CreateVideoDto) => o.mediaType === MediaType.IMAGE;

export class CreateVideoDto {
  // Omitted by app builds that only know video posts.
  @IsOptional()
  @IsEnum(MediaType)
  mediaType?: MediaType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title: string;

  @IsString()
  @IsOptional()
  @MaxLength(5000)
  description?: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  caption?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(30, { each: true })
  tags?: string[];

  // Video posts: S3 key of the uploaded video.
  @ValidateIf((o: CreateVideoDto) => !isImage(o))
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_KEY_LENGTH)
  rawVideoKey?: string;

  // Photo posts: S3 key returned by POST /upload/post-image.
  @ValidateIf(isImage)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_KEY_LENGTH)
  imageKey?: string;

  // Photo posts: pixel size of the uploaded photo.
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_IMAGE_EDGE)
  imageWidth?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_IMAGE_EDGE)
  imageHeight?: number;

  @IsString()
  @IsOptional()
  @MaxLength(MAX_URL_LENGTH)
  thumbnailUrl?: string; // Absolute, public cover-image URL. Empty when none exists.

  @IsString()
  @IsOptional()
  @MaxLength(MAX_KEY_LENGTH)
  thumbnailKey?: string; // S3 key of the cover image

  // Clients send this as a string, and 0 means "unknown" rather than invalid.
  // A photo has no duration, so it may be left out.
  @ValidateIf((o: CreateVideoDto) => !isImage(o) || o.duration !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  duration?: number; // Duration in seconds
}

import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import mongoosePaginate from 'mongoose-paginate-v2';

export enum VideoProcessingStatus {
  UPLOADING = 'uploading',
  PROCESSING = 'processing',
  READY = 'ready',
  FAILED = 'failed',
}

export enum ModerationStatus {
  ACTIVE = 'active', // visible
  FLAGGED = 'flagged', // reported, under review, still visible
  REMOVED = 'removed', // hidden by admin / auto-moderation
}

// A post is either a video or a single photo. Both live in `videos` so likes,
// comments, shares, reports, boosts and the feed work on either without a
// second code path. Rows written before photo posts existed have no
// `mediaType`; every reader treats a missing value as a video.
export enum MediaType {
  VIDEO = 'video',
  IMAGE = 'image',
}

// Who may see a post. Copied from the owner's account setting when the post is
// created, and rewritten for all of their posts when they change it, so a feed
// query can filter on the post without looking up its author. A missing value
// means public: that is every row from before private accounts existed.
export enum PostAudience {
  PUBLIC = 'public',
  FOLLOWERS = 'followers',
}

// HLS chunk info
export class VideoChunk {
  
  @Prop({ required: true })
  quality: string; // '360p', '720p', '1080p'

  @Prop({ required: true })
  resolution: string; // '640x360', '1280x720', '1920x1080'

  @Prop({ required: true })
  bitrate: number;

  @Prop({ required: true })
  playlistUrl: string; // S3 URL to playlist.m3u8

  @Prop({ required: true })
  segmentPattern: string; // Pattern for segments

  @Prop({ default: 4 })
  segmentDuration: number; // Seconds per chunk

  @Prop({ required: true })
  totalSegments: number;
}

@Schema({ timestamps: true, collection: 'videos' })
export class Video extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  user: Types.ObjectId;

  @Prop({ required: true, trim: true })
  title: string;

  @Prop({ trim: true })
  description?: string;

  @Prop({ trim: true })
  caption?: string; // Short caption/overlay text for the video

  @Prop({ type: [String], default: [], index: true })
  tags: string[]; // Array of tag names

  // No cover is a legitimate state; a cover that is secretly an mp4 is not.
  @Prop({ default: '' })
  thumbnailUrl: string;

  @Prop()
  thumbnailKey?: string;

  @Prop({ type: String, enum: MediaType, default: MediaType.VIDEO })
  mediaType: MediaType;

  @Prop({ type: String, enum: PostAudience, default: PostAudience.PUBLIC })
  audience: PostAudience;

  // Photo posts only: the S3 key of the photo, and its pixel size so a client
  // can lay the post out before the image has loaded.
  @Prop()
  imageKey?: string;

  @Prop()
  imageWidth?: number;

  @Prop()
  imageHeight?: number;

  // Seconds. Always 0 for a photo.
  @Prop({ default: 0 })
  duration: number;

  // S3 Storage
  // Original upload key in S3. A photo post has none.
  @Prop({
    required: function (this: Video) {
      return this.mediaType !== MediaType.IMAGE;
    },
  })
  rawVideoKey?: string;

  @Prop()
  processedVideoKey?: string; // Processed video folder key

  // HLS Streaming
  @Prop()
  manifestUrl?: string; // Master playlist URL

  @Prop({ type: [VideoChunk], default: [] })
  chunks: VideoChunk[];

  // Processing
  @Prop({
    type: String,
    enum: VideoProcessingStatus,
    default: VideoProcessingStatus.UPLOADING,
    index: true,
  })
  processingStatus: VideoProcessingStatus;

  @Prop({ default: 0, min: 0, max: 100 })
  processingProgress: number;

  // Stats
  @Prop({ default: 0, index: true })
  viewCount: number;

  @Prop({ default: 0 })
  likeCount: number;

  @Prop({ default: 0 })
  commentCount: number;

  @Prop({ default: 0 })
  shareCount: number;

  @Prop({ default: 0 })
  watchTimeTotal: number; // Total seconds watched across all users

  // Boost
  @Prop({ default: false, index: true })
  isBoosted: boolean;

  @Prop({ default: 0, index: true })
  boostScore: number; // Calculated score for ranking

  @Prop()
  boostStartDate?: Date;

  @Prop()
  boostEndDate?: Date;

  // The live boost campaign (active or paused), if any.
  @Prop({ type: Types.ObjectId, ref: 'BoostCampaign' })
  activeCampaign?: Types.ObjectId;

  // Reward Pool (for boosted videos)
  @Prop({ default: false })
  hasRewardPool: boolean;

  @Prop({ default: 0 })
  rewardPoolAmount: number; // Total reward pool for this video

  @Prop({ default: 0 })
  rewardPoolDistributed: number; // Amount already distributed

  @Prop({ default: 0 })
  rewardEligibleViews: number; // Views that earned rewards

  // Moderation
  @Prop({
    type: String,
    enum: ModerationStatus,
    default: ModerationStatus.ACTIVE,
    index: true,
  })
  moderationStatus: ModerationStatus;

  @Prop({ default: 0 })
  reportCount: number;

  @Prop()
  removedReason?: string;

  @Prop()
  removedAt?: Date;

  @Prop({ type: Types.ObjectId, ref: 'User' })
  removedBy?: Types.ObjectId;

  createdAt: Date;
  updatedAt: Date;
}

export const VideoSchema = SchemaFactory.createForClass(Video);
VideoSchema.set('autoIndex', true);


// Add pagination plugin
VideoSchema.plugin(mongoosePaginate as any);

// Indexes for performance
VideoSchema.index({ user: 1, createdAt: -1 }); // User's videos
VideoSchema.index({ isBoosted: 1, boostScore: -1, createdAt: -1 }); // Boosted feed
VideoSchema.index({ processingStatus: 1, createdAt: -1 }); // Feed sorted by date
// tags is already indexed by @Prop({ index: true }) on the field itself.
// Additional production indexes
VideoSchema.index({ user: 1, processingStatus: 1, createdAt: -1 }); // User's videos by status
VideoSchema.index({ viewCount: -1, createdAt: -1 }); // Trending videos
VideoSchema.index({ hasRewardPool: 1, isBoosted: 1 }); // Reward-enabled videos
VideoSchema.index({ boostEndDate: 1, isBoosted: 1 }); // Expiring boosts cleanup
// Keyset pagination for the global feed: status equality, then a total order on (createdAt, _id).
VideoSchema.index(
  { processingStatus: 1, moderationStatus: 1, createdAt: -1, _id: -1 },
  { name: 'FeedGlobalKeyset' },
);
// Same, scoped to a set of followed creators.
VideoSchema.index(
  { user: 1, processingStatus: 1, moderationStatus: 1, createdAt: -1, _id: -1 },
  { name: 'FeedFollowingKeyset' },
);
// 🔍 TEXT SEARCH INDEX (FOR SEARCH SYSTEM)
VideoSchema.index(
  {
    title: 'text',
    caption: 'text',
    description: 'text',
    tags: 'text',
  },
  { name: 'VideoTextSearch' },
);


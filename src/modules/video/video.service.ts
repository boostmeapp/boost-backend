import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { VideoShare } from '../../database/schemas/video/video-share.schema';
import {
  Video,
  VideoProcessingStatus,
  ModerationStatus,
  MediaType,
} from '../../database/schemas/video/video.schema';
import { Boost, BoostStatus } from '../../database/schemas/boost/boost.schema';
import { CreateVideoDto, UpdateVideoDto } from './dto';
import { LikesService } from '../likes/likes.service';
import { FollowsService } from '../follows/follows.service';
import { scanText } from '../../common/utils/content-filter.util';
import { MediaUrlService } from '../../common/services/media-url.service';
import { UploadService, ObjectHead } from '../upload/upload.service';
import { mediaTypeFilter } from '../../common/utils/media-support.util';
import { PrivacyService } from '../../common/services/privacy.service';
import { PostAudience } from '../../database/schemas/video/video.schema';


@Injectable()
export class VideoService {
  constructor(
    @InjectModel(Video.name) private videoModel: Model<Video>,
    @InjectModel(VideoShare.name)
    private videoShareModel: Model<VideoShare>,
    @InjectModel(Boost.name) private boostModel: Model<Boost>,
    private readonly likesService: LikesService,
    private readonly followsService: FollowsService,
    private readonly mediaUrl: MediaUrlService,
    private readonly uploadService: UploadService,
    private readonly privacy: PrivacyService,
  ) { }

  /** A new post is as visible as its author's account is right now. */
  private async audienceFor(userId: string): Promise<PostAudience> {
    return (await this.privacy.isPrivateAccount(userId))
      ? PostAudience.FOLLOWERS
      : PostAudience.PUBLIC;
  }

  /**
   * A post the viewer may not see answers exactly like one that does not
   * exist, so its id cannot be used to probe a private account.
   */
  private async assertVisible(
    viewerId: string | undefined,
    post: { user: unknown; audience?: string },
  ): Promise<void> {
    if (!(await this.privacy.canViewPost(viewerId, post))) {
      throw new NotFoundException('Video not found');
    }
  }

  /** A client-supplied key is only trustworthy once proven to be the caller's and proven to exist. */
  private async assertOwnedObject(
    userId: string,
    key: string,
    prefix: string,
    maxBytes?: number,
  ): Promise<ObjectHead> {
    if (!key.startsWith(`${prefix}/${userId}/`)) {
      console.warn(`[publish] REJECTED user=${userId} does not own key=${key}`);
      throw new ForbiddenException(`Invalid ${prefix} key for this user`);
    }

    const head = await this.uploadService.headObject(key);
    if (!head) {
      console.warn(`[publish] REJECTED key=${key} has no object in S3`);
      throw new BadRequestException(`Uploaded ${prefix} object was not found`);
    }

    if (maxBytes && head.size > maxBytes) {
      console.warn(
        `[publish] REJECTED key=${key} is ${(head.size / 1024 / 1024).toFixed(2)}MB, ` +
          `over the ${maxBytes / 1024 / 1024}MB ceiling`,
      );
      throw new BadRequestException(
        `Uploaded object too large. Maximum size: ${maxBytes / 1024 / 1024}MB`,
      );
    }

    console.log(
      `[publish] verified ${prefix} key=${key} ${(head.size / 1024 / 1024).toFixed(2)}MB`,
    );
    return head;
  }

  /**
   * The photo of a photo post: the caller's own upload, within the size
   * ceiling, and actually an image. Photos share the thumbnails/ prefix (see
   * UploadService.generateS3Key).
   */
  private async assertOwnedPhoto(userId: string, key: string): Promise<void> {
    const head = await this.assertOwnedObject(
      userId,
      key,
      'thumbnails',
      this.uploadService.MAX_POST_IMAGE_UPLOAD_SIZE,
    );
    if (head.contentType && !head.contentType.startsWith('image/')) {
      console.warn(`[publish] REJECTED key=${key} is ${head.contentType}, not an image`);
      throw new BadRequestException('Uploaded object is not an image');
    }
  }

  /** Fields that make a photo the post's content and its own cover. */
  private photoFields(dto: {
    imageKey?: string;
    imageWidth?: number;
    imageHeight?: number;
  }) {
    return {
      imageKey: dto.imageKey,
      imageWidth: dto.imageWidth,
      imageHeight: dto.imageHeight,
      // Every surface that shows a cover (grids, boosts, search, admin) reads
      // these two, so a photo post needs no special case there.
      thumbnailKey: dto.imageKey,
      thumbnailUrl: this.uploadService.getPublicUrl(dto.imageKey!),
    };
  }

  private async createPhoto(userId: string, dto: CreateVideoDto): Promise<Video> {
    await this.assertOwnedPhoto(userId, dto.imageKey!);

    const saved = await new this.videoModel({
      user: new Types.ObjectId(userId),
      audience: await this.audienceFor(userId),
      mediaType: MediaType.IMAGE,
      title: dto.title,
      description: dto.description,
      caption: dto.caption,
      tags: dto.tags?.map((t) => t.trim().toLowerCase()) || [],
      ...this.photoFields(dto),
      duration: 0,
      // Nothing to transcode: a photo is ready the moment it is stored.
      processingStatus: VideoProcessingStatus.READY,
      processingProgress: 100,
      viewCount: 0,
      likeCount: 0,
      commentCount: 0,
      shareCount: 0,
    }).save();

    console.log(
      `[publish] CREATED photo=${saved._id} user=${userId} key=${dto.imageKey} ` +
        `${dto.imageWidth ?? '?'}x${dto.imageHeight ?? '?'}`,
    );
    return saved;
  }


  /**
   * Create a new post: a video, or a photo when `mediaType` is 'image'.
   */
  async create(userId: string, dto: CreateVideoDto): Promise<Video> {
    // Content filter: reject objectionable text in title/caption/description/tags
    const scan = scanText(
      dto.title,
      dto.caption,
      dto.description,
      ...(dto.tags || []),
    );
    if (!scan.clean) {
      throw new BadRequestException(
        'Your post contains language that violates our Community Guidelines and cannot be published.',
      );
    }

    if (dto.mediaType === MediaType.IMAGE) {
      return this.createPhoto(userId, dto);
    }

    await this.assertOwnedObject(
      userId,
      dto.rawVideoKey!,
      'videos',
      this.uploadService.MAX_VIDEO_UPLOAD_SIZE,
    );

    if (dto.thumbnailKey) {
      await this.assertOwnedObject(userId, dto.thumbnailKey, 'thumbnails');
    }

    const video = new this.videoModel({
      user: new Types.ObjectId(userId),
      audience: await this.audienceFor(userId),
      mediaType: MediaType.VIDEO,
      title: dto.title,
      description: dto.description,
      caption: dto.caption,
      tags: dto.tags?.map(t => t.trim().toLowerCase()) || [],
      rawVideoKey: dto.rawVideoKey,
      thumbnailUrl: dto.thumbnailUrl || '',
      thumbnailKey: dto.thumbnailKey,
      duration: dto.duration,
      processingStatus: VideoProcessingStatus.READY,
      processingProgress: 100,
      viewCount: 0,
      likeCount: 0,
      commentCount: 0,
      shareCount: 0,
    });

    const saved = await video.save();
    console.log(
      `[publish] CREATED video=${saved._id} user=${userId} key=${dto.rawVideoKey} ` +
        `cover=${dto.thumbnailKey ?? '(none)'} duration=${dto.duration}s`,
    );
    return saved;
  }



  // Removed: getFollowingFeed / getFollowingFeedCursor — superseded by FeedService, called by nothing.

  async findAll(
    page: number = 1,
    limit: number = 20,
    filters?: {
      userId?: string;
      processingStatus?: VideoProcessingStatus;
      isBoosted?: boolean;
    },
    currentUserId?: string,
    includeImages = false,
  ) {
    const query: any = {
      moderationStatus: { $ne: ModerationStatus.REMOVED },
      ...mediaTypeFilter(includeImages),
    };

    if (filters?.userId) {
      query.user = new Types.ObjectId(filters.userId);
    }

    if (filters?.processingStatus) {
      query.processingStatus = filters.processingStatus;
    }

    if (filters?.isBoosted !== undefined) {
      query.isBoosted = filters.isBoosted;
    }

    const skip = (page - 1) * limit;

    const [videos, total] = await Promise.all([
      this.videoModel
        .find(query)
        .populate('user', 'email firstName lastName')
        .sort({
          isBoosted: -1,
          boostScore: -1,
          createdAt: -1,
        })
        .skip(skip)
        .limit(limit)
        .exec(),
      this.videoModel.countDocuments(query).exec(),
    ]);

    // Add hasLiked status if user is authenticated
    let videosWithLikeStatus = videos;
    if (currentUserId) {
      const videoIds = videos.map((v) => v._id.toString());
      const likedMap = await this.likesService.hasUserLikedVideos(currentUserId, videoIds);

      videosWithLikeStatus = videos.map((video) => ({
        ...video.toObject(),
        hasLiked: likedMap.get(video._id.toString()) || false,
      })) as any;
    }

    return {
      data: videosWithLikeStatus,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * Find a video by ID (all videos are public)
   */
  async findOne(id: string, viewerId?: string): Promise<any> {

    const video = await this.videoModel
      .findById(id)
      .populate('user', 'email firstName lastName username profileImage')
      .lean();

    if (!video) {
      throw new NotFoundException('Video not found');
    }

    // Hide content removed by moderation from everyone except its owner.
    if (
      video.moderationStatus === ModerationStatus.REMOVED &&
      (!viewerId || video.user._id.toString() !== viewerId)
    ) {
      throw new NotFoundException('Video not found');
    }

    await this.assertVisible(viewerId, video);

    let hasLiked = false;
    let isFollowing = false;

    if (viewerId) {

      // Like Status
      hasLiked = await this.likesService.hasUserLikedVideo(viewerId, id);

      // Follow Status (viewer -> creator)
      isFollowing = await this.followsService.isFollowing(
        viewerId,
        video.user._id.toString(),
      );
    }

    return {
      ...video,
      user: this.mediaUrl.toPublicUser(video.user),
      // Absolute and playable, matching the feed contract.
      mediaType: video.mediaType || MediaType.VIDEO,
      videoUrl: this.mediaUrl.toUrl(video.rawVideoKey),
      // Photo posts only; null for a video.
      imageUrl: this.mediaUrl.toUrl(video.imageKey),
      thumbnailUrl: this.mediaUrl.toUrl(
        (video as any).thumbnailKey || video.thumbnailUrl,
      ),
      hasLiked,
      isFollowing,
    };
  }



  /**
   * Update a video
   */
  async update(id: string, userId: string, updateVideoDto: UpdateVideoDto): Promise<Video> {
    const video = await this.videoModel.findById(id).exec();

    if (!video) {
      throw new NotFoundException('Video not found');
    }

    if (video.user.toString() !== userId) {
      throw new ForbiddenException('You can only update your own videos');
    }

    const { imageKey, imageWidth, imageHeight, thumbnailKey, thumbnailUrl, ...copy } =
      updateVideoDto;

    // The same filter a new post goes through, so an edit cannot add what
    // publishing would have refused.
    const scan = scanText(
      copy.title,
      copy.caption,
      copy.description,
      ...(copy.tags || []),
    );
    if (!scan.clean) {
      throw new BadRequestException(
        'Your post contains language that violates our Community Guidelines and cannot be published.',
      );
    }

    Object.assign(video, copy);

    if (video.mediaType === MediaType.IMAGE) {
      // A re-edited photo replaces the original. It is also the cover, so a
      // separate thumbnail is never accepted for a photo post.
      if (imageKey && imageKey !== video.imageKey) {
        await this.assertOwnedPhoto(userId, imageKey);
        Object.assign(video, this.photoFields({ imageKey, imageWidth, imageHeight }));
        console.log(`[publish] REPLACED photo=${video._id} user=${userId} key=${imageKey}`);
      }
    } else {
      if (thumbnailKey && thumbnailKey !== video.thumbnailKey) {
        await this.assertOwnedObject(userId, thumbnailKey, 'thumbnails');
        video.thumbnailKey = thumbnailKey;
      }
      if (thumbnailUrl !== undefined) video.thumbnailUrl = thumbnailUrl;
    }

    return video.save();
  }

  /**
   * Delete a video
   */
  async remove(id: string, userId: string): Promise<{ message: string }> {
    const video = await this.videoModel.findById(id).exec();

    if (!video) {
      throw new NotFoundException('Video not found');
    }

    if (video.user.toString() !== userId) {
      throw new ForbiddenException('You can only delete your own videos');
    }

    await this.videoModel.findByIdAndDelete(id).exec();
    return { message: 'Video deleted successfully' }
  }

  /**
   * Increment view count for video & active boost
   */
  async incrementViewCount(id: string): Promise<void> {
    await Promise.all([
      this.videoModel.findByIdAndUpdate(id, {
        $inc: { viewCount: 1 },
      }).exec(),
      this.boostModel.updateMany(
        { video: new Types.ObjectId(id), status: BoostStatus.ACTIVE },
        { $inc: { currentViews: 1 } },
      ).exec(),
    ]);
  }

  /**
   * Count a share. Only signed-in users move the number, and only once per
   * video: a `video_shares` row per (video, user) is what enforces that, so a
   * repeat share — or a replayed request — cannot inflate the count.
   */
  async incrementShareCount(
    id: string,
    userId?: string,
  ): Promise<{ shareCount: number; counted: boolean }> {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Video not found');
    const videoId = new Types.ObjectId(id);

    const post = await this.videoModel
      .findById(videoId)
      .select('user audience')
      .lean();
    if (!post) throw new NotFoundException('Video not found');
    await this.assertVisible(userId, post);

    // Guests may share; the count just doesn't move.
    if (!userId) {
      const current = await this.videoModel.findById(videoId).select('shareCount').lean();
      if (!current) throw new NotFoundException('Video not found');
      return { shareCount: current.shareCount || 0, counted: false };
    }

    try {
      await this.videoShareModel.create({ video: videoId, user: new Types.ObjectId(userId) });
    } catch (err: any) {
      // Already shared by this user: report the count as it stands.
      if (err?.code === 11000) {
        const current = await this.videoModel.findById(videoId).select('shareCount').lean();
        return { shareCount: current?.shareCount || 0, counted: false };
      }
      throw err;
    }

    const video = await this.videoModel
      .findByIdAndUpdate(videoId, { $inc: { shareCount: 1 } }, { new: true })
      .select('shareCount')
      .lean();

    if (!video) throw new NotFoundException('Video not found');
    return { shareCount: video.shareCount || 0, counted: true };
  }

  /**
   * Get user's videos
   */
  async getUserVideos(
    userId: string,
    page: number = 1,
    limit: number = 20,
    currentUserId?: string,
    includeImages = false,
  ) {
    return this.findAll(page, limit, { userId }, currentUserId, includeImages);
  }

  /**
   * Update processing status
   */
  async updateProcessingStatus(
    id: string,
    status: VideoProcessingStatus,
    progress?: number,
  ): Promise<Video> {
    const update: any = { processingStatus: status };

    if (progress !== undefined) {
      update.processingProgress = progress;
    }

    const video = await this.videoModel
      .findByIdAndUpdate(id, update, { new: true })
      .exec();

    if (!video) {
      throw new NotFoundException('Video not found');
    }

    return video;
  }

  /**
   * Toggle like on a video
   */
  async toggleLike(userId: string, videoId: string) {
    const video = await this.videoModel.findById(videoId).exec();

    if (!video) {
      throw new NotFoundException('Video not found');
    }
    await this.assertVisible(userId, video);

    const result = await this.likesService.toggleLike(userId, videoId);

    // Update the video's like count
    await this.videoModel.findByIdAndUpdate(videoId, {
      likeCount: result.likeCount,
    }).exec();

    return result;
  }

  async getProfileVideos(
    userId: string,
    page = 1,
    limit = 12,
    includeImages = false,
    viewerId?: string,
  ) {
    const skip = (page - 1) * limit;

    // A private account's grid is for its approved followers; everyone else
    // gets an empty page rather than an error, so the profile still renders.
    if (!(await this.privacy.canViewContent(viewerId, userId))) {
      return {
        data: [],
        meta: { page, limit, total: 0, totalPages: 0, hasNextPage: false },
      };
    }

    const query = {
      user: new Types.ObjectId(userId),
      processingStatus: VideoProcessingStatus.READY,
      moderationStatus: { $ne: ModerationStatus.REMOVED },
      ...mediaTypeFilter(includeImages),
    };

    const [videos, total] = await Promise.all([
      this.videoModel
        .find(query)
        .select(
          'thumbnailUrl videoUrl duration viewCount views likes createdAt ' +
            'mediaType imageWidth imageHeight',
        )
        .sort({
          isBoosted: -1,
          boostScore: -1,
          createdAt: -1,
        })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.videoModel.countDocuments(query),
    ]);

    return {
      data: videos,
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
      },
    };
  }

}

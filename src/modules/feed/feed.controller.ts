import { Controller, Get, Headers, Query, UseGuards } from '@nestjs/common';
import { FeedService } from './feed.service';
import { JwtAuthGuard, OptionalJwtAuthGuard } from '../../common/guards';
import { CurrentUser } from '../../common/decorators';
import { User } from '../../database/schemas/user/user.schema';
import { FeedQueryDto } from './dto';
import {
  MEDIA_SUPPORT_HEADER,
  supportsImagePosts,
} from '../../common/utils/media-support.util';

@Controller('feed')
export class FeedController {
  constructor(private readonly feedService: FeedService) {}

  // Public, but richer for a signed-in viewer (hasLiked + block filtering).
  @UseGuards(OptionalJwtAuthGuard)
  @Get('global')
  async getGlobalFeed(
    @Query() query: FeedQueryDto,
    @CurrentUser() user?: User,
    @Headers(MEDIA_SUPPORT_HEADER) mediaSupport?: string,
  ) {
    return this.feedService.getGlobalFeed(
      query,
      user?._id?.toString(),
      supportsImagePosts(mediaSupport),
    );
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get('boosted')
  async getBoostedFeed(
    @Query() query: FeedQueryDto,
    @CurrentUser() user?: User,
    @Headers(MEDIA_SUPPORT_HEADER) mediaSupport?: string,
  ) {
    return this.feedService.getBoostedFeed(
      query,
      user?._id?.toString(),
      supportsImagePosts(mediaSupport),
    );
  }

  @UseGuards(JwtAuthGuard)
  @Get('following')
  async getFollowingFeed(
    @CurrentUser() user: User,
    @Query() query: FeedQueryDto,
    @Headers(MEDIA_SUPPORT_HEADER) mediaSupport?: string,
  ) {
    // IMPORTANT use _id not id
    return this.feedService.getFollowingFeed(
      user._id.toString(),
      query,
      supportsImagePosts(mediaSupport),
    );
  }
}

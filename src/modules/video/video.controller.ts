import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Query,
  Headers,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { VideoService } from './video.service';
import { CreateVideoDto, UpdateVideoDto } from './dto';
import { JwtAuthGuard, OptionalJwtAuthGuard } from '../../common/guards';
import { CurrentUser, Public } from '../../common/decorators';
import { User } from '../../database/schemas/user/user.schema';
import {
  MEDIA_SUPPORT_HEADER,
  supportsImagePosts,
} from '../../common/utils/media-support.util';


@Controller('videos')
export class VideoController {
  constructor(private readonly videoService: VideoService) {}

  @Post()
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  async create(@CurrentUser() user: User, @Body() createVideoDto: CreateVideoDto) {
    return this.videoService.create(user.id, createVideoDto);
  }
  // Removed: feed/following and feed/following/cursor — parallel, unused implementations of GET /feed/following.

  @Get('my-videos')
  @UseGuards(JwtAuthGuard)
  async getMyVideos(
    @CurrentUser() user: User,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('processingStatus') processingStatus?: string,
    @Headers(MEDIA_SUPPORT_HEADER) mediaSupport?: string,
  ) {
    const pageNum = page ? parseInt(page, 10) : 1;
    const limitNum = limit ? parseInt(limit, 10) : 20;

    const filters: any = {};
    if (processingStatus) filters.processingStatus = processingStatus;

    return this.videoService.findAll(
      pageNum,
      limitNum,
      { userId: user.id, ...filters },
      user.id,
      supportsImagePosts(mediaSupport),
    );
  }

  // Public, but richer for a signed-in viewer (hasLiked + isFollowing).
  @Get(':id')
  @UseGuards(OptionalJwtAuthGuard)
  async findOne(@Param('id') id: string, @CurrentUser() user?: User) {
    return this.videoService.findOne(id, user?.id);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  async update(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() updateVideoDto: UpdateVideoDto,
  ) {
    return this.videoService.update(id, user.id, updateVideoDto);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  async remove(@Param('id') id: string, @CurrentUser() user: User) {
    await this.videoService.remove(id, user.id);
  }

  /**
   * A guest may share, but only a signed-in user moves the count, and only
   * once per video.
   */
  @Post(':id/share')
  @Public()
  @UseGuards(OptionalJwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  share(@Param('id') id: string, @CurrentUser() user?: User) {
    return this.videoService.incrementShareCount(id, user?._id?.toString());
  }

  @Post(':id/like')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async toggleLike(@Param('id') id: string, @CurrentUser() user: User) {
    return this.videoService.toggleLike(user.id, id);
  }
}

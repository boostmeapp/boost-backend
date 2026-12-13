import {
  Controller,
  Post,
  Delete,
  Get,
  Param,
  Query,
  UseGuards,
} from '@nestjs/common';
import { FollowsService } from './follows.service';
import { JwtAuthGuard } from '../../common/guards';
import { CurrentUser } from '../../common/decorators';
import { User } from '../../database/schemas/user/user.schema';
import { PaginationDto } from './dto/pagination.dto';
import { PrivacyService } from '../../common/services/privacy.service';

@Controller('follows')
@UseGuards(JwtAuthGuard)
export class FollowsController {
  constructor(
    private readonly followsService: FollowsService,
    private readonly privacy: PrivacyService,
  ) {}

  /* ---------- Follow requests (private accounts) ---------- */
  // Declared before the `:userId` routes so "requests" is never read as an id.

  /** Requests waiting for me to answer. */
  @Get('requests')
  getRequests(@CurrentUser() user: User, @Query() query: PaginationDto) {
    return this.followsService.getRequests(
      user._id.toString(),
      query.page,
      query.limit,
    );
  }

  @Get('requests/count')
  async countRequests(@CurrentUser() user: User) {
    return { count: await this.followsService.countRequests(user._id.toString()) };
  }

  /** Accounts I have asked to follow and am waiting on. */
  @Get('requests/sent')
  async getSentRequests(@CurrentUser() user: User) {
    return { userIds: await this.followsService.getRequestedIds(user._id.toString()) };
  }

  @Post('requests/:userId/accept')
  acceptRequest(@CurrentUser() user: User, @Param('userId') userId: string) {
    return this.followsService.acceptRequest(user._id.toString(), userId);
  }

  @Delete('requests/:userId')
  declineRequest(@CurrentUser() user: User, @Param('userId') userId: string) {
    return this.followsService.declineRequest(user._id.toString(), userId);
  }

  /** Withdraw a request I sent. */
  @Delete(':userId/request')
  cancelRequest(@CurrentUser() user: User, @Param('userId') userId: string) {
    return this.followsService.cancelRequest(user._id.toString(), userId);
  }

  // Follow a user
 @Post(':userId')
async follow(@CurrentUser() user: User, @Param('userId') userId: string) {
  return this.followsService.follow(user._id.toString(), userId);
}

@Delete(':userId')
async unfollow(@CurrentUser() user: User, @Param('userId') userId: string) {
  await this.followsService.unfollow(user._id.toString(), userId);
  return { message: 'Successfully unfollowed user' };
}


  // Get followers of any user (including logged-in user)
  @Get(':userId/followers')
  async getFollowers(
    @CurrentUser() user: User,
    @Param('userId') userId: string,
    @Query() query: PaginationDto,
  ) {
    await this.privacy.assertCanViewContent(user._id.toString(), userId);
    return this.followsService.getFollowers(userId, query.page, query.limit);
  }

  // Get following list of any user (including logged-in user)
  @Get(':userId/following')
  async getFollowing(
    @CurrentUser() user: User,
    @Param('userId') userId: string,
    @Query() query: PaginationDto,
  ) {
    await this.privacy.assertCanViewContent(user._id.toString(), userId);
    return this.followsService.getFollowing(userId, query.page, query.limit);
  }
@Delete(':userId/remove')
removeFollower(
  @CurrentUser() user: User,
  @Param('userId') userId: string,
) {
  return this.followsService.unfollow(userId, user._id.toString());
}

  // Check if logged-in user is following another user
  @Get(':userId/is-following')
  async isFollowing(@CurrentUser() user: User, @Param('userId') userId: string) {
    const following = await this.followsService.isFollowing(user.id, userId);
    return { isFollowing: following };
  }
}

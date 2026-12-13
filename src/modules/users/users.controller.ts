import {
  Controller,
  Get,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  HttpCode,
  HttpStatus,
  Query,
  Headers,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { UpdateUserDto, ChangePasswordDto, UpdatePrivacyDto } from './dto';
import { JwtAuthGuard, OptionalJwtAuthGuard } from '../../common/guards';
import { CurrentUser, Public, Roles } from '../../common/decorators';
import { User, UserRole } from '../../database/schemas/user/user.schema';
import { RolesGuard } from '../../common/guards';
import { VideoService } from '../video/video.service';
import {
  MEDIA_SUPPORT_HEADER,
  supportsImagePosts,
} from '../../common/utils/media-support.util';

@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
export class UsersController {
  constructor(private readonly usersService: UsersService,private readonly videoService: VideoService,) {}
  @Patch('me')
async updateMe(
  @CurrentUser() user: User,
  @Body() updateUserDto: UpdateUserDto,
) {
  return this.usersService.updateProfile(user.id, updateUserDto);
}

// Private or public account. Its own endpoint rather than a field on
// PATCH /users/me, because the switch does more than store a flag: it moves
// the user's posts with it, approves waiting requests when going public, and
// is refused while a boost is running.
@Patch('me/privacy')
async updatePrivacy(
  @CurrentUser() user: User,
  @Body() dto: UpdatePrivacyDto,
) {
  return this.usersService.setPrivacy(user.id, dto.isPrivate);
}

// Public, but richer for a signed-in viewer: `isFollowing` / `isBlocked` are
// relative to them. @Public() alone skips auth entirely (no viewer, so both
// were always false); the optional guard reads the token when there is one.
@Get(':id/profile')
@Public()
@UseGuards(OptionalJwtAuthGuard)
async getProfile(
  @Param('id') userId: string,
  @CurrentUser() viewer?: User,
  @Headers(MEDIA_SUPPORT_HEADER) mediaSupport?: string,
) {
  return this.usersService.getProfile(
    viewer?.id ?? null,
    userId,
    supportsImagePosts(mediaSupport),
  );
}

  @Get('me')
  getCurrentUser(@CurrentUser() user: User) {
    return user;
  }
@Patch('me/profile-image')
@UseGuards(JwtAuthGuard)
async updateProfileImage(
  @CurrentUser() user: User,
  @Body('profileImage') profileImage: string,
) {
  return this.usersService.update(user.id, { profileImage });
}

// Set/clear the optional cover image by URL. Send an empty string to remove it.
@Patch('me/cover-image')
@UseGuards(JwtAuthGuard)
async updateCoverImage(
  @CurrentUser() user: User,
  @Body('coverImage') coverImage: string,
) {
  return this.usersService.update(user.id, { coverImage });
}


  @Get()
  @Roles(UserRole.ADMIN)
  findAll() {
    return this.usersService.findAll();
  }

  @Patch('password')
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @CurrentUser() user: User,
    @Body() changePasswordDto: ChangePasswordDto,
  ) {
    await this.usersService.changePassword(user.id, changePasswordDto);
    return { message: 'Password changed successfully' };
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.usersService.findOne(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() updateUserDto: UpdateUserDto) {
    return this.usersService.update(id, updateUserDto);
  }

  @Delete(':id')
  @Roles(UserRole.ADMIN)
  remove(@Param('id') id: string) {
    return this.usersService.remove(id);
  }
  @Get(':id/videos')
@Public()
@UseGuards(OptionalJwtAuthGuard)
async getUserProfileVideos(
  @Param('id') userId: string,
  @CurrentUser() viewer: User | undefined,
  @Query('page') page?: string,
  @Query('limit') limit?: string,
  @Headers(MEDIA_SUPPORT_HEADER) mediaSupport?: string,
) {
  return this.videoService.getProfileVideos(
    userId,
    page ? Number(page) : 1,
    limit ? Number(limit) : 12,
    supportsImagePosts(mediaSupport),
    viewer?.id,
  );
}

}

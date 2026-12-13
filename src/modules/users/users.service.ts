import {
  Injectable,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as bcrypt from 'bcrypt';
import { User, UserRole } from '../../database/schemas/user/user.schema';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { NotificationService } from '../notification/notification.service';
import { NotificationType } from '../notification/notification.constants';
import { ChangePasswordDto } from './dto/change-password.dto';
import { FollowsService } from '../follows/follows.service';
import { Video } from '../../database/schemas/video/video.schema';
import { Follow } from 'src/database/schemas/follow/follow.schema';
import { MediaUrlService } from '../../common/services/media-url.service';
import { AppleAuthService } from '../auth/apple-auth.service';
import { mediaTypeFilter } from '../../common/utils/media-support.util';
import { PrivacyService } from '../../common/services/privacy.service';
import { FollowRequest } from '../../database/schemas/follow/follow-request.schema';


@Injectable()
export class UsersService {
constructor(
  @InjectModel(User.name) private userModel: Model<User>,
  @InjectModel(Video.name) private videoModel: Model<Video>,
  @InjectModel(Follow.name) private followModel: Model<Follow>,
  private readonly mediaUrl: MediaUrlService,
  private readonly notificationService: NotificationService,
  private readonly appleAuthService: AppleAuthService,
  private readonly privacy: PrivacyService,
  @InjectModel(FollowRequest.name)
  private readonly followRequestModel: Model<FollowRequest>,
) {}

  /**
   * Make the account private or public. Returns the new setting and, when
   * going public, how many waiting follow requests were approved.
   */
  async setPrivacy(userId: string, isPrivate: boolean) {
    return this.privacy.setAccountPrivacy(userId, isPrivate);
  }

  private static readonly USERNAME_CHANGE_DAYS = 60;

async create(createUserDto: CreateUserDto): Promise<User> {
  const existingUser = await this.userModel.findOne({
    email: createUserDto.email.trim().toLowerCase(),
  });

  if (existingUser) {
    throw new ConflictException('User with this email already exists');
  }

  const user = new this.userModel({
    ...createUserDto,
    email: createUserDto.email.trim().toLowerCase(),
    // New accounts start private; the user can switch in Settings.
    isPrivate: true,
  });

  return user.save(); // 🔥 password schema khud hash karega
}

/**
 * Auto-promote a user to ADMIN if their email is listed in the
 * ADMIN_EMAILS env var (comma-separated). Persists the change and
 * returns the (possibly mutated) user so the issued JWT carries the
 * correct role.
 */
async ensureAdminRole(user: User): Promise<User> {
  if (!user?.email) return user;

  const adminEmails = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

  const isListed = adminEmails.includes(user.email.toLowerCase());

  // ADMIN_EMAILS is the source of truth: promote listed users, demote unlisted admins.
  if (isListed && user.role !== UserRole.ADMIN) {
    user.role = UserRole.ADMIN;
    await this.userModel.updateOne(
      { _id: user._id },
      { $set: { role: UserRole.ADMIN } },
    );
  } else if (!isListed && user.role === UserRole.ADMIN) {
    user.role = UserRole.USER;
    await this.userModel.updateOne(
      { _id: user._id },
      { $set: { role: UserRole.USER } },
    );
  }
  return user;
}



  async findAll(): Promise<User[]> {
    return this.userModel.find().exec();
  }
async getProfile(
  viewerId: string | null,
  profileUserId: string,
  includeImages = false,
) {

  const profileObjectId = new Types.ObjectId(profileUserId);
  const viewerObjectId = viewerId ? new Types.ObjectId(viewerId) : null;

  // 1️⃣ User Profile Info
  const user = await this.userModel.findById(profileObjectId)
    .select("firstName lastName username profileImage coverImage bio followerCount followingCount videoCount isPrivate")
    .lean();

  if (!user) throw new NotFoundException("User not found");

  // 2️⃣ Stats (Real Time Counts)
  const [followers, following, videos] = await Promise.all([
    this.followModel.countDocuments({ following: profileObjectId }),
    this.followModel.countDocuments({ follower: profileObjectId }),
    this.videoModel.countDocuments({
      user: profileObjectId,
      processingStatus: "ready",
      ...mediaTypeFilter(includeImages),
    })
  ]);

  // 3️⃣ Viewer Relationship
  let isFollowing = false;
  let isBlocked = false;
  let hasRequested = false;

  if (viewerObjectId) {
    const viewer = await this.userModel
      .findById(viewerObjectId)
      .select('blockedUsers')
      .lean();
    isBlocked = (viewer?.blockedUsers || []).some(
      (id) => id.toString() === profileUserId,
    );

    const follow = await this.followModel.findOne({
      follower: viewerObjectId,
      following: profileObjectId
    });

    isFollowing = !!follow;

    if (!isFollowing && user.isPrivate === true) {
      hasRequested = !!(await this.followRequestModel.exists({
        requester: viewerObjectId,
        target: profileObjectId,
      }));
    }
  }

  // A private account shows its header to everyone, and its posts only to
  // itself and its approved followers.
  const isPrivate = user.isPrivate === true;
  const canViewContent =
    !isPrivate || (await this.privacy.canViewContent(viewerId, profileUserId));

  // 4️⃣ First Page Grid Videos
  const gridVideos = !canViewContent ? [] : await this.videoModel.find({
    user: profileObjectId,
    processingStatus: "ready",
    ...mediaTypeFilter(includeImages),
  })
  .sort({ createdAt: -1 })
  .limit(12)
  // The profile feed renders full post cards, so it needs the copy, the
  // counts and the timestamp — not just enough for a thumbnail grid.
  .select(
    "thumbnailUrl videoUrl rawVideoKey duration viewCount views " +
    "likeCount commentCount shareCount title description caption tags isBoosted createdAt " +
    "mediaType imageKey imageWidth imageHeight",
  )
  .lean();

  return {
    user: { ...this.mediaUrl.toPublicUser(user), isPrivate },
    isPrivate,
    // False for a private account the viewer does not follow: the app shows
    // the header and a "this account is private" state instead of the grid.
    canViewContent,
    // 'following' | 'requested' | 'none', relative to the viewer.
    followStatus: isFollowing ? 'following' : hasRequested ? 'requested' : 'none',
    stats: {
      followers,
      following,
      videos
    },
    isFollowing,
    isBlocked,
    // `imageUrl` is set on photo posts only.
    gridVideos: gridVideos.map((v: any) =>
      v.imageKey ? { ...v, imageUrl: this.mediaUrl.toUrl(v.imageKey) } : v,
    ),
  };
}

  async findOne(id: string): Promise<User> {
    const user = await this.userModel.findById(id).exec();
    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    return user;
  }

async findByEmail(email: string): Promise<User | null> {
  return this.userModel
    .findOne({ email: email.trim().toLowerCase() })
    .select('+password +isActive')
    .exec();
}


  /**
   * The user editing their own profile.
   *
   * Separate from `update()` on purpose: that one is also the write path for
   * the avatar and cover endpoints, and hooking a notification there would
   * fire on every image save — twice for covers, which upload then PATCH.
   */
  async updateProfile(id: string, updateUserDto: UpdateUserDto): Promise<any> {
    const result = await this.update(id, updateUserDto);

    const changed = Object.keys(updateUserDto ?? {}).filter(
      (key) => updateUserDto[key] !== undefined,
    );

    // An empty PATCH is a no-op, not something worth telling the user about.
    if (changed.length > 0) {
      // No actor: this is a notice to yourself, and notify() drops rows where
      // the actor is the recipient.
      void this.notificationService.notify({
        users: id,
        type: NotificationType.System,
        title: 'Profile updated',
        body: 'Your profile changes have been saved.',
        metadata: { fields: changed },
      });
    }

    return result;
  }

  async update(id: string, updateUserDto: UpdateUserDto): Promise<any> {
    const user = await this.userModel
      .findByIdAndUpdate(
        id,
        updateUserDto,
        {
          new: true,
          select:
            'email firstName lastName username profileImage coverImage bio website gender dob followerCount followingCount videoCount role isPrivate',
        },
      )
      .exec();

    if (!user) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }

    return this.mediaUrl.toPublicUser(user);
  }
  async updateMe(userId: string, dto: UpdateUserDto) {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    // ❌ Email change blocked
    if ((dto as any).email) {
      throw new ForbiddenException(
        'Email cannot be changed. Contact support.',
      );
    }

    // ✅ Username change rule
    if (dto.username && dto.username !== user.username) {
      if (user.usernameUpdatedAt) {
        const daysPassed =
          (Date.now() - user.usernameUpdatedAt.getTime()) /
          (1000 * 60 * 60 * 24);

        if (daysPassed < UsersService.USERNAME_CHANGE_DAYS) {
          throw new ForbiddenException(
            `Username can be changed once every ${UsersService.USERNAME_CHANGE_DAYS} days`,
          );
        }
      }

      user.username = dto.username;
      user.usernameUpdatedAt = new Date();
    }

    Object.assign(user, dto);
    await user.save();

    return user;
  }



  async remove(id: string): Promise<void> {
    const result = await this.userModel
      .findByIdAndDelete(id)
      .select('+appleRefreshToken')
      .exec();
    if (!result) {
      throw new NotFoundException(`User with ID ${id} not found`);
    }
    // Required by App Review for Sign in with Apple accounts. Never throws.
    if (result.appleRefreshToken) {
      await this.appleAuthService.revoke(result.appleRefreshToken);
    }
  }



  async changePassword(
    userId: string,
    changePasswordDto: ChangePasswordDto,
  ): Promise<void> {
    const user = await this.userModel
      .findById(userId)
      .select('+password')
      .exec();

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    if (!user.password) {
      throw new UnauthorizedException(
        'This account has no password yet. Use Forgot password to set one.',
      );
    }

    const isPasswordValid = await bcrypt.compare(
      changePasswordDto.currentPassword,
      user.password,
    );

    if (!isPasswordValid) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const hashedPassword = await bcrypt.hash(changePasswordDto.newPassword, 10);
    user.password = hashedPassword;
    await user.save();
  }
}

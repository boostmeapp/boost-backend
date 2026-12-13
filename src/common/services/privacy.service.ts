import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User, UserRole } from '../../database/schemas/user/user.schema';
import { Follow } from '../../database/schemas/follow/follow.schema';
import { FollowRequest } from '../../database/schemas/follow/follow-request.schema';
import { Video, PostAudience } from '../../database/schemas/video/video.schema';
import {
  BoostCampaign,
  LIVE_CAMPAIGN_STATUSES,
} from '../../database/schemas/boost-campaign/boost-campaign.schema';

/** Sent with every refusal caused by a private account, so the app can tell it apart. */
export const PRIVATE_ACCOUNT_CODE = 'PRIVATE_ACCOUNT';

/**
 * The one place that decides who may see a private account's content.
 *
 * The rule: content of a private account is visible to the account itself and
 * to its approved followers — unless the owner has blocked them. A public
 * account is visible to everyone, exactly as before private accounts existed.
 *
 * Posts carry a copy of their owner's setting (`audience`), so a list of posts
 * can be filtered in the query without looking up every author.
 */
@Injectable()
export class PrivacyService {
  constructor(
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectModel(Follow.name) private readonly followModel: Model<Follow>,
    @InjectModel(FollowRequest.name)
    private readonly requestModel: Model<FollowRequest>,
    @InjectModel(Video.name) private readonly videoModel: Model<Video>,
    @InjectModel(BoostCampaign.name)
    private readonly campaignModel: Model<BoostCampaign>,
  ) {}

  async isPrivateAccount(userId: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(userId)) return false;
    const user = await this.userModel
      .findById(userId)
      .select('isPrivate')
      .lean();
    return user?.isPrivate === true;
  }

  /** Whether `viewerId` (absent for a guest) may see `ownerId`'s posts, stories and lists. */
  async canViewContent(
    viewerId: string | null | undefined,
    ownerId: string,
  ): Promise<boolean> {
    if (viewerId && viewerId === ownerId) return true;
    if (!Types.ObjectId.isValid(ownerId)) return true;

    const owner = await this.userModel
      .findById(ownerId)
      .select('isPrivate blockedUsers')
      .lean();
    if (owner?.isPrivate !== true) return true;

    if (!viewerId || !Types.ObjectId.isValid(viewerId)) return false;

    // A follower the owner has since blocked loses access with the block.
    const blocked = (owner.blockedUsers || []).some(
      (id) => String(id) === viewerId,
    );
    if (blocked) return false;

    if (await this.isFollowing(viewerId, ownerId)) return true;

    // Moderators have to be able to open what was reported to them.
    const viewer = await this.userModel
      .findById(viewerId)
      .select('role')
      .lean();
    return viewer?.role === UserRole.ADMIN;
  }

  /** `canViewContent` for a post already in hand; free for a public post. */
  async canViewPost(
    viewerId: string | null | undefined,
    post: { user: unknown; audience?: string },
  ): Promise<boolean> {
    if (post.audience !== PostAudience.FOLLOWERS) return true;
    const owner = post.user as { _id?: unknown } | null;
    return this.canViewContent(viewerId, String(owner?._id ?? post.user));
  }

  /** Throws the standard refusal when the viewer may not see this account's content. */
  async assertCanViewContent(
    viewerId: string | null | undefined,
    ownerId: string,
  ): Promise<void> {
    if (!(await this.canViewContent(viewerId, ownerId))) {
      throw new ForbiddenException({
        message: 'This account is private',
        code: PRIVATE_ACCOUNT_CODE,
      });
    }
  }

  /**
   * Mongo condition for a list of posts: public posts, plus followers-only
   * posts by the viewer or by people the viewer follows. Put it under `$and`.
   */
  async audienceFilter(viewerId?: string | null): Promise<Record<string, any>> {
    const publicOnly = { audience: { $ne: PostAudience.FOLLOWERS } };
    if (!viewerId || !Types.ObjectId.isValid(viewerId)) return publicOnly;

    const authors = await this.followingIds(viewerId);
    authors.push(new Types.ObjectId(viewerId));
    return { $or: [publicOnly, { user: { $in: authors } }] };
  }

  /** The condition for a viewer nobody is signed in as. No query needed. */
  publicAudienceFilter(): Record<string, any> {
    return { audience: { $ne: PostAudience.FOLLOWERS } };
  }

  async isFollowing(followerId: string, followingId: string): Promise<boolean> {
    const hit = await this.followModel.exists({
      follower: { $in: this.idForms(followerId) },
      following: { $in: this.idForms(followingId) },
    });
    return !!hit;
  }

  /**
   * Creates the follow and moves both counters. Returns false when the follow
   * already existed, so nothing is counted twice.
   */
  async createFollow(followerId: string, followingId: string): Promise<boolean> {
    const follower = new Types.ObjectId(followerId);
    const following = new Types.ObjectId(followingId);

    try {
      await this.followModel.create({ follower, following });
    } catch (err: any) {
      if (err?.code === 11000) return false;
      throw err;
    }

    await this.userModel.bulkWrite([
      {
        updateOne: {
          filter: { _id: follower },
          update: { $inc: { followingCount: 1 } },
        },
      },
      {
        updateOne: {
          filter: { _id: following },
          update: { $inc: { followerCount: 1 } },
        },
      },
    ]);
    return true;
  }

  /**
   * Switch an account between private and public.
   *
   * Going private is refused while a boost is running: a boost is shown to
   * people who do not follow the account, which a private account forbids.
   * Going public approves every request that was waiting.
   */
  async setAccountPrivacy(
    userId: string,
    isPrivate: boolean,
  ): Promise<{ isPrivate: boolean; approvedRequests: number }> {
    const owner = new Types.ObjectId(userId);
    const user = await this.userModel.findById(owner).select('isPrivate').lean();
    if (!user) throw new NotFoundException('User not found');

    if (isPrivate && (await this.hasLiveBoost(userId))) {
      throw new BadRequestException({
        message:
          'You have a boost running. End it before making your account private.',
        code: 'ACTIVE_CAMPAIGN_EXISTS',
      });
    }

    await this.userModel.updateOne({ _id: owner }, { $set: { isPrivate } });
    await this.videoModel.updateMany(
      { user: owner },
      {
        $set: {
          audience: isPrivate ? PostAudience.FOLLOWERS : PostAudience.PUBLIC,
        },
      },
    );

    const approvedRequests = isPrivate ? 0 : await this.approveAllRequests(userId);
    return { isPrivate, approvedRequests };
  }

  /** A boost that is running or paused, in either boost system. */
  async hasLiveBoost(userId: string): Promise<boolean> {
    const owner = new Types.ObjectId(userId);
    const [campaign, boosted] = await Promise.all([
      this.campaignModel.exists({
        user: owner,
        status: { $in: LIVE_CAMPAIGN_STATUSES },
      }),
      this.videoModel.exists({ user: owner, isBoosted: true }),
    ]);
    return !!campaign || !!boosted;
  }

  private async approveAllRequests(userId: string): Promise<number> {
    const target = new Types.ObjectId(userId);
    const requests = await this.requestModel
      .find({ target })
      .select('requester')
      .lean();

    let approved = 0;
    for (const request of requests) {
      if (await this.createFollow(String(request.requester), userId)) {
        approved += 1;
      }
    }
    await this.requestModel.deleteMany({ target });
    return approved;
  }

  private async followingIds(viewerId: string): Promise<Types.ObjectId[]> {
    const rows = await this.followModel
      .find({ follower: { $in: this.idForms(viewerId) } })
      .select('following')
      .lean();
    return rows.map((r) => new Types.ObjectId(String(r.following)));
  }

  // `follower` / `following` resolve to a Mixed path in this setup, so Mongoose
  // does not cast a string id (see FollowsService.getFollowingIds). Match both.
  private idForms(id: string): any[] {
    return Types.ObjectId.isValid(id) ? [id, new Types.ObjectId(id)] : [id];
  }
}

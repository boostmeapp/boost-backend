import { BoostEngagementService } from '../boost-campaigns/boost-engagement.service';
import { displayName } from '../../common/utils/display-name.util';
import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { PaginateModel } from 'mongoose';
import { Model, Types } from 'mongoose';
import { Follow } from '../../database/schemas/follow/follow.schema';
import { User } from '../../database/schemas/user/user.schema';
import { NotificationService } from '../notification/notification.service';
import { NotificationType } from '../notification/notification.constants';
import { FollowRequest } from '../../database/schemas/follow/follow-request.schema';
import { PrivacyService } from '../../common/services/privacy.service';

/** What a follow attempt ended as. A private account answers 'requested'. */
export type FollowStatus = 'following' | 'requested';

@Injectable()
export class FollowsService {
  constructor(
    @InjectModel(Follow.name) private followModel: PaginateModel<Follow>,
    @InjectModel(User.name) private userModel: Model<User>,
    private readonly notificationService: NotificationService,
    private readonly boostEngagement: BoostEngagementService,
    @InjectModel(FollowRequest.name)
    private requestModel: PaginateModel<FollowRequest>,
    private readonly privacy: PrivacyService,
  ) { }

  /**
   * Follow a user. A public account is followed straight away; a private one
   * gets a request that its owner has to approve.
   */
  async follow(
    followerId: string,
    followingId: string,
  ): Promise<{ message: string; status: FollowStatus }> {
    if (followerId === followingId) {
      throw new BadRequestException('You cannot follow yourself');
    }

    const followerObj = new Types.ObjectId(followerId);
    const followingObj = new Types.ObjectId(followingId);

    const target = await this.userModel
      .findById(followingObj)
      .select('isPrivate blockedUsers')
      .lean();
    if (!target) {
      throw new NotFoundException('User not found');
    }

    const alreadyFollowing = await this.followModel.exists({
      follower: followerObj,
      following: followingObj,
    });

    if (alreadyFollowing) {
      throw new ConflictException('Already following');
    }

    if (target.isPrivate === true) {
      return this.requestToFollow(followerId, followingId, target);
    }

    await this.privacy.createFollow(followerId, followingId);
    // A request left over from when the account was private is now moot.
    await this.requestModel.deleteOne({
      requester: followerObj,
      target: followingObj,
    });

    // Best-effort: notify() swallows its own errors, so a push problem can never
    // undo a follow that already committed.
    const actorName = await this.nameOf(followerId);

    void this.notificationService.notify({
      users: followingId,
      actor: followerId,
      type: NotificationType.Follow,
      title: actorName,
      body: `${actorName} started following you`,
      metadata: { userId: followerId },
    });

    void this.boostEngagement.onFollow(followerId, followingId);

    return { message: 'Followed successfully', status: 'following' };
  }

  private async requestToFollow(
    requesterId: string,
    targetId: string,
    target: { blockedUsers?: Types.ObjectId[] },
  ): Promise<{ message: string; status: FollowStatus }> {
    // Someone the owner blocked cannot queue a request for them to see.
    if ((target.blockedUsers || []).some((id) => String(id) === requesterId)) {
      throw new ForbiddenException('You cannot follow this user');
    }

    const result = await this.requestModel.updateOne(
      {
        requester: new Types.ObjectId(requesterId),
        target: new Types.ObjectId(targetId),
      },
      {
        $setOnInsert: {
          requester: new Types.ObjectId(requesterId),
          target: new Types.ObjectId(targetId),
        },
      },
      { upsert: true },
    );

    // Asking twice is not an error, and does not notify twice.
    if (result.upsertedCount) {
      const actorName = await this.nameOf(requesterId);
      void this.notificationService.notify({
        users: targetId,
        actor: requesterId,
        type: NotificationType.FollowRequest,
        title: actorName,
        body: `${actorName} requested to follow you`,
        metadata: { userId: requesterId },
      });
    }

    return { message: 'Follow request sent', status: 'requested' };
  }

  /** Requests waiting for `userId` to answer, newest first. */
  async getRequests(userId: string, page = 1, limit = 20) {
    return this.requestModel.paginate(
      { target: new Types.ObjectId(userId) },
      {
        page,
        limit,
        sort: { createdAt: -1 },
        populate: {
          path: 'requester',
          select: '_id username firstName lastName profileImage',
        },
        lean: true,
      },
    );
  }

  async countRequests(userId: string): Promise<number> {
    return this.requestModel.countDocuments({
      target: new Types.ObjectId(userId),
    });
  }

  /** The owner approves a request: it becomes a follow. */
  async acceptRequest(ownerId: string, requesterId: string) {
    const removed = await this.requestModel.findOneAndDelete({
      requester: new Types.ObjectId(requesterId),
      target: new Types.ObjectId(ownerId),
    });
    if (!removed) throw new NotFoundException('Follow request not found');

    const created = await this.privacy.createFollow(requesterId, ownerId);
    if (created) {
      const ownerName = await this.nameOf(ownerId);
      void this.notificationService.notify({
        users: requesterId,
        actor: ownerId,
        type: NotificationType.FollowAccepted,
        title: ownerName,
        body: `${ownerName} accepted your follow request`,
        metadata: { userId: ownerId },
      });
      void this.boostEngagement.onFollow(requesterId, ownerId);
    }

    return { message: 'Follow request accepted', status: 'following' as const };
  }

  /** The owner declines a request. The requester is not told. */
  async declineRequest(ownerId: string, requesterId: string) {
    const removed = await this.requestModel.findOneAndDelete({
      requester: new Types.ObjectId(requesterId),
      target: new Types.ObjectId(ownerId),
    });
    if (!removed) throw new NotFoundException('Follow request not found');
    return { message: 'Follow request declined' };
  }

  /** The requester withdraws a request they sent. Safe to call twice. */
  async cancelRequest(requesterId: string, targetId: string) {
    await this.requestModel.deleteOne({
      requester: new Types.ObjectId(requesterId),
      target: new Types.ObjectId(targetId),
    });
    return { message: 'Follow request cancelled' };
  }

  /** Whether `requesterId` has a request waiting on `targetId`. */
  async hasRequested(requesterId: string, targetId: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(requesterId) || !Types.ObjectId.isValid(targetId)) {
      return false;
    }
    const hit = await this.requestModel.exists({
      requester: new Types.ObjectId(requesterId),
      target: new Types.ObjectId(targetId),
    });
    return !!hit;
  }

  /** Ids of the accounts `userId` has asked to follow and is waiting on. */
  async getRequestedIds(userId: string): Promise<string[]> {
    const rows = await this.requestModel
      .find({ requester: new Types.ObjectId(userId) })
      .select('target')
      .lean();
    return rows.map((r) => String(r.target));
  }

  private async nameOf(userId: string): Promise<string> {
    const user = await this.userModel
      .findById(userId)
      .select('firstName lastName username')
      .lean();
    return displayName(user);
  }


  // Unfollow a user
  async unfollow(followerId: string, followingId: string) {
  const followerObj = new Types.ObjectId(followerId);
  const followingObj = new Types.ObjectId(followingId);

  const deleted = await this.followModel.findOneAndDelete({
    follower: followerObj,
    following: followingObj,
  });

  if (!deleted) {
    throw new NotFoundException('You are not following this user');
  }

  await this.userModel.bulkWrite([
    {
      updateOne: {
        filter: { _id: followerObj, followingCount: { $gt: 0 } },
        update: { $inc: { followingCount: -1 } },
      },
    },
    {
      updateOne: {
        filter: { _id: followingObj, followerCount: { $gt: 0 } },
        update: { $inc: { followerCount: -1 } },
      },
    },
  ]);

  return { message: 'Unfollowed successfully' };
}



  // Get list of followers with pagination
 async getFollowers(userId: string, page = 1, limit = 20) {
  return this.followModel.paginate(
    { following: new Types.ObjectId(userId) },
    {
      page,
      limit,
      sort: { createdAt: -1 },
      populate: {
        path: 'follower',
        select: '_id username firstName lastName profileImage followerCount followingCount',
      },
      lean: true,
    },
  );
}


  // Get list of users being followed with pagination
async getFollowing(userId: string, page = 1, limit = 20) {
  return this.followModel.paginate(
    { follower: new Types.ObjectId(userId) },
    {
      page,
      limit,
      sort: { createdAt: -1 },
      populate: {
        path: 'following',
        select: '_id username firstName lastName profileImage followerCount followingCount',
      },
      lean: true,
    },
  );
}


  // Check if user A is following user B
  async isFollowing(follower: string, following: string): Promise<boolean> {
    const follow = await this.followModel
      .exists({
        follower: new Types.ObjectId(follower),
        following: new Types.ObjectId(following),
      })
      .exec();
    return !!follow;
  }

  // Get list of user IDs that a user is following (for feed)
  async getFollowingIds(userId: string): Promise<string[]> {
    // `follower` resolves to a Mixed path in this setup, so Mongoose does not
    // cast a string id — querying with one silently matches nothing. Match
    // both forms, which also covers any legacy row that stored a string.
    const forms: any[] = [userId];
    if (Types.ObjectId.isValid(userId)) forms.push(new Types.ObjectId(userId));

    const follows = await this.followModel
      .find({ follower: { $in: forms } })
      .select('following')
      .lean()
      .exec();

    return follows.map((f) => f.following.toString());
  }
}

import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { User } from '../../database/schemas/user/user.schema';
import {
  Video,
  ModerationStatus,
} from '../../database/schemas/video/video.schema';
import {
  Report,
  ReportContentType,
  ReportStatus,
  ReportResolution,
} from '../../database/schemas/report/report.schema';
import { Comment } from '../comments/comment.schema';
import { WalletService } from '../wallet/wallet.service';
import { TransactionService } from '../transaction/transaction.service';
import { RewardService } from '../reward/reward.service';
import {
  BoostCampaign,
  CampaignStatus,
} from '../../database/schemas/boost-campaign/boost-campaign.schema';
import { TransactionStatus } from '../../database/schemas/transaction/transaction.schema';
import { ResolveReportDto, ResolveAction } from './dto/resolve-report.dto';
import { CallAccountCleanupService } from '../call/call-account-cleanup.service';
import { AppleAuthService } from '../auth/apple-auth.service';
import { MediaUrlService } from '../../common/services/media-url.service';
import { ActivitySnapshot } from '../../database/schemas/activity/activity-snapshot.schema';

// 24h review SLA per App Store Guideline 1.2
const SLA_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
// The most history GET /admin/activity returns in one call.
const MAX_ACTIVITY_DAYS = 365;

@Injectable()
export class AdminService {
  constructor(
    @InjectModel(User.name) private userModel: Model<User>,
    @InjectModel(Video.name) private videoModel: Model<Video>,
    @InjectModel(Report.name) private reportModel: Model<Report>,
    @InjectModel(Comment.name) private commentModel: Model<Comment>,
    @InjectModel(BoostCampaign.name)
    private campaignModel: Model<BoostCampaign>,
    @InjectModel(ActivitySnapshot.name)
    private activitySnapshotModel: Model<ActivitySnapshot>,
    private walletService: WalletService,
    private transactionService: TransactionService,
    private rewardService: RewardService,
    private callAccountCleanup: CallAccountCleanupService,
    private appleAuthService: AppleAuthService,
    private mediaUrl: MediaUrlService,
  ) {}

  async getAllUsers(): Promise<User[]> {
    return this.userModel.find().exec();
  }

  /**
   * Find users by username, name or email. Returns only what a picker needs;
   * getAllUsers stays as it is for the existing Users screen.
   *
   * An empty query lists the newest accounts, so the picker is not blank
   * before anything is typed.
   */
  async searchUsers(q?: string, limit = 20) {
    const take = Math.min(Math.max(Math.floor(limit) || 20, 1), 50);
    const term = (q || '').trim().slice(0, 100);

    const filter: Record<string, unknown> = {};
    if (term) {
      // Escaped: the term is user input and must match literally.
      const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [
        { username: rx },
        { firstName: rx },
        { lastName: rx },
        { email: rx },
      ];
    }

    const users = await this.userModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(take)
      .select('username firstName lastName email profileImage role isBanned')
      .lean();

    return {
      data: users.map((u) => ({
        ...u,
        profileImage: this.mediaUrl.toUrl(u.profileImage),
      })),
    };
  }

  async deleteUser(userId: string): Promise<{ message: string }> {
    const user = await this.userModel
      .findById(userId)
      .select('+appleRefreshToken')
      .exec();

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    await this.userModel.findByIdAndDelete(userId).exec();
    // Ends live calls, removes them from Stream, strips per-user call data. Never throws.
    await this.callAccountCleanup.onUserDeleted(userId);
    // Required by App Review for Sign in with Apple accounts. Never throws.
    if (user.appleRefreshToken) {
      await this.appleAuthService.revoke(user.appleRefreshToken);
    }

    return {
      message: `User ${user.email} has been permanently deleted`,
    };
  }

  async toggleBanUser(userId: string): Promise<User> {
    const user = await this.userModel.findById(userId).exec();

    if (!user) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const newBanStatus = !user.isBanned;

    const updatedUser = await this.userModel
      .findByIdAndUpdate(
        userId,
        {
          isBanned: newBanStatus,
          bannedAt: newBanStatus ? new Date() : null,
          isActive: !newBanStatus,
        },
        { new: true },
      )
      .exec();

    if (!updatedUser) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    return updatedUser;
  }

  // Transaction management
  async getAllTransactions(limit: number) {
    return this.transactionService.getAllTransactions(limit);
  }

  async getTransactionsByStatus(status: TransactionStatus, limit: number) {
    return this.transactionService.getTransactionsByStatus(status, limit);
  }

  // Wallet management
  async getAllWallets() {
    return this.walletService.getAllWallets();
  }

  async lockWallet(userId: string, reason: string) {
    return this.walletService.lockWallet(userId, reason);
  }

  async unlockWallet(userId: string) {
    return this.walletService.unlockWallet(userId);
  }

  // ── Boost management ──────────────────────────────────────────────
  //
  // Reads boost_campaigns, not the legacy boosts collection. Nothing has ever
  // been written to the latter, so the panel used to report 0 running boosts
  // however many campaigns were live.

  async getAllBoosts(limit: number) {
    return this.findCampaigns({}, limit);
  }

  async getBoostsByStatus(status: string, limit: number) {
    const known = Object.values(CampaignStatus) as string[];

    // An unknown status would otherwise match nothing and read as "no boosts"
    // rather than "that is not a status".
    if (!known.includes(status)) {
      throw new BadRequestException(
        `Unknown boost status "${status}". Expected one of: ${known.join(', ')}.`,
      );
    }

    return this.findCampaigns({ status }, limit);
  }

  /**
   * Campaigns in the shape the admin app renders.
   *
   * The screen was written against the older Boost document, so the fields it
   * reads — `coins`, `currentViews` — are mapped here rather than changed in
   * the app, which keeps an older build working against this API.
   */
  private async findCampaigns(filter: Record<string, unknown>, limit: number) {
    const campaigns = await this.campaignModel
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('user', 'email firstName lastName username profileImage')
      .populate('video', 'title description thumbnailUrl viewCount')
      .lean();

    return campaigns.map((c) => ({
      ...c,

      // What the advertiser actually paid, net of any refund for undelivered
      // views — the figure the panel labels "Boost Budget".
      coins: Math.max(0, (c.coinsCharged || 0) - (c.coinsRefunded || 0)),

      // Views this campaign delivered, not the video's lifetime count.
      currentViews: c.deliveredViews || 0,
    }));
  }

  // Reward management
  async getAllUserBalances(limit: number) {
    return this.rewardService.getAllUserBalances(limit);
  }

  async getTopEarners(limit: number) {
    return this.rewardService.getTopEarners(limit);
  }

  async getGlobalRewardStats() {
    return this.rewardService.getGlobalRewardStats();
  }

  // ─────────────────────────────────────────────────────────────
  // CONTENT MODERATION
  // ─────────────────────────────────────────────────────────────

  /**
   * Report queue. Oldest pending first so the 24h SLA is honoured.
   */
  async getReports(status?: string, page = 1, limit = 50) {
    const query: any = {};
    if (status) query.status = status;

    const skip = (page - 1) * limit;
    const [reports, total] = await Promise.all([
      this.reportModel
        .find(query)
        .populate('reporter', 'firstName lastName username email')
        .populate('targetUser', 'firstName lastName username email isBanned')
        .sort({ createdAt: 1 }) // oldest first
        .skip(skip)
        .limit(limit)
        .lean(),
      this.reportModel.countDocuments(query),
    ]);

    const now = Date.now();
    const withMeta = reports.map((r: any) => ({
      ...r,
      isOverdue:
        r.status === ReportStatus.PENDING &&
        now - new Date(r.createdAt).getTime() > SLA_MS,
    }));

    return {
      data: withMeta,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
      },
    };
  }

  async getReportStats() {
    const slaCutoff = new Date(Date.now() - SLA_MS);
    const [pending, reviewing, resolved, dismissed, overdue] =
      await Promise.all([
        this.reportModel.countDocuments({ status: ReportStatus.PENDING }),
        this.reportModel.countDocuments({ status: ReportStatus.REVIEWING }),
        this.reportModel.countDocuments({ status: ReportStatus.RESOLVED }),
        this.reportModel.countDocuments({ status: ReportStatus.DISMISSED }),
        this.reportModel.countDocuments({
          status: ReportStatus.PENDING,
          createdAt: { $lt: slaCutoff },
        }),
      ]);
    return { pending, reviewing, resolved, dismissed, overdue };
  }

  /**
   * Resolve a report: remove the content, ban the owner, or dismiss.
   */
  async resolveReport(
    reportId: string,
    adminId: string,
    dto: ResolveReportDto,
  ) {
    const report = await this.reportModel.findById(reportId);
    if (!report) throw new NotFoundException('Report not found');

    const adminObjectId = new Types.ObjectId(adminId);
    let resolution: ReportResolution = ReportResolution.NO_ACTION;

    if (dto.action === ResolveAction.REMOVE_CONTENT) {
      await this.removeReportedContent(report);
      resolution = ReportResolution.CONTENT_REMOVED;
    } else if (dto.action === ResolveAction.BAN_USER) {
      if (!report.targetUser) {
        throw new BadRequestException('Report has no target user to ban');
      }
      await this.banUser(report.targetUser.toString());
      // Also remove the offending content
      await this.removeReportedContent(report);
      resolution = ReportResolution.USER_BANNED;
    } else {
      resolution = ReportResolution.NO_ACTION;
    }

    report.status =
      dto.action === ResolveAction.DISMISS
        ? ReportStatus.DISMISSED
        : ReportStatus.RESOLVED;
    report.resolution = resolution;
    report.reviewedBy = adminObjectId;
    report.reviewedAt = new Date();
    report.adminNote = dto.note;
    await report.save();

    return { success: true, report };
  }

  private async removeReportedContent(report: Report) {
    if (report.contentType === ReportContentType.VIDEO) {
      await this.videoModel.findByIdAndUpdate(report.contentId, {
        moderationStatus: ModerationStatus.REMOVED,
        removedReason: `Removed via report (${report.reason})`,
        removedAt: new Date(),
        removedBy: report.reviewedBy,
      });
    } else if (report.contentType === ReportContentType.COMMENT) {
      await this.commentModel.findByIdAndUpdate(report.contentId, {
        isRemoved: true,
        removedAt: new Date(),
      });
    }
  }

  private async banUser(userId: string) {
    await this.userModel.findByIdAndUpdate(userId, {
      isBanned: true,
      bannedAt: new Date(),
      isActive: false,
    });
  }

  // ── Post (video) management ──────────────────────────────────

  async getAllVideosAdmin(status?: string, page = 1, limit = 50) {
    const query: any = {};
    if (status) query.moderationStatus = status;

    const skip = (page - 1) * limit;
    const [videos, total] = await Promise.all([
      this.videoModel
        .find(query)
        .populate('user', 'firstName lastName username email')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      this.videoModel.countDocuments(query),
    ]);

    return {
      data: videos,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasNextPage: page * limit < total,
      },
    };
  }

  async removeVideo(videoId: string, adminId: string, reason?: string) {
    const video = await this.videoModel.findByIdAndUpdate(
      videoId,
      {
        moderationStatus: ModerationStatus.REMOVED,
        removedReason: reason || 'Removed by admin',
        removedAt: new Date(),
        removedBy: new Types.ObjectId(adminId),
      },
      { new: true },
    );
    if (!video) throw new NotFoundException('Video not found');
    return { success: true, video };
  }

  async restoreVideo(videoId: string) {
    const video = await this.videoModel.findByIdAndUpdate(
      videoId,
      {
        moderationStatus: ModerationStatus.ACTIVE,
        removedReason: null,
        removedAt: null,
        removedBy: null,
      },
      { new: true },
    );
    if (!video) throw new NotFoundException('Video not found');
    return { success: true, video };
  }

  async removeComment(commentId: string) {
    const comment = await this.commentModel.findByIdAndUpdate(
      commentId,
      { isRemoved: true, removedAt: new Date() },
      { new: true },
    );
    if (!comment) throw new NotFoundException('Comment not found');
    return { success: true, comment };
  }

  // ── Active users ─────────────────────────────────────────────

  /**
   * Users seen in the last 24 hours, 7 days and 30 days, measured back from
   * `now`. Rolling windows, so there is no timezone to argue about.
   *
   * "Seen" is `lastActiveAt`, which the JWT strategy stamps on an
   * authenticated request at most once an hour, so a count can trail reality
   * by up to an hour. Banned users are left out.
   */
  private async countActiveUsers(now: Date) {
    const active = (days: number) =>
      this.userModel.countDocuments({
        lastActiveAt: { $gte: new Date(now.getTime() - days * DAY_MS) },
        isBanned: { $ne: true },
      });

    const [daily, weekly, monthly] = await Promise.all([
      active(1),
      active(7),
      active(30),
    ]);

    return { daily, weekly, monthly };
  }

  /**
   * Stores the counts for the UTC day that has just ended. Meant to run
   * shortly after midnight UTC; upserts by day, so running it twice updates
   * the row instead of adding one.
   */
  async recordActivitySnapshot(now = new Date()) {
    const day = new Date(now.getTime() - DAY_MS).toISOString().slice(0, 10);

    const [{ daily, weekly, monthly }, totalUsers] = await Promise.all([
      this.countActiveUsers(now),
      this.userModel.countDocuments({}),
    ]);

    await this.activitySnapshotModel.updateOne(
      { day },
      { $set: { dau: daily, wau: weekly, mau: monthly, totalUsers } },
      { upsert: true },
    );

    return { day, dau: daily, wau: weekly, mau: monthly, totalUsers };
  }

  /** Daily snapshots, newest first. */
  async getActivityHistory(days = 30) {
    const limit = Math.min(
      Math.max(Math.floor(days) || 30, 1),
      MAX_ACTIVITY_DAYS,
    );

    const snapshots = await this.activitySnapshotModel
      .find({})
      .sort({ day: -1 })
      .limit(limit)
      .select('-_id day dau wau mau totalUsers')
      .lean();

    return { data: snapshots };
  }

  // ── Dashboard ────────────────────────────────────────────────

  async getDashboardStats() {
    const slaCutoff = new Date(Date.now() - SLA_MS);
    const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
    const now = new Date();

    const [
      totalUsers,
      bannedUsers,
      recentUsersCount,
      runningBoosts,
      runningBoostersList,
      totalVideos,
      removedVideos,
      totalComments,
      pendingReports,
      overdueReports,
      activeUsers,
    ] = await Promise.all([
      this.userModel.countDocuments({}),
      this.userModel.countDocuments({ isBanned: true }),
      this.userModel.countDocuments({
        updatedAt: { $gte: fifteenMinsAgo },
        isBanned: false,
      }),
      this.campaignModel.countDocuments({ status: CampaignStatus.ACTIVE }),
      this.campaignModel.distinct('user', { status: CampaignStatus.ACTIVE }),
      this.videoModel.countDocuments({}),
      this.videoModel.countDocuments({
        moderationStatus: ModerationStatus.REMOVED,
      }),
      this.commentModel.countDocuments({ isDeleted: false, isRemoved: false }),
      this.reportModel.countDocuments({ status: ReportStatus.PENDING }),
      this.reportModel.countDocuments({
        status: ReportStatus.PENDING,
        createdAt: { $lt: slaCutoff },
      }),
      this.countActiveUsers(now),
    ]);

    // Active online users (recent active or fallback to active non-banned)
    const onlineUsers =
      recentUsersCount > 0
        ? recentUsersCount
        : Math.max(0, totalUsers - bannedUsers);
    const runningBoostersCount = Array.isArray(runningBoostersList)
      ? runningBoostersList.length
      : 0;

    return {
      totalUsers,
      bannedUsers,
      onlineUsers,
      runningBoosts,
      runningBoostersCount,
      totalVideos,
      removedVideos,
      totalComments,
      pendingReports,
      overdueReports,
      // New fields: older app builds do not read them.
      dailyActiveUsers: activeUsers.daily,
      weeklyActiveUsers: activeUsers.weekly,
      monthlyActiveUsers: activeUsers.monthly,
      activeUsersAsOf: now.toISOString(),
    };
  }
}

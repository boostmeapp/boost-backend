import { InjectQueue } from '@nestjs/bull';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import type { Queue } from 'bull';
import { Model, Types } from 'mongoose';

import {
  ACTIVE_BROADCAST_STATUSES,
  AdminBroadcast,
  BroadcastAudience,
  BroadcastStatus,
} from '../../database/schemas/admin/admin-broadcast.schema';
import { User, UserRole } from '../../database/schemas/user/user.schema';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatService } from '../chat/chat.service';
import { RedisService } from '../redis/redis.service';
import {
  ADMIN_BROADCAST_QUEUE,
  AdminBroadcastJobs,
  BROADCAST_PAGE_PAUSE_MS,
  BROADCAST_PAGE_SIZE,
  DeliverBroadcastJob,
} from './admin-broadcast.constants';

// Held while a broadcast is being created, so two requests arriving together
// (a double tap) cannot both pass the "is one already running?" check.
const CREATE_LOCK_KEY = 'admin-broadcast:create';
const CREATE_LOCK_TTL_SECONDS = 15;

const MONGO_DUPLICATE_KEY = 11000;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A message from an admin to many users at once.
 *
 * The request only records the broadcast and queues a job; a worker then
 * walks the audience page by page and writes one ordinary chat message per
 * user. Progress is saved after every page, so a restart resumes rather than
 * starts over, and a unique index on (adminBroadcastId, recipient) makes a
 * second copy to the same user impossible.
 */
@Injectable()
export class AdminBroadcastService {
  private readonly logger = new Logger(AdminBroadcastService.name);

  /** Overridable so tests do not wait between pages. */
  pagePauseMs = BROADCAST_PAGE_PAUSE_MS;

  constructor(
    @InjectModel(AdminBroadcast.name)
    private readonly broadcastModel: Model<AdminBroadcast>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    @InjectQueue(ADMIN_BROADCAST_QUEUE)
    private readonly queue: Queue<DeliverBroadcastJob>,
    private readonly chatService: ChatService,
    private readonly chatGateway: ChatGateway,
    private readonly redis: RedisService,
  ) {}

  /* ------------------------------------------------------------------ */
  /*  Audience                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Who a broadcast reaches: never the sender, never a banned or deactivated
   * account. `createdBefore` pins the audience to the accounts that existed
   * when the broadcast was sent, so the total stays true while it runs.
   */
  private audienceFilter(
    audience: BroadcastAudience,
    senderId: string,
    createdBefore?: Date,
  ): Record<string, any> {
    const filter: Record<string, any> = {
      _id: { $ne: new Types.ObjectId(senderId) },
      isBanned: { $ne: true },
      isActive: { $ne: false },
    };

    if (audience === BroadcastAudience.Admins) filter.role = UserRole.ADMIN;
    if (createdBefore) filter.createdAt = { $lte: createdBefore };

    return filter;
  }

  /** How many users a broadcast would reach right now. Sends nothing. */
  async countRecipients(
    audience: BroadcastAudience,
    senderId: string,
  ): Promise<number> {
    return this.userModel.countDocuments(
      this.audienceFilter(audience, senderId),
    );
  }

  /* ------------------------------------------------------------------ */
  /*  Creating, listing, cancelling                                       */
  /* ------------------------------------------------------------------ */

  async create(adminId: string, text: string, audience: BroadcastAudience) {
    const gotLock = await this.redis.setIfAbsent(
      CREATE_LOCK_KEY,
      CREATE_LOCK_TTL_SECONDS,
    );
    if (!gotLock) {
      throw new ConflictException('Another broadcast is being started');
    }

    try {
      const running = await this.broadcastModel
        .findOne({ status: { $in: ACTIVE_BROADCAST_STATUSES } })
        .select('_id')
        .lean();
      if (running) {
        throw new ConflictException(
          'A broadcast is already in progress. Wait for it to finish or cancel it.',
        );
      }

      const totalRecipients = await this.countRecipients(audience, adminId);
      if (!totalRecipients) {
        throw new BadRequestException('There is nobody to send this to');
      }

      const broadcast = await this.broadcastModel.create({
        text,
        audience,
        sentBy: new Types.ObjectId(adminId),
        status: BroadcastStatus.Queued,
        totalRecipients,
      });

      try {
        await this.queue.add(
          AdminBroadcastJobs.Deliver,
          { broadcastId: broadcast._id.toString() },
          // Retries resume from the saved position, so they are cheap.
          { attempts: 5, backoff: { type: 'exponential', delay: 10000 } },
        );
      } catch (err) {
        // Nothing will ever pick it up; do not leave it blocking new sends.
        await this.markFailed(
          broadcast._id.toString(),
          `Could not be queued: ${(err as Error)?.message}`,
        );
        throw err;
      }

      this.logger.log(
        `Admin ${adminId} queued broadcast ${broadcast._id.toString()} to ` +
          `${totalRecipients} user(s), audience=${audience}`,
      );

      return broadcast.toObject();
    } finally {
      await this.redis.delValue(CREATE_LOCK_KEY).catch(() => undefined);
    }
  }

  async list(page = 1, limit = 20) {
    const take = Math.min(Math.max(Math.floor(limit) || 20, 1), 100);
    const current = Math.max(Math.floor(page) || 1, 1);

    const [data, total] = await Promise.all([
      this.broadcastModel
        .find({})
        .sort({ createdAt: -1 })
        .skip((current - 1) * take)
        .limit(take)
        .populate('sentBy', 'username firstName lastName email')
        .lean(),
      this.broadcastModel.countDocuments({}),
    ]);

    return {
      data,
      meta: {
        total,
        page: current,
        limit: take,
        totalPages: Math.ceil(total / take),
        hasNextPage: current * take < total,
      },
    };
  }

  /**
   * Stop a broadcast that has not finished. Messages already delivered stay
   * delivered; the worker notices at its next page and stops there.
   */
  async cancel(broadcastId: string) {
    if (!Types.ObjectId.isValid(broadcastId)) {
      throw new NotFoundException('Broadcast not found');
    }

    const cancelled = await this.broadcastModel
      .findOneAndUpdate(
        { _id: broadcastId, status: { $in: ACTIVE_BROADCAST_STATUSES } },
        { $set: { status: BroadcastStatus.Cancelled, finishedAt: new Date() } },
        { new: true },
      )
      .lean();
    if (cancelled) return cancelled;

    const existing = await this.broadcastModel.findById(broadcastId).lean();
    if (!existing) throw new NotFoundException('Broadcast not found');

    throw new BadRequestException(
      `This broadcast is already ${existing.status}`,
    );
  }

  /* ------------------------------------------------------------------ */
  /*  Delivering (called by the queue worker)                             */
  /* ------------------------------------------------------------------ */

  /**
   * Deliver, or continue delivering, one broadcast. Safe to call again after
   * a crash or a retry: it starts after `lastUserId`, and a user who already
   * has their copy is skipped by the unique index.
   */
  async deliver(broadcastId: string): Promise<void> {
    const broadcast = await this.broadcastModel
      .findOneAndUpdate(
        { _id: broadcastId, status: { $in: ACTIVE_BROADCAST_STATUSES } },
        { $set: { status: BroadcastStatus.Sending } },
        { new: true },
      )
      .lean();

    // Cancelled, finished, or deleted before the worker got to it.
    if (!broadcast) return;

    if (!broadcast.startedAt) {
      await this.broadcastModel.updateOne(
        { _id: broadcastId },
        { $set: { startedAt: new Date() } },
      );
    }

    const senderId = String(broadcast.sentBy);
    const filter = this.audienceFilter(
      broadcast.audience,
      senderId,
      broadcast.createdAt,
    );

    let lastUserId: Types.ObjectId | undefined = broadcast.lastUserId;

    for (;;) {
      const users = await this.userModel
        .find({
          ...filter,
          _id: { ...filter._id, ...(lastUserId ? { $gt: lastUserId } : {}) },
        })
        .sort({ _id: 1 })
        .limit(BROADCAST_PAGE_SIZE)
        .select('_id')
        .lean();

      if (!users.length) break;

      let sent = 0;
      let failed = 0;

      for (const user of users) {
        const delivered = await this.deliverTo(
          broadcastId,
          senderId,
          String(user._id),
          broadcast.text,
        );
        if (delivered) sent += 1;
        else failed += 1;
      }

      lastUserId = users[users.length - 1]._id as Types.ObjectId;

      // Only advances a broadcast that is still sending: if it was cancelled
      // during this page, the match fails and the loop ends.
      const stillSending = await this.broadcastModel.findOneAndUpdate(
        { _id: broadcastId, status: BroadcastStatus.Sending },
        {
          $set: { lastUserId },
          $inc: { sentCount: sent, failedCount: failed },
        },
      );
      if (!stillSending) {
        this.logger.log(`Broadcast ${broadcastId} stopped (cancelled)`);
        return;
      }

      if (users.length < BROADCAST_PAGE_SIZE) break;
      if (this.pagePauseMs > 0) await sleep(this.pagePauseMs);
    }

    await this.broadcastModel.updateOne(
      { _id: broadcastId, status: BroadcastStatus.Sending },
      { $set: { status: BroadcastStatus.Completed, finishedAt: new Date() } },
    );

    this.logger.log(`Broadcast ${broadcastId} completed`);
  }

  /**
   * One recipient's copy. Returns false only when the message could not be
   * written; one bad recipient must not stop the rest.
   */
  private async deliverTo(
    broadcastId: string,
    senderId: string,
    userId: string,
    text: string,
  ): Promise<boolean> {
    try {
      const { message, conversationId } =
        await this.chatService.createSystemMessage({
          senderId,
          recipientId: userId,
          text,
          adminBroadcastId: broadcastId,
        });

      // Only the recipient: refreshing the admin's own chat list once per
      // user would flood their app.
      this.chatGateway.broadcastMessage(conversationId, message, [userId]);
      return true;
    } catch (err: any) {
      // Their copy was written before an interruption. Counted as sent,
      // because the count for that page was lost with it.
      if (err?.code === MONGO_DUPLICATE_KEY) return true;

      this.logger.warn(
        `Broadcast ${broadcastId} could not reach user ${userId}: ${err?.message}`,
      );
      return false;
    }
  }

  /** Called when the worker has given up after its last retry. */
  async markFailed(broadcastId: string, reason: string): Promise<void> {
    await this.broadcastModel.updateOne(
      { _id: broadcastId, status: { $in: ACTIVE_BROADCAST_STATUSES } },
      {
        $set: {
          status: BroadcastStatus.Failed,
          finishedAt: new Date(),
          failureReason: String(reason).slice(0, 500),
        },
      },
    );
  }
}

import { OnQueueFailed, Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import type { Job } from 'bull';

import {
  ADMIN_BROADCAST_QUEUE,
  AdminBroadcastJobs,
  DeliverBroadcastJob,
} from './admin-broadcast.constants';
import { AdminBroadcastService } from './admin-broadcast.service';

/**
 * Worker for admin broadcasts. One at a time: a broadcast is a long walk
 * over the user list, and two together would only compete for the database.
 *
 * All the work is in AdminBroadcastService.deliver, which resumes from the
 * saved position — so a retry here, or Bull re-running a job that stalled
 * when the server restarted, continues rather than starts again.
 */
@Processor(ADMIN_BROADCAST_QUEUE)
export class AdminBroadcastProcessor {
  private readonly logger = new Logger(AdminBroadcastProcessor.name);

  constructor(private readonly broadcasts: AdminBroadcastService) {}

  @Process({ name: AdminBroadcastJobs.Deliver, concurrency: 1 })
  async handleDeliver(job: Job<DeliverBroadcastJob>): Promise<void> {
    const { broadcastId } = job.data ?? {};
    if (!broadcastId) return;

    await this.broadcasts.deliver(broadcastId);
  }

  @OnQueueFailed()
  async onFailed(job: Job<DeliverBroadcastJob>, err: Error): Promise<void> {
    const broadcastId = job?.data?.broadcastId;
    const attempts = job?.opts?.attempts ?? 1;
    const finalAttempt = (job?.attemptsMade ?? 0) >= attempts;

    this.logger.error(
      `Broadcast ${broadcastId ?? 'unknown'} delivery failed ` +
        `(attempt ${job?.attemptsMade}/${attempts}): ${err?.message}`,
    );

    // Earlier attempts will be retried; only the last one ends the broadcast.
    if (broadcastId && finalAttempt) {
      await this.broadcasts
        .markFailed(broadcastId, err?.message || 'Delivery failed')
        .catch(() => undefined);
    }
  }
}

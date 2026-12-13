import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { AdminService } from './admin.service';

/**
 * Records yesterday's active-user counts just after midnight UTC, so the
 * admin panel can show a trend. The write is an upsert keyed by day, so a
 * restart or a second instance running the same tick cannot duplicate a row.
 */
@Injectable()
export class ActivitySnapshotCron {
  private readonly logger = new Logger(ActivitySnapshotCron.name);
  private running = false;

  constructor(private readonly adminService: AdminService) {}

  @Cron('5 0 * * *', { timeZone: 'UTC' })
  async snapshot(): Promise<void> {
    if (this.running) return;
    this.running = true;

    try {
      const row = await this.adminService.recordActivitySnapshot();
      this.logger.log(
        `activity snapshot ${row.day}: dau=${row.dau} wau=${row.wau} mau=${row.mau}`,
      );
    } catch (error) {
      this.logger.error(
        `activity snapshot failed: ${(error as Error).message}`,
      );
    } finally {
      this.running = false;
    }
  }
}

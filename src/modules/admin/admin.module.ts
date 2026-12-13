import { BullModule } from '@nestjs/bull';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { User, UserSchema } from '../../database/schemas/user/user.schema';
import { Video, VideoSchema } from '../../database/schemas/video/video.schema';
import {
  Report,
  ReportSchema,
} from '../../database/schemas/report/report.schema';
import { Comment, CommentSchema } from '../comments/comment.schema';
import { WalletModule } from '../wallet/wallet.module';
import { TransactionModule } from '../transaction/transaction.module';
import { RewardModule } from '../reward/reward.module';
import {
  ActivitySnapshot,
  ActivitySnapshotSchema,
} from '../../database/schemas/activity/activity-snapshot.schema';
import { ActivitySnapshotCron } from './activity-snapshot.cron';
import { ChatModule } from '../chat/chat.module';
import { AdminMessageController } from './admin-message.controller';
import { AdminMessageService } from './admin-message.service';
import {
  AdminBroadcast,
  AdminBroadcastSchema,
} from '../../database/schemas/admin/admin-broadcast.schema';
import { ADMIN_BROADCAST_QUEUE } from './admin-broadcast.constants';
import { AdminBroadcastService } from './admin-broadcast.service';
import { AdminBroadcastProcessor } from './admin-broadcast.processor';

import {
  BoostCampaign,
  BoostCampaignSchema,
} from '../../database/schemas/boost-campaign/boost-campaign.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Video.name, schema: VideoSchema },
      { name: Report.name, schema: ReportSchema },
      { name: Comment.name, schema: CommentSchema },
      { name: BoostCampaign.name, schema: BoostCampaignSchema },
      { name: ActivitySnapshot.name, schema: ActivitySnapshotSchema },
      { name: AdminBroadcast.name, schema: AdminBroadcastSchema },
    ]),
    // The Bull root connection is configured in AppModule.
    BullModule.registerQueue({ name: ADMIN_BROADCAST_QUEUE }),
    WalletModule,
    TransactionModule,
    RewardModule,
    // Admin messages are delivered as chat messages.
    ChatModule,
  ],
  controllers: [AdminController, AdminMessageController],
  providers: [
    AdminService,
    ActivitySnapshotCron,
    AdminMessageService,
    AdminBroadcastService,
    AdminBroadcastProcessor,
  ],
  exports: [AdminService],
})
export class AdminModule {}

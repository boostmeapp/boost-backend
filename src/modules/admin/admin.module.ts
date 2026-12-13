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
    ]),
    WalletModule,
    TransactionModule,
    RewardModule,
    // Admin messages are delivered as chat messages.
    ChatModule,
  ],
  controllers: [AdminController, AdminMessageController],
  providers: [AdminService, ActivitySnapshotCron, AdminMessageService],
  exports: [AdminService],
})
export class AdminModule {}

import { Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { MediaUrlService } from './media-url.service';
import { PrivacyService } from './privacy.service';
import { User, UserSchema } from '../../database/schemas/user/user.schema';
import { Follow, FollowSchema } from '../../database/schemas/follow/follow.schema';
import {
  FollowRequest,
  FollowRequestSchema,
} from '../../database/schemas/follow/follow-request.schema';
import { Video, VideoSchema } from '../../database/schemas/video/video.schema';
import {
  BoostCampaign,
  BoostCampaignSchema,
} from '../../database/schemas/boost-campaign/boost-campaign.schema';

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Follow.name, schema: FollowSchema },
      { name: FollowRequest.name, schema: FollowRequestSchema },
      { name: Video.name, schema: VideoSchema },
      { name: BoostCampaign.name, schema: BoostCampaignSchema },
    ]),
  ],
  providers: [MediaUrlService, PrivacyService],
  exports: [MediaUrlService, PrivacyService],
})
export class CommonServicesModule {}

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { CurrentUser, Roles } from '../../common/decorators';
import { User, UserRole } from '../../database/schemas/user/user.schema';
import { AdminMessageService } from './admin-message.service';
import { SendAdminMessageDto } from './dto/send-admin-message.dto';
import { AdminBroadcastService } from './admin-broadcast.service';
import { SendAdminBroadcastDto } from './dto/send-admin-broadcast.dto';

/**
 * Any admin may send. The sender is always the signed-in admin, taken from
 * the token and never from the request body.
 */
@Controller('admin/messages')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class AdminMessageController {
  constructor(
    private readonly adminMessages: AdminMessageService,
    private readonly broadcasts: AdminBroadcastService,
  ) {}

  @Post('direct')
  @HttpCode(HttpStatus.OK)
  sendDirect(@CurrentUser() admin: User, @Body() dto: SendAdminMessageDto) {
    return this.adminMessages.sendDirect(
      admin._id.toString(),
      dto.userId,
      dto.text,
    );
  }

  /**
   * Message many users at once. Returns as soon as the broadcast is queued;
   * progress is read from GET broadcasts. With dryRun it only reports how
   * many users would receive it.
   */
  @Post('broadcast')
  @HttpCode(HttpStatus.OK)
  async sendBroadcast(
    @CurrentUser() admin: User,
    @Body() dto: SendAdminBroadcastDto,
  ) {
    const adminId = admin._id.toString();

    if (dto.dryRun) {
      const recipients = await this.broadcasts.countRecipients(
        dto.audience,
        adminId,
      );
      return { success: true, dryRun: true, recipients };
    }

    const broadcast = await this.broadcasts.create(
      adminId,
      dto.text,
      dto.audience,
    );
    return { success: true, broadcast };
  }

  @Get('broadcasts')
  listBroadcasts(@Query('page') page?: string, @Query('limit') limit?: string) {
    return this.broadcasts.list(
      page ? parseInt(page, 10) : 1,
      limit ? parseInt(limit, 10) : 20,
    );
  }

  @Post('broadcasts/:id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelBroadcast(@Param('id') id: string) {
    const broadcast = await this.broadcasts.cancel(id);
    return { success: true, broadcast };
  }
}

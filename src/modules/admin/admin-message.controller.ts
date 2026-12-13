import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';

import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { CurrentUser, Roles } from '../../common/decorators';
import { User, UserRole } from '../../database/schemas/user/user.schema';
import { AdminMessageService } from './admin-message.service';
import { SendAdminMessageDto } from './dto/send-admin-message.dto';

/**
 * Any admin may send. The sender is always the signed-in admin, taken from
 * the token and never from the request body.
 */
@Controller('admin/messages')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class AdminMessageController {
  constructor(private readonly adminMessages: AdminMessageService) {}

  @Post('direct')
  @HttpCode(HttpStatus.OK)
  sendDirect(@CurrentUser() admin: User, @Body() dto: SendAdminMessageDto) {
    return this.adminMessages.sendDirect(
      admin._id.toString(),
      dto.userId,
      dto.text,
    );
  }
}

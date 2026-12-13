import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { User } from '../../database/schemas/user/user.schema';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatService } from '../chat/chat.service';

/**
 * Messages an admin sends to users from the admin panel.
 *
 * They are ordinary text chat messages from the admin's own account, so every
 * app version shows them in the chat list, counts them as unread and pushes
 * them, and the user can reply like in any other thread.
 */
@Injectable()
export class AdminMessageService {
  private readonly logger = new Logger(AdminMessageService.name);

  constructor(
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly chatService: ChatService,
    private readonly chatGateway: ChatGateway,
  ) {}

  /** Send one message from `adminId` to `userId`. */
  async sendDirect(adminId: string, userId: string, text: string) {
    if (String(adminId) === String(userId)) {
      throw new BadRequestException('You cannot message yourself');
    }

    const recipient = await this.userModel
      .findById(userId)
      .select('_id')
      .lean();
    if (!recipient) {
      throw new NotFoundException('User not found');
    }

    const { message, conversationId } =
      await this.chatService.createSystemMessage({
        senderId: adminId,
        recipientId: userId,
        text,
      });

    // Live update for an app that is open: the thread if it is on screen,
    // and both chat lists. A closed app is reached by the push instead.
    this.chatGateway.broadcastMessage(conversationId, message, [
      userId,
      adminId,
    ]);

    this.logger.log(`Admin ${adminId} messaged user ${userId}`);

    return { success: true, conversationId, message };
  }
}

import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { ChatService } from './chat.service';
import { ChatPresenceService } from './chat-presence.service';
import { Logger } from '@nestjs/common';
import { VoiceNoteInput } from './voice-note.constants';

@WebSocketGateway({
  cors: {
    origin: '*',
  },
  namespace: '/chat',
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ChatGateway.name);
  private connectedUsers: Map<string, string> = new Map(); // userId -> socketId

  constructor(
    private readonly chatService: ChatService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly presence: ChatPresenceService,
  ) {}

  async handleConnection(client: Socket) {
    try {
      const token =
        client.handshake.auth?.token ||
        client.handshake.headers?.authorization?.replace('Bearer ', '') ||
        client.handshake.query?.token;

      if (!token) {
        this.logger.warn(`Client connection rejected: No token provided (${client.id})`);
        client.disconnect();
        return;
      }

      const secret = this.configService.get<string>('JWT_SECRET') || 'secretKey';
      const payload = this.jwtService.verify(token, { secret });
      const userId = payload.sub || payload.userId || payload.id || payload._id;

      if (!userId) {
        client.disconnect();
        return;
      }

      client.data.userId = userId.toString();
      this.connectedUsers.set(userId.toString(), client.id);

      // Join user's personal room for direct notifications
      client.join(`user_${userId}`);
      this.logger.log(`User connected to Chat Gateway: ${userId} (Socket ${client.id})`);
    } catch (err) {
      this.logger.error(`Connection authentication failed: ${err.message}`);
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    if (client.data?.userId) {
      this.connectedUsers.delete(client.data.userId);
      // A dropped socket cannot be viewing anything, so pushes resume.
      this.presence.clear(client.data.userId);
      this.logger.log(`User disconnected from Chat Gateway: ${client.data.userId}`);
    }
  }

  /**
   * The client reports which conversation is on screen, and clears it when the
   * screen is left or the app goes to the background. Suppresses the push for
   * messages arriving in that thread only — see ChatPresenceService.
   */
  @SubscribeMessage('viewingConversation')
  handleViewingConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId?: string | null },
  ) {
    const userId = client.data?.userId;
    if (!userId) return;

    this.presence.setViewing(userId, data?.conversationId ?? null);
  }

  @SubscribeMessage('joinConversation')
  handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    if (data?.conversationId) {
      client.join(`conv_${data.conversationId}`);
      this.logger.log(`Socket ${client.id} joined room conv_${data.conversationId}`);
    }
  }

  @SubscribeMessage('sendMessage')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    data: {
      conversationId: string;
      recipientId: string;
      text: string;
      image?: string;
      // Sent only by app versions that record voice notes.
      audio?: VoiceNoteInput;
    },
  ) {
    const senderId = client.data.userId;
    if (!senderId || !data.conversationId || !data.recipientId) {
      return;
    }

    let message: any;
    try {
      message = await this.chatService.createMessage(
        senderId,
        data.recipientId,
        data.conversationId,
        data.text,
        data.image,
        data.audio ? { audio: data.audio } : undefined,
      );
    } catch (err) {
      // A rejected send must reach the sender, not disappear into the socket.
      client.emit('messageError', {
        conversationId: data.conversationId,
        message:
          (err as Error)?.message ||
          'Your message could not be sent.',
        // Present only for voice-note rejections. A block has no code, which
        // is how the app tells "blocked" from "this one message failed".
        ...((err as any)?.code ? { code: (err as any).code } : {}),
      });
      return;
    }

    // Emit to conversation room
    this.server.to(`conv_${data.conversationId}`).emit('newMessage', message);

    // Emit notification to recipient's personal room (for conversation list update & badges)
    this.server.to(`user_${data.recipientId}`).emit('conversationUpdated', {
      conversationId: data.conversationId,
      lastMessage: message,
    });
  }

  @SubscribeMessage('typing')
  handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string; recipientId: string },
  ) {
    const senderId = client.data.userId;
    if (data?.conversationId) {
      client.to(`conv_${data.conversationId}`).emit('userTyping', {
        userId: senderId,
        conversationId: data.conversationId,
      });
    }
  }

  @SubscribeMessage('stopTyping')
  handleStopTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string; recipientId: string },
  ) {
    const senderId = client.data.userId;
    if (data?.conversationId) {
      client.to(`conv_${data.conversationId}`).emit('userStopTyping', {
        userId: senderId,
        conversationId: data.conversationId,
      });
    }
  }

  @SubscribeMessage('markAsRead')
  async handleMarkAsRead(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { conversationId: string },
  ) {
    const userId = client.data.userId;
    if (userId && data?.conversationId) {
      await this.chatService.markAsRead(data.conversationId, userId);
      this.server.to(`conv_${data.conversationId}`).emit('messagesRead', {
        conversationId: data.conversationId,
        readBy: userId,
      });
    }
  }

  @SubscribeMessage('deleteMessage')
  async handleDeleteMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { messageId: string; conversationId: string },
  ) {
    const userId = client.data.userId;
    if (!userId || !data?.messageId || !data?.conversationId) return;

    try {
      await this.chatService.deleteMessage(data.messageId, userId);
      this.server.to(`conv_${data.conversationId}`).emit('messageDeleted', {
        messageId: data.messageId,
        conversationId: data.conversationId,
      });
    } catch (err) {
      this.logger.error(`deleteMessage error: ${err.message}`);
    }
  }

  @SubscribeMessage('editMessage')
  async handleEditMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { messageId: string; conversationId: string; text: string },
  ) {
    const userId = client.data.userId;
    if (!userId || !data?.messageId || !data?.conversationId || !data?.text) return;

    try {
      const result = await this.chatService.editMessage(
        data.messageId,
        userId,
        data.text,
      );
      this.server.to(`conv_${data.conversationId}`).emit('messageEdited', {
        message: result.message,
        conversationId: data.conversationId,
      });
    } catch (err) {
      this.logger.error(`editMessage error: ${err.message}`);
    }
  }

  /**
   * Push a server-created message (e.g. a call event) to an open thread and
   * refresh both participants' conversation lists — the same events a
   * user-sent message produces, so clients need no new socket handling.
   */
  broadcastMessage(conversationId: string, message: unknown, userIds: string[]) {
    this.server.to(`conv_${conversationId}`).emit('newMessage', message);
    for (const userId of userIds) {
      this.server.to(`user_${userId}`).emit('conversationUpdated', {
        conversationId,
        lastMessage: message,
      });
    }
  }
}

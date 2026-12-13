import { PrivacyService, PRIVATE_ACCOUNT_CODE } from '../../common/services/privacy.service';
import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Conversation, Message, User } from '../../database/schemas';
import { MessageType } from '../../database/schemas/chat/message.schema';
import { UploadService } from '../upload/upload.service';
import { MediaUrlService } from '../../common/services/media-url.service';
import { NotificationService } from '../notification/notification.service';
import { NotificationType } from '../notification/notification.constants';
import { ChatPresenceService } from './chat-presence.service';
import {
  VOICE_NOTE_DURATION_GRACE_MS,
  VOICE_NOTE_FALLBACK_TEXT,
  VOICE_NOTE_MAX_DURATION_MS,
  VOICE_NOTE_MAX_WAVEFORM_POINTS,
  VOICE_NOTE_PREVIEW_TEXT,
  VoiceNoteErrorCode,
  VoiceNoteException,
  VoiceNoteInput,
} from './voice-note.constants';

/** What a caller passes to attach a story to a message. */
export interface StoryReference {
  storyId: string;
  owner: string;
  mediaType: string;
  mediaKey: string;
  thumbnailKey?: string;
  postedAt: Date;
}

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    @InjectModel(Conversation.name)
    private readonly conversationModel: Model<Conversation>,
    @InjectModel(Message.name)
    private readonly messageModel: Model<Message>,
    @InjectModel(User.name)
    private readonly userModel: Model<User>,
    private readonly uploadService: UploadService,
    private readonly mediaUrl: MediaUrlService,
    private readonly notificationService: NotificationService,
    private readonly presence: ChatPresenceService,
    private readonly privacy: PrivacyService,
  ) {}

  /**
   * Turn a story reference's stored keys into URLs the client can render.
   * The keys are a snapshot taken at reply time, so this keeps working after
   * the story expires.
   */
  private withStoryUrls(message: any) {
    if (!message?.story) return message;

    message.story = {
      ...message.story,
      storyId: String(message.story.storyId),
      owner: String(message.story.owner),
      url: this.mediaUrl.toUrl(message.story.mediaKey),
      poster: this.mediaUrl.toUrl(message.story.thumbnailKey),
    };

    return message;
  }

  /**
   * Give a voice note a URL the client can play. The message stores only the
   * S3 key; the URL is issued here, on every read, the same way chat images
   * are, so it never goes stale in the database.
   */
  private async withAudioUrl(message: any) {
    if (!message?.audio?.key) return message;

    message.audio = {
      ...message.audio,
      url: await this.signImageUrl(message.audio.key),
    };

    return message;
  }

  /**
   * Check a voice note reference from a client and turn it into what is
   * stored. Nothing here is trusted: the key must be one this sender
   * uploaded, the object must exist, and size and type come from S3 rather
   * than from the request.
   */
  private async resolveVoiceNote(senderId: string, audio: VoiceNoteInput) {
    const invalid = (reason: string) =>
      new VoiceNoteException(VoiceNoteErrorCode.Invalid, reason);

    const key = typeof audio?.key === 'string' ? audio.key.trim() : '';
    // Uploads land under chat/{userId}/, so this is also the ownership check.
    // No `..`: the key goes to S3 as given.
    if (!key.startsWith(`chat/${senderId}/`) || key.includes('..')) {
      throw invalid('This voice message could not be sent.');
    }

    const durationMs = Math.round(Number(audio.durationMs));
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      throw invalid('This voice message could not be sent.');
    }
    if (durationMs > VOICE_NOTE_MAX_DURATION_MS + VOICE_NOTE_DURATION_GRACE_MS) {
      throw invalid(
        `Voice messages can be up to ${VOICE_NOTE_MAX_DURATION_MS / 1000} seconds long.`,
      );
    }

    const head = await this.uploadService.headObject(key);
    if (!head || !head.size) {
      throw invalid('This voice message could not be sent.');
    }
    if (
      head.size > this.uploadService.MAX_AUDIO_UPLOAD_SIZE ||
      !(head.contentType || '').startsWith('audio/')
    ) {
      throw invalid('This voice message could not be sent.');
    }

    const waveform = Array.isArray(audio.waveform)
      ? audio.waveform
          .slice(0, VOICE_NOTE_MAX_WAVEFORM_POINTS)
          .map((v) => Math.min(1, Math.max(0, Number(v) || 0)))
      : undefined;

    return {
      key,
      durationMs: Math.min(durationMs, VOICE_NOTE_MAX_DURATION_MS),
      mimeType: head.contentType || 'audio/mp4',
      sizeBytes: head.size,
      waveform: waveform?.length ? waveform : undefined,
    };
  }

  /**
   * Helper to ensure an image URL is signed if it comes from private S3
   */
  private async signImageUrl(imagePath?: string): Promise<string> {
    if (!imagePath || typeof imagePath !== 'string') return '';
    const trimmed = imagePath.trim();
    if (!trimmed || trimmed === '[object Object]' || trimmed === 'null' || trimmed === 'undefined') return '';

    // If it already has an AWS Signature, return as is
    if (trimmed.includes('X-Amz-Signature=')) return trimmed;

    // Extract S3 key
    let key = trimmed;
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const parts = trimmed.split('.amazonaws.com/');
      if (parts.length > 1) {
        key = parts[1];
      } else {
        return trimmed; // external image URL
      }
    }

    key = key.replace(/^\//, '');
    if (!key || key === '[object Object]') return '';

    try {
      const { url } = await this.uploadService.generateDownloadUrl(key);
      return url;
    } catch (e) {
      return trimmed;
    }
  }

  /**
   * Get or create a 1-on-1 conversation between two users
   */
  /**
   * A block cuts messaging both ways: the blocker should not be able to message
   * the person they blocked either, or the conversation becomes one-sided.
   */
  async isBlockedBetween(userA: string, userB: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(userA) || !Types.ObjectId.isValid(userB)) {
      return false;
    }
    const a = new Types.ObjectId(userA);
    const b = new Types.ObjectId(userB);

    const found = await this.userModel
      .findOne({
        $or: [
          { _id: a, blockedUsers: b },
          { _id: b, blockedUsers: a },
        ],
      })
      .select('_id')
      .lean();

    return !!found;
  }

  /** The other participant in a two-person conversation. */
  private async getOtherParticipantId(
    conversationId: string,
    userId: string,
  ): Promise<string | null> {
    const conversation = await this.conversationModel
      .findById(conversationId)
      .select('participants')
      .lean();
    if (!conversation) return null;

    const other = (conversation.participants as Types.ObjectId[]).find(
      (p) => p.toString() !== userId,
    );
    return other ? other.toString() : null;
  }

  async getOrCreateConversation(currentUserId: string, targetUserId: string) {
    if (currentUserId === targetUserId) {
      throw new ForbiddenException('Cannot start a chat with yourself');
    }

    if (await this.isBlockedBetween(currentUserId, targetUserId)) {
      throw new ForbiddenException(
        'You cannot start a conversation with this user.',
      );
    }

    const targetUser = await this.userModel.findById(targetUserId);
    if (!targetUser) {
      throw new NotFoundException('Target user not found');
    }

    const userA = new Types.ObjectId(currentUserId);
    const userB = new Types.ObjectId(targetUserId);

    let conversation = await this.conversationModel
      .findOne({
        participants: { $all: [userA, userB] },
      })
      .populate('participants', 'username firstName lastName name avatar profileImage isVerified');

    if (!conversation) {
      // Only an approved follower may open a new chat with a private account.
      // A conversation that already exists carries on (found above), so going
      // private never cuts off someone the owner was already talking to.
      if (
        targetUser.isPrivate === true &&
        !(await this.privacy.canViewContent(currentUserId, targetUserId))
      ) {
        throw new ForbiddenException({
          message: 'This account is private. Follow them to send a message.',
          code: PRIVATE_ACCOUNT_CODE,
        });
      }

      conversation = await this.conversationModel.create({
        participants: [userA, userB],
        unreadCount: new Map([
          [currentUserId, 0],
          [targetUserId, 0],
        ]),
      });

      conversation = await this.conversationModel
        .findById(conversation._id)
        .populate('participants', 'username firstName lastName name avatar profileImage isVerified');
    }

    return conversation;
  }

  /**
   * Get list of conversations for a user (Active or Archived)
   */
  async getUserConversations(userId: string, page = 1, limit = 20, isArchived = false) {
    const userObjectId = new Types.ObjectId(userId);
    const skip = (page - 1) * limit;

    const query: any = { participants: userObjectId };
    if (isArchived) {
      query.archivedBy = userObjectId;
    } else {
      query.archivedBy = { $ne: userObjectId };
    }

    const conversations = await this.conversationModel
      .find(query)
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('participants', 'username firstName lastName name avatar profileImage isVerified')
      .exec();

    const conversationsWithSignedAvatars = await Promise.all(
      conversations.map(async (conv) => {
        const convObj = conv.toObject();
        if (convObj.participants && Array.isArray(convObj.participants)) {
          convObj.participants = await Promise.all(
            convObj.participants.map(async (p: any) => {
              if (p && typeof p === 'object') {
                if (p.profileImage) {
                  p.profileImage = await this.signImageUrl(p.profileImage);
                }
                if (p.avatar) {
                  p.avatar = await this.signImageUrl(p.avatar);
                }
              }
              return p;
            }),
          );
        }
        return convObj;
      }),
    );

    const total = await this.conversationModel.countDocuments(query);

    return {
      data: conversationsWithSignedAvatars,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Toggle archive status of a conversation for current user
   */
  async toggleArchiveConversation(conversationId: string, userId: string) {
    if (!Types.ObjectId.isValid(conversationId)) {
      throw new NotFoundException('Conversation not found');
    }

    const conversation = await this.conversationModel.findById(conversationId);
    if (!conversation) {
      throw new NotFoundException('Conversation not found');
    }

    const userObjId = new Types.ObjectId(userId);
    const isArchived = (conversation.archivedBy || []).some(
      (id) => String(id) === String(userId),
    );

    if (isArchived) {
      await this.conversationModel.findByIdAndUpdate(conversationId, {
        $pull: { archivedBy: userObjId },
      });
    } else {
      await this.conversationModel.findByIdAndUpdate(conversationId, {
        $addToSet: { archivedBy: userObjId },
      });
    }

    return {
      success: true,
      conversationId,
      isArchived: !isArchived,
    };
  }

  /**
   * Get paginated message history for a conversation
   */
  async getMessages(conversationId: string, userId: string, page = 1, limit = 50) {
    const conversation = await this.conversationModel.findById(conversationId);
    if (!conversation) {
      throw new NotFoundException('Conversation not found');
    }

    const isParticipant = conversation.participants.some(
      (p) => p.toString() === userId,
    );
    if (!isParticipant) {
      throw new ForbiddenException('You are not a participant in this conversation');
    }

    const skip = (page - 1) * limit;

    const messages = await this.messageModel
      .find({ conversation: new Types.ObjectId(conversationId) })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('sender', 'username firstName lastName name avatar profileImage')
      .exec();

    const total = await this.messageModel.countDocuments({
      conversation: new Types.ObjectId(conversationId),
    });

    const messagesWithSignedUrls = await Promise.all(
      messages.map(async (msg) => {
        const msgObj = msg.toObject();
        if (msgObj.image) {
          msgObj.image = await this.signImageUrl(msgObj.image);
        }
        this.withStoryUrls(msgObj);
        await this.withAudioUrl(msgObj);

        const senderObj = msgObj.sender as any;
        if (senderObj && typeof senderObj === 'object') {
          if (senderObj.profileImage) {
            senderObj.profileImage = await this.signImageUrl(senderObj.profileImage);
          }
          if (senderObj.avatar) {
            senderObj.avatar = await this.signImageUrl(senderObj.avatar);
          }
        }
        return msgObj;
      }),
    );

    const otherId = await this.getOtherParticipantId(conversationId, userId);
    const isBlocked = otherId
      ? await this.isBlockedBetween(userId, otherId)
      : false;

    return {
      data: messagesWithSignedUrls.reverse(),
      total,
      page,
      totalPages: Math.ceil(total / limit),
      isBlocked,
    };
  }

  /**
   * Save a new message and update the conversation
   */
  /**
   * @param options.story  Set when the message was sent from a story. Stored
   *   as a snapshot on the message so the thread can show what was replied to
   *   even after the story expires.
   * @param options.previewText  What the conversation list shows when the
   *   message carries no text of its own.
   * @param options.audio  Set to send a voice note. The message is stored
   *   with type `voice`; any text or image sent alongside is ignored.
   */
  async createMessage(
    senderId: string,
    recipientId: string,
    conversationId: string,
    text: string,
    image?: string,
    options?: {
      story?: StoryReference;
      previewText?: string;
      audio?: VoiceNoteInput;
    },
  ) {
    if (await this.isBlockedBetween(senderId, recipientId)) {
      throw new ForbiddenException(
        'You can no longer send messages in this conversation.',
      );
    }

    // Validated before anything is written, so a rejected voice note leaves
    // no message behind.
    const voice = options?.audio
      ? await this.resolveVoiceNote(senderId, options.audio)
      : undefined;

    if (voice) {
      // A voice note is only its recording. `text` is the fallback older app
      // versions display; the preview is what lists and pushes show.
      text = VOICE_NOTE_FALLBACK_TEXT;
      image = undefined;
      options = { ...options, previewText: VOICE_NOTE_PREVIEW_TEXT };
    }

    const senderObj = new Types.ObjectId(senderId);
    const recipientObj = new Types.ObjectId(recipientId);
    const convObj = new Types.ObjectId(conversationId);

    const message = await this.messageModel.create({
      conversation: convObj,
      sender: senderObj,
      recipient: recipientObj,
      // Left unset for everything else, so those rows are written as before.
      type: voice ? MessageType.Voice : undefined,
      audio: voice,
      text: text || '',
      image: image || '',
      isRead: false,
      story: options?.story
        ? {
            storyId: new Types.ObjectId(options.story.storyId),
            owner: new Types.ObjectId(options.story.owner),
            mediaType: options.story.mediaType,
            mediaKey: options.story.mediaKey,
            thumbnailKey: options.story.thumbnailKey,
            postedAt: options.story.postedAt,
          }
        : undefined,
    });

    // Populate sender info
    const populatedMessage = await this.messageModel
      .findById(message._id)
      .populate('sender', 'username firstName lastName name avatar profileImage')
      .exec();

    const resultObj: any = populatedMessage
      ? populatedMessage.toObject()
      : message.toObject();

    if (resultObj && resultObj.image) {
      resultObj.image = await this.signImageUrl(resultObj.image);
    }

    this.withStoryUrls(resultObj);
    await this.withAudioUrl(resultObj);

    // What stands in for the message where only a line of text fits: the
    // chat list and the push. A voice note's own text is the long fallback
    // sentence, so it is never used here.
    const shownText = voice ? '' : text;

    // Update conversation last message & unread count
    const conversation = await this.conversationModel.findById(conversationId);
    if (conversation) {
      conversation.lastMessage = {
        text:
          shownText ||
          options?.previewText ||
          (options?.story ? 'Replied to a story' : image ? '📷 Photo' : ''),
        sender: senderObj,
        createdAt: message.createdAt,
      };

      const currentUnread = conversation.unreadCount.get(recipientId) || 0;
      conversation.unreadCount.set(recipientId, currentUnread + 1);
      conversation.markModified('unreadCount');
      await conversation.save();
    }

    // Socket delivery only reaches an app that is open, so a message to a
    // backgrounded or closed phone arrived nowhere until this. notify() writes
    // the row and queues the push, and never throws — a failed notification
    // must not fail the message that caused it.
    void this.notifyRecipient(senderId, recipientId, conversationId, resultObj, {
      text: shownText,
      image,
      story: options?.story,
      previewText: options?.previewText,
    });

    return resultObj;
  }

  /**
   * Push for a new message.
   *
   * The body mirrors the conversation-list preview rather than repeating the
   * raw text, so a photo or story reply reads as something rather than an
   * empty line. `conversationId` in the metadata is what the app opens on a
   * tap; it is checked before `userId` so a message opens the thread, not the
   * sender's profile.
   */
  private async notifyRecipient(
    senderId: string,
    recipientId: string,
    conversationId: string,
    message: any,
    content: { text?: string; image?: string; story?: StoryReference; previewText?: string },
  ) {
    // Already reading this thread: the socket has just delivered the message,
    // so a banner over it would be noise. Deliberately scoped to this exact
    // conversation — the chat list, another thread, another screen, or a
    // backgrounded app all still get a push.
    if (this.presence.isViewing(recipientId, conversationId)) {
      return;
    }

    try {
      const sender = await this.userModel
        .findById(senderId)
        .select('username firstName lastName name')
        .lean();

      const senderName =
        (sender as any)?.name ||
        (sender as any)?.username ||
        [(sender as any)?.firstName, (sender as any)?.lastName].filter(Boolean).join(' ') ||
        'Someone';

      const body =
        content.text ||
        content.previewText ||
        (content.story ? 'Replied to your story' : content.image ? '📷 Photo' : 'Sent you a message');

      await this.notificationService.notify({
        users: recipientId,
        actor: senderId,
        type: NotificationType.Message,
        title: senderName,
        body,
        metadata: {
          conversationId: String(conversationId),
          senderId: String(senderId),
          messageId: String(message?._id ?? ''),
        },
      });
    } catch (err) {
      this.logger.warn(
        `Could not queue a message notification for ${recipientId}: ${(err as any)?.message}`,
      );
    }
  }

  /**
   * A text message sent on the platform's behalf — an admin writing to a user
   * — rather than typed into a thread.
   *
   * Differs from createMessage in three ways: it opens the conversation itself
   * if there is none, it ignores blocks (a user must not be able to opt out of
   * hearing from the platform by blocking an admin), and it un-archives the
   * thread for the recipient so the message is not delivered out of sight.
   *
   * The stored message is an ordinary text message, so every app version
   * renders it and the recipient can reply as usual.
   */
  async createSystemMessage(args: {
    senderId: string;
    recipientId: string;
    text: string;
    adminBroadcastId?: string;
  }): Promise<{ message: any; conversationId: string }> {
    const { senderId, recipientId, adminBroadcastId } = args;
    const text = (args.text || '').trim();

    if (!text) {
      throw new BadRequestException('Message text cannot be empty');
    }
    if (
      !Types.ObjectId.isValid(senderId) ||
      !Types.ObjectId.isValid(recipientId)
    ) {
      throw new BadRequestException('Invalid user id');
    }
    if (senderId === recipientId) {
      throw new BadRequestException('Sender and recipient are the same user');
    }

    const senderObj = new Types.ObjectId(senderId);
    const recipientObj = new Types.ObjectId(recipientId);

    let conversation = await this.conversationModel.findOne({
      participants: { $all: [senderObj, recipientObj] },
    });

    if (!conversation) {
      conversation = await this.conversationModel.create({
        participants: [senderObj, recipientObj],
        unreadCount: new Map([
          [senderId, 0],
          [recipientId, 0],
        ]),
      });
    }

    const conversationId = conversation._id.toString();

    const message = await this.messageModel.create({
      conversation: conversation._id,
      sender: senderObj,
      recipient: recipientObj,
      text,
      image: '',
      isRead: false,
      adminBroadcastId: adminBroadcastId
        ? new Types.ObjectId(adminBroadcastId)
        : undefined,
    });

    const populated = await this.messageModel
      .findById(message._id)
      .populate(
        'sender',
        'username firstName lastName name avatar profileImage',
      )
      .exec();

    const resultObj: any = populated
      ? populated.toObject()
      : message.toObject();

    conversation.lastMessage = {
      text,
      sender: senderObj,
      createdAt: message.createdAt,
    };

    const unread = conversation.unreadCount ?? new Map<string, number>();
    unread.set(recipientId, (unread.get(recipientId) || 0) + 1);
    conversation.unreadCount = unread;
    conversation.markModified('unreadCount');

    conversation.archivedBy = (conversation.archivedBy || []).filter(
      (id) => String(id) !== recipientId,
    );

    await conversation.save();

    void this.notifyRecipient(
      senderId,
      recipientId,
      conversationId,
      resultObj,
      {
        text,
      },
    );

    return { message: resultObj, conversationId };
  }

  /**
   * Record a call in its chat thread as a `call` system message, and update
   * the conversation preview. `text` is always a readable summary ("Missed
   * video call", "Voice call · 4:12") so app versions that predate call
   * messages show something sensible instead of an empty bubble.
   * Bypasses the block check on purpose — callers decide whether to write.
   */
  async createCallEventMessage(args: {
    conversationId: string;
    initiatorId: string;
    calleeId: string;
    text: string;
    call: { callId: string; callType: string; status: string; durationSeconds: number };
    /** Whether this counts as unread for the callee (e.g. a missed call). */
    countAsUnread: boolean;
  }) {
    const initiator = new Types.ObjectId(args.initiatorId);

    const message = await this.messageModel.create({
      type: MessageType.Call,
      conversation: new Types.ObjectId(args.conversationId),
      sender: initiator,
      recipient: new Types.ObjectId(args.calleeId),
      text: args.text,
      call: {
        callId: new Types.ObjectId(args.call.callId),
        callType: args.call.callType,
        status: args.call.status,
        durationSeconds: args.call.durationSeconds,
      },
      isRead: !args.countAsUnread,
    });

    const populated = await this.messageModel
      .findById(message._id)
      .populate('sender', 'username firstName lastName name avatar profileImage')
      .exec();

    const conversation = await this.conversationModel.findById(args.conversationId);
    if (conversation) {
      conversation.lastMessage = {
        text: args.text,
        sender: initiator,
        createdAt: message.createdAt,
      };
      if (args.countAsUnread) {
        const current = conversation.unreadCount.get(args.calleeId) || 0;
        conversation.unreadCount.set(args.calleeId, current + 1);
        conversation.markModified('unreadCount');
      }
      await conversation.save();
    }

    return populated ? populated.toObject() : message.toObject();
  }

  /**
   * Mark all unread messages in a conversation as read for a user
   */
  async markAsRead(conversationId: string, userId: string) {
    await this.messageModel.updateMany(
      {
        conversation: new Types.ObjectId(conversationId),
        recipient: new Types.ObjectId(userId),
        isRead: false,
      },
      { $set: { isRead: true } },
    );

    const conversation = await this.conversationModel.findById(conversationId);
    if (conversation) {
      conversation.unreadCount.set(userId, 0);
      conversation.markModified('unreadCount');
      await conversation.save();
    }

    return { success: true };
  }

  /**
   * Delete a message by ID
   */
  async deleteMessage(messageId: string, userId: string) {
    if (!Types.ObjectId.isValid(messageId)) {
      return { success: true, messageId };
    }

    const message = await this.messageModel.findById(messageId);
    if (!message) {
      return { success: true, messageId };
    }

    const currentUserIdStr = String(userId);
    const senderIdStr = String(message.sender);
    const recipientIdStr = String(message.recipient);

    if (currentUserIdStr !== senderIdStr && currentUserIdStr !== recipientIdStr) {
      throw new ForbiddenException('You cannot delete this message');
    }

    await this.messageModel.findByIdAndDelete(messageId);
    return { success: true, messageId, conversationId: message.conversation.toString() };
  }

  /**
   * Edit a message by ID
   */
  async editMessage(messageId: string, userId: string, text: string) {
    if (!text || !text.trim()) {
      throw new BadRequestException('Message text cannot be empty');
    }
    if (!Types.ObjectId.isValid(messageId)) {
      throw new NotFoundException('Message not found');
    }

    const message = await this.messageModel.findById(messageId);
    if (!message) {
      throw new NotFoundException('Message not found');
    }

    if (String(message.sender) !== String(userId)) {
      throw new ForbiddenException('You can only edit your own messages');
    }

    // Only typed messages have text of their own. A voice note's text is the
    // fallback for older apps and a call's is its summary; editing either
    // would corrupt what those apps display.
    if (message.type && message.type !== MessageType.Text) {
      throw new BadRequestException('This message cannot be edited');
    }

    if (String(message.recipient) &&
        (await this.isBlockedBetween(userId, String(message.recipient)))) {
      throw new ForbiddenException(
        'You can no longer send messages in this conversation.',
      );
    }

    message.text = text.trim();
    message.isEdited = true;
    await message.save();

    const populated = await this.messageModel
      .findById(messageId)
      .populate('sender', 'username firstName lastName name avatar profileImage')
      .lean();

    return { success: true, message: populated };
  }

  /**
   * Delete a conversation and all its messages
   */
  async deleteConversation(conversationId: string, userId: string) {
    if (!Types.ObjectId.isValid(conversationId)) {
      return { success: true, conversationId };
    }

    const conversation = await this.conversationModel.findById(conversationId);
    if (!conversation) {
      return { success: true, conversationId };
    }

    const currentUserIdStr = String(userId);
    const isParticipant = conversation.participants.some(
      (p) => String(p._id || p) === currentUserIdStr,
    );

    if (!isParticipant) {
      throw new ForbiddenException('You cannot delete this conversation');
    }

    await this.messageModel.deleteMany({ conversation: conversationId });
    await this.conversationModel.findByIdAndDelete(conversationId);

    return { success: true, conversationId };
  }
}

import { BadRequestException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Types } from 'mongoose';

import { ChatService } from '../chat/chat.service';
import { AdminMessageService } from './admin-message.service';
import { SendAdminMessageDto } from './dto/send-admin-message.dto';
import { openPrivacy } from '../../common/services/privacy.service.stub';

const ADMIN = new Types.ObjectId().toString();
const USER = new Types.ObjectId().toString();

/** A conversation document as ChatService uses it. */
function conversationDoc(overrides: Record<string, any> = {}) {
  return {
    _id: new Types.ObjectId(),
    unreadCount: new Map<string, number>(),
    archivedBy: [] as Types.ObjectId[],
    lastMessage: undefined as any,
    markModified: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function chatServiceWith(existing: ReturnType<typeof conversationDoc> | null) {
  const created = conversationDoc();

  const conversationModel = {
    findOne: jest.fn().mockResolvedValue(existing),
    create: jest.fn().mockResolvedValue(created),
  };

  const messageModel = {
    create: jest.fn((doc: any) =>
      Promise.resolve({
        ...doc,
        _id: new Types.ObjectId(),
        createdAt: new Date('2026-12-13T10:00:00.000Z'),
        toObject() {
          return { ...doc, _id: this._id, createdAt: this.createdAt };
        },
      }),
    ),
    findById: jest.fn(() => ({
      populate: () => ({ exec: () => Promise.resolve(null) }),
    })),
  };

  const userModel = {
    // Reports a block in both directions; a system message must ignore it.
    findOne: jest.fn(() => ({
      select: () => ({ lean: () => Promise.resolve({ _id: USER }) }),
    })),
    findById: jest.fn(() => ({
      select: () => ({ lean: () => Promise.resolve({ username: 'boostra' }) }),
    })),
  };

  const notifications = { notify: jest.fn().mockResolvedValue([]) };
  const presence = { isViewing: jest.fn().mockReturnValue(false) };

  const service = new ChatService(
    conversationModel as any,
    messageModel as any,
    userModel as any,
    {} as any,
    { toUrl: (v: string) => v } as any,
    notifications as any,
    presence as any,
    openPrivacy() as any,
  );

  return {
    service,
    conversationModel,
    messageModel,
    notifications,
    conversation: existing ?? created,
  };
}

describe('ChatService.createSystemMessage', () => {
  it('opens a conversation when there is none and stores a plain text message', async () => {
    const { service, conversationModel, messageModel, conversation } =
      chatServiceWith(null);

    const { message, conversationId } = await service.createSystemMessage({
      senderId: ADMIN,
      recipientId: USER,
      text: '  Hello from Boostra  ',
    });

    expect(conversationModel.create).toHaveBeenCalledTimes(1);
    expect(conversationId).toBe(conversation._id.toString());

    const stored = messageModel.create.mock.calls[0][0];
    expect(stored.text).toBe('Hello from Boostra');
    expect(stored.image).toBe('');
    // No type: the message reads as ordinary text on every app version.
    expect(stored.type).toBeUndefined();
    expect(stored.adminBroadcastId).toBeUndefined();
    expect(String(stored.sender)).toBe(ADMIN);
    expect(String(stored.recipient)).toBe(USER);
    expect(message.text).toBe('Hello from Boostra');
  });

  it('reuses the thread, counts the message as unread and un-archives it for the recipient', async () => {
    const existing = conversationDoc({
      unreadCount: new Map([[USER, 2]]),
      archivedBy: [new Types.ObjectId(USER), new Types.ObjectId(ADMIN)],
    });
    const { service, conversationModel } = chatServiceWith(existing);

    await service.createSystemMessage({
      senderId: ADMIN,
      recipientId: USER,
      text: 'Second message',
    });

    expect(conversationModel.create).not.toHaveBeenCalled();
    expect(existing.unreadCount.get(USER)).toBe(3);
    expect(existing.lastMessage.text).toBe('Second message');
    // Only the recipient is un-archived; the admin's own choice is kept.
    expect(existing.archivedBy.map(String)).toEqual([ADMIN]);
    expect(existing.save).toHaveBeenCalledTimes(1);
  });

  it('is delivered even when the two users have blocked each other, and pushes', async () => {
    const { service, messageModel, notifications } = chatServiceWith(null);

    await service.createSystemMessage({
      senderId: ADMIN,
      recipientId: USER,
      text: 'Important notice',
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(messageModel.create).toHaveBeenCalledTimes(1);
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        users: USER,
        actor: ADMIN,
        body: 'Important notice',
        metadata: expect.objectContaining({ senderId: ADMIN }),
      }),
    );
  });

  it('tags a broadcast copy with its broadcast id', async () => {
    const { service, messageModel } = chatServiceWith(null);
    const broadcastId = new Types.ObjectId().toString();

    await service.createSystemMessage({
      senderId: ADMIN,
      recipientId: USER,
      text: 'To everyone',
      adminBroadcastId: broadcastId,
    });

    expect(String(messageModel.create.mock.calls[0][0].adminBroadcastId)).toBe(
      broadcastId,
    );
  });

  it('rejects empty text, bad ids and a message to oneself without writing anything', async () => {
    const { service, messageModel } = chatServiceWith(null);
    const send = (args: any) =>
      service.createSystemMessage({
        senderId: ADMIN,
        recipientId: USER,
        text: 'x',
        ...args,
      });

    await expect(send({ text: '   ' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(send({ recipientId: 'nope' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(send({ recipientId: ADMIN })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(messageModel.create).not.toHaveBeenCalled();
  });
});

describe('AdminMessageService.sendDirect', () => {
  function build(recipientExists: boolean) {
    const userModel = {
      findById: jest.fn(() => ({
        select: () => ({
          lean: () => Promise.resolve(recipientExists ? { _id: USER } : null),
        }),
      })),
    };
    const chat = {
      createSystemMessage: jest.fn().mockResolvedValue({
        message: { _id: 'm1', text: 'Hi' },
        conversationId: 'c1',
      }),
    };
    const gateway = { broadcastMessage: jest.fn() };

    return {
      service: new AdminMessageService(
        userModel as any,
        chat as any,
        gateway as any,
      ),
      chat,
      gateway,
    };
  }

  it('sends from the acting admin and updates open apps', async () => {
    const { service, chat, gateway } = build(true);

    const res = await service.sendDirect(ADMIN, USER, 'Hi');

    expect(chat.createSystemMessage).toHaveBeenCalledWith({
      senderId: ADMIN,
      recipientId: USER,
      text: 'Hi',
    });
    expect(gateway.broadcastMessage).toHaveBeenCalledWith(
      'c1',
      { _id: 'm1', text: 'Hi' },
      [USER, ADMIN],
    );
    expect(res).toEqual({
      success: true,
      conversationId: 'c1',
      message: { _id: 'm1', text: 'Hi' },
    });
  });

  it('refuses an unknown user and a message to oneself', async () => {
    const missing = build(false);
    await expect(
      missing.service.sendDirect(ADMIN, USER, 'Hi'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(missing.chat.createSystemMessage).not.toHaveBeenCalled();

    const self = build(true);
    await expect(
      self.service.sendDirect(ADMIN, ADMIN, 'Hi'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(self.chat.createSystemMessage).not.toHaveBeenCalled();
  });
});

describe('SendAdminMessageDto', () => {
  const errorsFor = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(SendAdminMessageDto, body))).map(
      (e) => e.property,
    );

  it('accepts a valid body and trims the text', async () => {
    const dto = plainToInstance(SendAdminMessageDto, {
      userId: USER,
      text: '  hello  ',
    });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.text).toBe('hello');
  });

  it('rejects a bad id, blank text and text over the limit', async () => {
    expect(await errorsFor({ userId: 'abc', text: 'hi' })).toEqual(['userId']);
    expect(await errorsFor({ userId: USER, text: '    ' })).toEqual(['text']);
    expect(await errorsFor({ userId: USER, text: 'a'.repeat(2001) })).toEqual([
      'text',
    ]);
    expect(await errorsFor({ userId: USER, text: 'a'.repeat(2000) })).toEqual(
      [],
    );
  });
});

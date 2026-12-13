import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Types } from 'mongoose';

import { UploadType } from '../upload/dto';
import { UploadService } from '../upload/upload.service';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import {
  VOICE_NOTE_FALLBACK_TEXT,
  VOICE_NOTE_PREVIEW_TEXT,
  VoiceNoteException,
} from './voice-note.constants';
import { openPrivacy } from '../../common/services/privacy.service.stub';

const SENDER = new Types.ObjectId().toString();
const RECIPIENT = new Types.ObjectId().toString();
const CONVERSATION = new Types.ObjectId().toString();
const KEY = `chat/${SENDER}/1700000000000-abc.m4a`;

function build(opts: { head?: any; blocked?: boolean } = {}) {
  const conversation = {
    _id: CONVERSATION,
    unreadCount: new Map<string, number>(),
    lastMessage: undefined as any,
    markModified: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
  };

  const stored: any[] = [];
  const messageModel = {
    create: jest.fn((doc: any) => {
      const row = {
        ...doc,
        type: doc.type ?? 'text',
        _id: new Types.ObjectId(),
        createdAt: new Date('2026-12-13T10:00:00.000Z'),
        toObject() {
          const { toObject, ...rest } = this as any;
          return { ...rest };
        },
      };
      stored.push(row);
      return Promise.resolve(row);
    }),
    findById: jest.fn(() => ({
      populate: () => ({ exec: () => Promise.resolve(null) }),
    })),
  };

  const userModel = {
    findOne: jest.fn(() => ({
      select: () => ({
        lean: () => Promise.resolve(opts.blocked ? { _id: SENDER } : null),
      }),
    })),
    findById: jest.fn(() => ({
      select: () => ({ lean: () => Promise.resolve({ username: 'sam' }) }),
    })),
  };

  const upload = {
    MAX_AUDIO_UPLOAD_SIZE: 2 * 1024 * 1024,
    headObject: jest
      .fn()
      .mockResolvedValue(
        opts.head === undefined
          ? { size: 48_000, contentType: 'audio/mp4' }
          : opts.head,
      ),
    generateDownloadUrl: jest.fn((key: string) =>
      Promise.resolve({ url: `https://signed.test/${key}?X-Amz-Signature=x` }),
    ),
  };

  const notifications = { notify: jest.fn().mockResolvedValue([]) };

  const service = new ChatService(
    { findById: jest.fn().mockResolvedValue(conversation) } as any,
    messageModel as any,
    userModel as any,
    upload as any,
    { toUrl: (v: string) => v } as any,
    notifications as any,
    { isViewing: () => false } as any,
    openPrivacy() as any,
  );

  const send = (audio: any, text = '', image?: string) =>
    service.createMessage(SENDER, RECIPIENT, CONVERSATION, text, image, {
      audio,
    });

  return { service, send, stored, conversation, upload, notifications };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('voice notes: sending', () => {
  it('stores a voice message with fallback text for older apps and a playable url', async () => {
    const { send, stored, upload } = build();

    const message = await send({
      key: KEY,
      durationMs: 4200.6,
      waveform: [0.2, 1.7, -3, 'x', 0.5],
    });

    expect(stored).toHaveLength(1);
    expect(stored[0].type).toBe('voice');
    // What a 1.0.4 app renders in place of the recording.
    expect(stored[0].text).toBe(VOICE_NOTE_FALLBACK_TEXT);
    expect(stored[0].image).toBe('');
    expect(stored[0].audio).toEqual({
      key: KEY,
      durationMs: 4201,
      // Size and type come from S3, not from the request.
      mimeType: 'audio/mp4',
      sizeBytes: 48_000,
      waveform: [0.2, 1, 0, 0, 0.5],
    });

    expect(upload.headObject).toHaveBeenCalledWith(KEY);
    expect(message.audio.url).toBe(
      `https://signed.test/${KEY}?X-Amz-Signature=x`,
    );
    // The key is stored; the URL is only ever issued on the way out.
    expect(stored[0].audio.url).toBeUndefined();
  });

  it('shows a short preview in the chat list and the push, not the fallback sentence', async () => {
    const { send, conversation, notifications } = build();

    await send({ key: KEY, durationMs: 3000 });
    await flush();

    expect(conversation.lastMessage.text).toBe(VOICE_NOTE_PREVIEW_TEXT);
    expect(conversation.unreadCount.get(RECIPIENT)).toBe(1);
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: VOICE_NOTE_PREVIEW_TEXT }),
    );
  });

  it('ignores text and image sent alongside a voice note', async () => {
    const { send, stored } = build();

    await send({ key: KEY, durationMs: 3000 }, 'sneaky', 'https://x/y.jpg');

    expect(stored[0].text).toBe(VOICE_NOTE_FALLBACK_TEXT);
    expect(stored[0].image).toBe('');
  });

  it('caps a slightly long recording and rejects one far over the limit', async () => {
    const { send, stored } = build();

    await send({ key: KEY, durationMs: 121_500 });
    expect(stored[0].audio.durationMs).toBe(120_000);

    await expect(send({ key: KEY, durationMs: 500_000 })).rejects.toMatchObject(
      { code: 'VOICE_INVALID' },
    );
    expect(stored).toHaveLength(1);
  });

  it.each([
    [
      'another user’s upload',
      { key: `chat/${RECIPIENT}/a.m4a`, durationMs: 1000 },
    ],
    [
      'a key outside chat/',
      { key: `videos/${SENDER}/a.mp4`, durationMs: 1000 },
    ],
    ['a path escape', { key: `chat/${SENDER}/../x/a.m4a`, durationMs: 1000 }],
    ['a missing key', { durationMs: 1000 }],
    ['a zero duration', { key: KEY, durationMs: 0 }],
    ['a non-numeric duration', { key: KEY, durationMs: 'abc' }],
  ])('rejects %s without writing a message', async (_label, audio) => {
    const { send, stored, upload } = build();

    await expect(send(audio)).rejects.toBeInstanceOf(VoiceNoteException);
    await expect(send(audio)).rejects.toMatchObject({ code: 'VOICE_INVALID' });
    expect(stored).toHaveLength(0);
    // Rejected before S3 is asked about a key the sender does not own.
    expect(upload.headObject).not.toHaveBeenCalled();
  });

  it.each([
    ['an object that does not exist', null],
    ['an empty object', { size: 0, contentType: 'audio/mp4' }],
    [
      'an oversized object',
      { size: 3 * 1024 * 1024, contentType: 'audio/mp4' },
    ],
    ['an object that is not audio', { size: 1000, contentType: 'image/jpeg' }],
  ])('rejects %s', async (_label, head) => {
    const { send, stored } = build({ head });

    await expect(send({ key: KEY, durationMs: 1000 })).rejects.toMatchObject({
      code: 'VOICE_INVALID',
    });
    expect(stored).toHaveLength(0);
  });

  it('still honours a block, with no voice code on the error', async () => {
    const { send, stored } = build({ blocked: true });

    const err = await send({ key: KEY, durationMs: 1000 }).catch((e) => e);

    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.code).toBeUndefined();
    expect(stored).toHaveLength(0);
  });

  it('leaves ordinary text and photo messages exactly as they were', async () => {
    const { service, stored, conversation, upload } = build();

    const message = await service.createMessage(
      SENDER,
      RECIPIENT,
      CONVERSATION,
      'hi there',
    );

    expect(stored[0].type).toBe('text');
    expect(stored[0].audio).toBeUndefined();
    expect(message.audio).toBeUndefined();
    expect(conversation.lastMessage.text).toBe('hi there');
    expect(upload.headObject).not.toHaveBeenCalled();

    await service.createMessage(SENDER, RECIPIENT, CONVERSATION, '', 'p.jpg');
    expect(conversation.lastMessage.text).toBe('📷 Photo');
  });
});

describe('voice notes: editing', () => {
  const editService = (message: any) =>
    new ChatService(
      {} as any,
      {
        findById: jest.fn(() => ({
          ...message,
          populate: () => ({ lean: () => Promise.resolve(message) }),
          then: (res: any) => Promise.resolve(message).then(res),
        })),
      } as any,
      {
        findOne: () => ({
          select: () => ({ lean: () => Promise.resolve(null) }),
        }),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      openPrivacy() as any,
    );

  const messageOf = (type?: string) => ({
    _id: new Types.ObjectId(),
    type,
    sender: SENDER,
    recipient: RECIPIENT,
    text: 'original',
    save: jest.fn().mockResolvedValue(undefined),
  });

  it.each(['voice', 'call'])('refuses to edit a %s message', async (type) => {
    const message = messageOf(type);

    await expect(
      editService(message).editMessage(String(message._id), SENDER, 'changed'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(message.text).toBe('original');
    expect(message.save).not.toHaveBeenCalled();
  });

  it.each(['text', undefined])(
    'still edits a text message (type %s)',
    async (type) => {
      const message = messageOf(type);

      await editService(message).editMessage(
        String(message._id),
        SENDER,
        ' new ',
      );

      expect(message.text).toBe('new');
      expect(message.save).toHaveBeenCalled();
    },
  );
});

describe('voice notes: socket', () => {
  function gatewayWith(createMessage: jest.Mock) {
    const gateway = new ChatGateway(
      { createMessage } as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const emit = jest.fn();
    gateway.server = { to: () => ({ emit }) } as any;
    const client = { data: { userId: SENDER }, emit: jest.fn() } as any;
    return { gateway, client, emit };
  }

  const base = {
    conversationId: CONVERSATION,
    recipientId: RECIPIENT,
    text: '',
  };

  it('passes audio through, and sends nothing extra for an older client', async () => {
    const createMessage = jest.fn().mockResolvedValue({ _id: 'm' });
    const { gateway, client, emit } = gatewayWith(createMessage);

    await gateway.handleSendMessage(client, {
      ...base,
      audio: { key: KEY, durationMs: 1000 },
    });
    expect(createMessage.mock.calls[0][5]).toEqual({
      audio: { key: KEY, durationMs: 1000 },
    });
    expect(emit).toHaveBeenCalledWith('newMessage', { _id: 'm' });

    // A 1.0.4 client: the call is identical to what it was before.
    await gateway.handleSendMessage(client, { ...base, text: 'hi' });
    expect(createMessage.mock.calls[1]).toEqual([
      SENDER,
      RECIPIENT,
      CONVERSATION,
      'hi',
      undefined,
      undefined,
    ]);
  });

  it('reports a voice rejection with a code, and a block without one', async () => {
    const voice = gatewayWith(
      jest
        .fn()
        .mockRejectedValue(
          new VoiceNoteException('VOICE_INVALID' as any, 'Could not be sent.'),
        ),
    );
    await voice.gateway.handleSendMessage(voice.client, base);
    expect(voice.client.emit).toHaveBeenCalledWith('messageError', {
      conversationId: CONVERSATION,
      message: 'Could not be sent.',
      code: 'VOICE_INVALID',
    });

    const blocked = gatewayWith(
      jest.fn().mockRejectedValue(new ForbiddenException('Blocked.')),
    );
    await blocked.gateway.handleSendMessage(blocked.client, base);
    // Exactly the payload older apps already receive.
    expect(blocked.client.emit).toHaveBeenCalledWith('messageError', {
      conversationId: CONVERSATION,
      message: 'Blocked.',
    });
  });
});

describe('voice notes: upload', () => {
  function uploadService() {
    const config = {
      get: (k: string) =>
        ({
          AWS_ACCESS_KEY_ID: 'AKIATEST',
          AWS_SECRET_ACCESS_KEY: 'secret',
          AWS_S3_BUCKET: 'bucket',
          AWS_REGION: 'us-east-1',
        })[k],
    };
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const service = new UploadService(config as any);
    const send = jest.fn().mockResolvedValue({});
    (service as any).s3Client = { send };
    return { service, send, log };
  }

  const file = (over: Partial<Express.Multer.File> = {}) =>
    ({
      originalname: 'recording.exe',
      mimetype: 'audio/x-m4a',
      size: 50_000,
      buffer: Buffer.alloc(50_000),
      ...over,
    }) as Express.Multer.File;

  afterEach(() => jest.restoreAllMocks());

  it('stores under the sender’s chat prefix as .m4a with one content type', async () => {
    const { service, send } = uploadService();

    const { key } = await service.uploadFile(
      SENDER,
      UploadType.CHAT_AUDIO,
      file(),
    );

    // The extension is fixed, not taken from the client's file name.
    expect(key).toMatch(new RegExp(`^chat/${SENDER}/\\d+-[0-9a-f-]+\\.m4a$`));
    const input = send.mock.calls[0][0].input;
    expect(input.Key).toBe(key);
    expect(input.ContentType).toBe('audio/mp4');
  });

  it('rejects audio over 2MB before touching S3', async () => {
    const { service, send } = uploadService();

    await expect(
      service.uploadFile(
        SENDER,
        UploadType.CHAT_AUDIO,
        file({ size: 2 * 1024 * 1024 + 1 }),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves image uploads as they were', async () => {
    const { service, send } = uploadService();

    const { key } = await service.uploadFile(
      SENDER,
      UploadType.CHAT_IMAGE,
      file({ originalname: 'p.JPG', mimetype: 'image/jpeg' }),
    );

    expect(key).toMatch(new RegExp(`^chat/${SENDER}/.+\\.jpg$`));
    expect(send.mock.calls[0][0].input.ContentType).toBe('image/jpeg');
  });
});

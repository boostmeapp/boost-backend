import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Types } from 'mongoose';

import {
  BroadcastAudience,
  BroadcastStatus,
} from '../../database/schemas/admin/admin-broadcast.schema';
import { AdminBroadcastService } from './admin-broadcast.service';
import { AdminBroadcastProcessor } from './admin-broadcast.processor';
import { SendAdminBroadcastDto } from './dto/send-admin-broadcast.dto';

/* ---------------------------------------------------------------------- */
/*  In-memory stand-ins. They apply the filters the service really sends,  */
/*  so the tests exercise its queries rather than canned answers.          */
/* ---------------------------------------------------------------------- */

interface FakeUser {
  _id: Types.ObjectId;
  role?: string;
  isBanned?: boolean;
  isActive?: boolean;
  createdAt: Date;
}

const LONG_AGO = new Date('2026-01-01T00:00:00.000Z');

function makeUsers(count: number, extra: Partial<FakeUser> = {}): FakeUser[] {
  return Array.from({ length: count }, () => ({
    _id: new Types.ObjectId(),
    createdAt: LONG_AGO,
    ...extra,
  }));
}

function matchesUser(user: FakeUser, filter: Record<string, any>): boolean {
  const id = filter._id ?? {};
  if (id.$ne && user._id.equals(id.$ne)) return false;
  if (id.$gt && !(user._id.toString() > id.$gt.toString())) return false;
  if (filter.isBanned?.$ne === true && user.isBanned) return false;
  if (filter.isActive?.$ne === false && user.isActive === false) return false;
  if (filter.role && user.role !== filter.role) return false;
  if (filter.createdAt?.$lte && user.createdAt > filter.createdAt.$lte) {
    return false;
  }
  return true;
}

function userModelOf(users: FakeUser[]) {
  return {
    countDocuments: jest.fn((filter: any) =>
      Promise.resolve(users.filter((u) => matchesUser(u, filter)).length),
    ),
    find: jest.fn((filter: any) => {
      let rows = users
        .filter((u) => matchesUser(u, filter))
        .sort((a, b) => (a._id.toString() < b._id.toString() ? -1 : 1));
      const chain = {
        sort: () => chain,
        limit: (n: number) => {
          rows = rows.slice(0, n);
          return chain;
        },
        select: () => chain,
        lean: () => Promise.resolve(rows.map((u) => ({ _id: u._id }))),
      };
      return chain;
    }),
  };
}

/** A broadcast collection holding at most a handful of documents. */
function broadcastModelOf(docs: any[] = []) {
  const matches = (doc: any, filter: any) => {
    if (filter._id && String(doc._id) !== String(filter._id)) return false;
    if (filter.status?.$in && !filter.status.$in.includes(doc.status)) {
      return false;
    }
    if (typeof filter.status === 'string' && doc.status !== filter.status) {
      return false;
    }
    return true;
  };

  const apply = (doc: any, update: any) => {
    Object.assign(doc, update.$set ?? {});
    for (const [key, by] of Object.entries(update.$inc ?? {})) {
      doc[key] = (doc[key] || 0) + (by as number);
    }
  };

  // Mongoose queries are both awaitable and chainable with .lean().
  const query = (value: any) => ({
    lean: () => Promise.resolve(value ? { ...value } : null),
    select: () => query(value),
    then: (resolve: any, reject: any) =>
      Promise.resolve(value ? { ...value } : null).then(resolve, reject),
  });

  return {
    docs,
    findOne: jest.fn((filter: any) =>
      query(docs.find((d) => matches(d, filter))),
    ),
    findById: jest.fn((id: any) =>
      query(docs.find((d) => String(d._id) === String(id))),
    ),
    findOneAndUpdate: jest.fn((filter: any, update: any) => {
      const doc = docs.find((d) => matches(d, filter));
      if (doc) apply(doc, update);
      return query(doc);
    }),
    updateOne: jest.fn((filter: any, update: any) => {
      const doc = docs.find((d) => matches(d, filter));
      if (doc) apply(doc, update);
      return Promise.resolve({ modifiedCount: doc ? 1 : 0 });
    }),
    create: jest.fn((data: any) => {
      const doc = {
        _id: new Types.ObjectId(),
        sentCount: 0,
        failedCount: 0,
        createdAt: new Date(),
        ...data,
        toObject() {
          return { ...this };
        },
      };
      docs.push(doc);
      return Promise.resolve(doc);
    }),
  };
}

function build(opts: {
  users: FakeUser[];
  broadcasts?: any[];
  lockFree?: boolean;
  onDeliver?: (recipientId: string) => void;
}) {
  const broadcastModel = broadcastModelOf(opts.broadcasts ?? []);
  const userModel = userModelOf(opts.users);
  const queue = { add: jest.fn().mockResolvedValue({}) };
  const redis = {
    setIfAbsent: jest.fn().mockResolvedValue(opts.lockFree ?? true),
    delValue: jest.fn().mockResolvedValue(1),
  };

  const delivered: string[] = [];
  const chat = {
    createSystemMessage: jest.fn((args: any) => {
      opts.onDeliver?.(args.recipientId);
      delivered.push(args.recipientId);
      return Promise.resolve({
        message: { _id: new Types.ObjectId(), text: args.text },
        conversationId: `conv_${args.recipientId}`,
      });
    }),
  };
  const gateway = { broadcastMessage: jest.fn() };

  const service = new AdminBroadcastService(
    broadcastModel as any,
    userModel as any,
    queue as any,
    chat as any,
    gateway as any,
    redis as any,
  );
  service.pagePauseMs = 0;

  return { service, broadcastModel, queue, redis, chat, gateway, delivered };
}

const ADMIN: FakeUser = {
  _id: new Types.ObjectId(),
  role: 'admin',
  createdAt: LONG_AGO,
};

function queuedBroadcast(overrides: Record<string, any> = {}) {
  return {
    _id: new Types.ObjectId(),
    text: 'Hello everyone',
    audience: BroadcastAudience.All,
    sentBy: ADMIN._id,
    status: BroadcastStatus.Queued,
    totalRecipients: 0,
    sentCount: 0,
    failedCount: 0,
    createdAt: new Date('2026-12-13T10:00:00.000Z'),
    ...overrides,
  };
}

/* ---------------------------------------------------------------------- */

describe('AdminBroadcastService.deliver', () => {
  it('reaches every eligible user exactly once across several pages', async () => {
    const regular = makeUsers(450);
    const banned = makeUsers(3, { isBanned: true });
    const inactive = makeUsers(2, { isActive: false });
    // Signed up after the broadcast was sent: not part of its audience.
    const late = makeUsers(4, {
      createdAt: new Date('2026-12-13T11:00:00.000Z'),
    });
    const broadcast = queuedBroadcast();

    const { service, delivered, chat, gateway } = build({
      users: [ADMIN, ...regular, ...banned, ...inactive, ...late],
      broadcasts: [broadcast],
    });

    await service.deliver(broadcast._id.toString());

    expect(delivered).toHaveLength(450);
    expect(new Set(delivered).size).toBe(450);
    expect(new Set(delivered)).toEqual(
      new Set(regular.map((u) => u._id.toString())),
    );

    expect(broadcast.status).toBe(BroadcastStatus.Completed);
    expect(broadcast.sentCount).toBe(450);
    expect(broadcast.failedCount).toBe(0);
    expect((broadcast as any).startedAt).toBeInstanceOf(Date);
    expect((broadcast as any).finishedAt).toBeInstanceOf(Date);

    // Every copy is sent from the admin and tagged with the broadcast.
    expect(chat.createSystemMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        senderId: ADMIN._id.toString(),
        text: 'Hello everyone',
        adminBroadcastId: broadcast._id.toString(),
      }),
    );
    // The recipient's app is refreshed; the admin's is not, once per user.
    for (const call of gateway.broadcastMessage.mock.calls) {
      expect(call[2]).not.toContain(ADMIN._id.toString());
    }
  });

  it('sends only to admins for the admins audience', async () => {
    const otherAdmins = makeUsers(2, { role: 'admin' });
    const broadcast = queuedBroadcast({ audience: BroadcastAudience.Admins });

    const { service, delivered } = build({
      users: [ADMIN, ...otherAdmins, ...makeUsers(20)],
      broadcasts: [broadcast],
    });

    await service.deliver(broadcast._id.toString());

    expect(new Set(delivered)).toEqual(
      new Set(otherAdmins.map((u) => u._id.toString())),
    );
    expect(broadcast.sentCount).toBe(2);
  });

  it('resumes after an interruption without messaging anyone twice', async () => {
    const users = makeUsers(450).sort((a, b) =>
      a._id.toString() < b._id.toString() ? -1 : 1,
    );
    // The first page was saved; the server died 50 users into the second,
    // before that page's progress was written.
    const alreadyHaveIt = new Set(
      users.slice(200, 250).map((u) => u._id.toString()),
    );
    const broadcast = queuedBroadcast({
      status: BroadcastStatus.Sending,
      startedAt: new Date(),
      lastUserId: users[199]._id,
      sentCount: 200,
    });

    const { service, delivered, chat } = build({
      users: [ADMIN, ...users],
      broadcasts: [broadcast],
    });
    chat.createSystemMessage.mockImplementation((args: any) => {
      // What the unique index does for a user who already has their copy.
      if (alreadyHaveIt.has(args.recipientId)) {
        return Promise.reject(
          Object.assign(new Error('E11000'), { code: 11000 }),
        );
      }
      delivered.push(args.recipientId);
      return Promise.resolve({ message: {}, conversationId: 'c' });
    });

    await service.deliver(broadcast._id.toString());

    // Nobody from the first page is touched again.
    const firstPage = new Set(users.slice(0, 200).map((u) => u._id.toString()));
    const attempted = chat.createSystemMessage.mock.calls.map(
      (c: any[]) => c[0].recipientId,
    );
    expect(attempted.some((id: string) => firstPage.has(id))).toBe(false);

    // The 200 who were still waiting get it; the 50 duplicates do not again.
    expect(delivered).toHaveLength(200);
    expect(broadcast.status).toBe(BroadcastStatus.Completed);
    expect(broadcast.sentCount).toBe(450);
    expect(broadcast.failedCount).toBe(0);
  });

  it('stops at the end of the page when cancelled part-way', async () => {
    const broadcast = queuedBroadcast();
    let seen = 0;

    const { service, delivered } = build({
      users: [ADMIN, ...makeUsers(450)],
      broadcasts: [broadcast],
      onDeliver: () => {
        seen += 1;
        if (seen === 10) broadcast.status = BroadcastStatus.Cancelled;
      },
    });

    await service.deliver(broadcast._id.toString());

    expect(delivered).toHaveLength(200);
    expect(broadcast.status).toBe(BroadcastStatus.Cancelled);
  });

  it('carries on past a recipient that fails and counts the failure', async () => {
    const users = makeUsers(5);
    const broken = users[2]._id.toString();
    const broadcast = queuedBroadcast();

    const { service, delivered } = build({
      users: [ADMIN, ...users],
      broadcasts: [broadcast],
      onDeliver: (id) => {
        if (id === broken) throw new Error('mongo hiccup');
      },
    });

    await service.deliver(broadcast._id.toString());

    expect(delivered).toHaveLength(4);
    expect(broadcast.sentCount).toBe(4);
    expect(broadcast.failedCount).toBe(1);
    expect(broadcast.status).toBe(BroadcastStatus.Completed);
  });

  it('does nothing for a broadcast that was cancelled or already finished', async () => {
    for (const status of [
      BroadcastStatus.Cancelled,
      BroadcastStatus.Completed,
      BroadcastStatus.Failed,
    ]) {
      const broadcast = queuedBroadcast({ status });
      const { service, delivered } = build({
        users: [ADMIN, ...makeUsers(5)],
        broadcasts: [broadcast],
      });

      await service.deliver(broadcast._id.toString());

      expect(delivered).toHaveLength(0);
      expect(broadcast.status).toBe(status);
    }
  });
});

describe('AdminBroadcastService.create', () => {
  const adminId = ADMIN._id.toString();

  it('records the broadcast, queues one job and releases the lock', async () => {
    const { service, queue, redis, broadcastModel } = build({
      users: [ADMIN, ...makeUsers(7), ...makeUsers(1, { isBanned: true })],
    });

    const broadcast = await service.create(
      adminId,
      'Hi all',
      BroadcastAudience.All,
    );

    expect(broadcast.totalRecipients).toBe(7);
    expect(broadcast.status).toBe(BroadcastStatus.Queued);
    expect(String(broadcast.sentBy)).toBe(adminId);
    expect(broadcastModel.docs).toHaveLength(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][1]).toEqual({
      broadcastId: broadcast._id.toString(),
    });
    expect(redis.delValue).toHaveBeenCalledTimes(1);
  });

  it('refuses a second broadcast while one is queued or sending', async () => {
    for (const status of [BroadcastStatus.Queued, BroadcastStatus.Sending]) {
      const { service, queue, redis } = build({
        users: [ADMIN, ...makeUsers(3)],
        broadcasts: [queuedBroadcast({ status })],
      });

      await expect(
        service.create(adminId, 'Again', BroadcastAudience.All),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(queue.add).not.toHaveBeenCalled();
      expect(redis.delValue).toHaveBeenCalledTimes(1);
    }
  });

  it('refuses when another request is creating one at the same moment', async () => {
    const { service, queue, broadcastModel, redis } = build({
      users: [ADMIN, ...makeUsers(3)],
      lockFree: false,
    });

    await expect(
      service.create(adminId, 'Double tap', BroadcastAudience.All),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(broadcastModel.docs).toHaveLength(0);
    expect(queue.add).not.toHaveBeenCalled();
    // The lock belongs to the other request; it must not be released here.
    expect(redis.delValue).not.toHaveBeenCalled();
  });

  it('refuses a broadcast with nobody to receive it', async () => {
    const { service, queue } = build({ users: [ADMIN] });

    await expect(
      service.create(adminId, 'Anyone?', BroadcastAudience.Admins),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('marks the broadcast failed if it cannot be queued, so it does not block the next', async () => {
    const { service, queue, broadcastModel } = build({
      users: [ADMIN, ...makeUsers(3)],
    });
    queue.add.mockRejectedValueOnce(new Error('redis down'));

    await expect(
      service.create(adminId, 'Hi', BroadcastAudience.All),
    ).rejects.toThrow('redis down');
    expect(broadcastModel.docs[0].status).toBe(BroadcastStatus.Failed);
  });

  it('counts recipients for a dry run without creating anything', async () => {
    const { service, broadcastModel, queue } = build({
      users: [ADMIN, ...makeUsers(12), ...makeUsers(2, { role: 'admin' })],
    });

    expect(await service.countRecipients(BroadcastAudience.All, adminId)).toBe(
      14,
    );
    expect(
      await service.countRecipients(BroadcastAudience.Admins, adminId),
    ).toBe(2);
    expect(broadcastModel.docs).toHaveLength(0);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('AdminBroadcastService.cancel', () => {
  it('cancels a running broadcast', async () => {
    const broadcast = queuedBroadcast({ status: BroadcastStatus.Sending });
    const { service } = build({ users: [], broadcasts: [broadcast] });

    const res = await service.cancel(broadcast._id.toString());

    expect(res.status).toBe(BroadcastStatus.Cancelled);
    expect(broadcast.status).toBe(BroadcastStatus.Cancelled);
  });

  it('rejects a finished broadcast and an unknown id', async () => {
    const done = queuedBroadcast({ status: BroadcastStatus.Completed });
    const { service } = build({ users: [], broadcasts: [done] });

    await expect(service.cancel(done._id.toString())).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(
      service.cancel(new Types.ObjectId().toString()),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.cancel('not-an-id')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(done.status).toBe(BroadcastStatus.Completed);
  });
});

describe('AdminBroadcastProcessor', () => {
  const job = (attemptsMade: number) =>
    ({
      data: { broadcastId: 'b1' },
      opts: { attempts: 5 },
      attemptsMade,
    }) as any;

  it('marks the broadcast failed only after the last retry', async () => {
    const broadcasts = {
      deliver: jest.fn(),
      markFailed: jest.fn().mockResolvedValue(undefined),
    };
    const processor = new AdminBroadcastProcessor(broadcasts as any);

    await processor.onFailed(job(2), new Error('boom'));
    expect(broadcasts.markFailed).not.toHaveBeenCalled();

    await processor.onFailed(job(5), new Error('boom'));
    expect(broadcasts.markFailed).toHaveBeenCalledWith('b1', 'boom');
  });
});

describe('SendAdminBroadcastDto', () => {
  const errorsFor = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(SendAdminBroadcastDto, body))).map(
      (e) => e.property,
    );

  it('validates text, audience and dryRun', async () => {
    expect(await errorsFor({ text: 'hi', audience: 'all' })).toEqual([]);
    expect(
      await errorsFor({ text: 'hi', audience: 'admins', dryRun: true }),
    ).toEqual([]);
    expect(await errorsFor({ text: '   ', audience: 'all' })).toEqual(['text']);
    expect(await errorsFor({ text: 'hi', audience: 'everyone' })).toEqual([
      'audience',
    ]);
    expect(await errorsFor({ text: 'hi' })).toEqual(['audience']);
    expect(
      await errorsFor({ text: 'a'.repeat(2001), audience: 'all' }),
    ).toEqual(['text']);
  });
});

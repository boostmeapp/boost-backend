import { Types } from 'mongoose';
import { PrivacyService } from './privacy.service';

const id = () => new Types.ObjectId().toString();
const lean = (value: any) => ({ select: () => ({ lean: async () => value }) });

function setup(opts: {
  users?: Record<string, any>;
  follows?: Array<[string, string]>;
  requests?: string[];
  liveCampaign?: boolean;
  boostedVideo?: boolean;
} = {}) {
  const users = opts.users ?? {};
  const follows = [...(opts.follows ?? [])];

  const flat = (v: any): string[] =>
    (v?.$in ?? [v]).map((x: any) => String(x));

  const userModel = {
    findById: jest.fn((userId: any) => lean(users[String(userId)] ?? null)),
    updateOne: jest.fn(async (..._args: any[]) => ({})),
    bulkWrite: jest.fn(async () => ({})),
  };
  const followModel = {
    exists: jest.fn(async (q: any) =>
      follows.some(
        ([a, b]) => flat(q.follower).includes(a) && flat(q.following).includes(b),
      )
        ? { _id: 1 }
        : null,
    ),
    find: jest.fn((q: any) =>
      lean(
        follows
          .filter(([a]) => flat(q.follower).includes(a))
          .map(([, b]) => ({ following: b })),
      ),
    ),
    create: jest.fn(async (doc: any) => {
      const pair: [string, string] = [String(doc.follower), String(doc.following)];
      if (follows.some(([a, b]) => a === pair[0] && b === pair[1])) {
        throw { code: 11000 };
      }
      follows.push(pair);
    }),
  };
  const requestModel = {
    find: jest.fn(() =>
      lean((opts.requests ?? []).map((requester) => ({ requester }))),
    ),
    deleteMany: jest.fn(async () => ({})),
  };
  const videoModel = {
    updateMany: jest.fn(async (..._args: any[]) => ({})),
    exists: jest.fn(async () => (opts.boostedVideo ? { _id: 1 } : null)),
  };
  const campaignModel = {
    exists: jest.fn(async () => (opts.liveCampaign ? { _id: 1 } : null)),
  };

  const service = new PrivacyService(
    userModel as any,
    followModel as any,
    requestModel as any,
    videoModel as any,
    campaignModel as any,
  );
  return { service, userModel, followModel, requestModel, videoModel, follows };
}

describe('PrivacyService.canViewContent', () => {
  it('lets everyone, including guests, see a public account', async () => {
    const owner = id();
    const h = setup({ users: { [owner]: { isPrivate: false } } });
    expect(await h.service.canViewContent(undefined, owner)).toBe(true);
    expect(await h.service.canViewContent(id(), owner)).toBe(true);
  });

  it('treats an account from before the feature (no value) as public', async () => {
    const owner = id();
    const h = setup({ users: { [owner]: {} } });
    expect(await h.service.canViewContent(undefined, owner)).toBe(true);
  });

  it('hides a private account from guests and non-followers', async () => {
    const owner = id();
    const stranger = id();
    const h = setup({
      users: { [owner]: { isPrivate: true }, [stranger]: { role: 'user' } },
    });
    expect(await h.service.canViewContent(undefined, owner)).toBe(false);
    expect(await h.service.canViewContent(stranger, owner)).toBe(false);
  });

  it('shows a private account to itself and to an approved follower', async () => {
    const owner = id();
    const follower = id();
    const h = setup({
      users: { [owner]: { isPrivate: true } },
      follows: [[follower, owner]],
    });
    expect(await h.service.canViewContent(owner, owner)).toBe(true);
    expect(await h.service.canViewContent(follower, owner)).toBe(true);
  });

  it('does not count the owner following the viewer as access', async () => {
    const owner = id();
    const viewer = id();
    const h = setup({
      users: { [owner]: { isPrivate: true }, [viewer]: { role: 'user' } },
      follows: [[owner, viewer]],
    });
    expect(await h.service.canViewContent(viewer, owner)).toBe(false);
  });

  it('cuts off a follower the owner has blocked', async () => {
    const owner = id();
    const follower = id();
    const h = setup({
      users: {
        [owner]: { isPrivate: true, blockedUsers: [new Types.ObjectId(follower)] },
      },
      follows: [[follower, owner]],
    });
    expect(await h.service.canViewContent(follower, owner)).toBe(false);
  });

  it('lets an admin open a private account for moderation', async () => {
    const owner = id();
    const admin = id();
    const h = setup({
      users: { [owner]: { isPrivate: true }, [admin]: { role: 'admin' } },
    });
    expect(await h.service.canViewContent(admin, owner)).toBe(true);
  });
});

describe('PrivacyService.canViewPost', () => {
  it('answers for a public post without any lookup', async () => {
    const h = setup();
    expect(await h.service.canViewPost(undefined, { user: id() })).toBe(true);
    expect(
      await h.service.canViewPost(undefined, { user: id(), audience: 'public' }),
    ).toBe(true);
    expect(h.userModel.findById).not.toHaveBeenCalled();
  });

  it('checks the owner for a followers-only post, populated or not', async () => {
    const owner = id();
    const h = setup({ users: { [owner]: { isPrivate: true } } });
    const post = { audience: 'followers' };
    expect(await h.service.canViewPost(undefined, { ...post, user: owner })).toBe(false);
    expect(
      await h.service.canViewPost(owner, { ...post, user: { _id: owner } }),
    ).toBe(true);
  });
});

describe('PrivacyService.audienceFilter', () => {
  it('gives a guest public posts only', async () => {
    const h = setup();
    expect(await h.service.audienceFilter()).toEqual({
      audience: { $ne: 'followers' },
    });
  });

  it('adds the viewer and the people they follow for a signed-in viewer', async () => {
    const viewer = id();
    const followed = id();
    const h = setup({ follows: [[viewer, followed]] });
    const filter = await h.service.audienceFilter(viewer);

    expect(filter.$or[0]).toEqual({ audience: { $ne: 'followers' } });
    expect(filter.$or[1].user.$in.map(String).sort()).toEqual(
      [viewer, followed].sort(),
    );
  });
});

describe('PrivacyService.setAccountPrivacy', () => {
  it('going private moves every post to followers-only', async () => {
    const owner = id();
    const h = setup({ users: { [owner]: { isPrivate: false } } });
    const result = await h.service.setAccountPrivacy(owner, true);

    expect(result).toEqual({ isPrivate: true, approvedRequests: 0 });
    expect(h.userModel.updateOne.mock.calls[0][1]).toEqual({
      $set: { isPrivate: true },
    });
    expect(h.videoModel.updateMany.mock.calls[0][1]).toEqual({
      $set: { audience: 'followers' },
    });
    expect(h.requestModel.deleteMany).not.toHaveBeenCalled();
  });

  it('refuses to go private while a boost is running', async () => {
    const owner = id();
    for (const live of [{ liveCampaign: true }, { boostedVideo: true }]) {
      const h = setup({ users: { [owner]: {} }, ...live });
      await expect(h.service.setAccountPrivacy(owner, true)).rejects.toMatchObject({
        response: { code: 'ACTIVE_CAMPAIGN_EXISTS' },
      });
      expect(h.userModel.updateOne).not.toHaveBeenCalled();
    }
  });

  it('going public reopens the posts and approves every waiting request', async () => {
    const owner = id();
    const [a, b] = [id(), id()];
    const h = setup({
      users: { [owner]: { isPrivate: true } },
      requests: [a, b],
      // `a` somehow already follows: must not be counted a second time.
      follows: [[a, owner]],
    });
    const result = await h.service.setAccountPrivacy(owner, false);

    expect(result).toEqual({ isPrivate: false, approvedRequests: 1 });
    expect(h.videoModel.updateMany.mock.calls[0][1]).toEqual({
      $set: { audience: 'public' },
    });
    expect(h.follows).toContainEqual([b, owner]);
    expect(h.userModel.bulkWrite).toHaveBeenCalledTimes(1);
    expect(h.requestModel.deleteMany).toHaveBeenCalled();
  });
});

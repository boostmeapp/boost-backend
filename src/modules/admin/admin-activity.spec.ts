import { AdminService } from './admin.service';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A user model whose countDocuments answers from a fixed list of users, so
 * the active-user windows are checked against real dates rather than mocks
 * that return whatever the test expects.
 */
function userModelOf(users: { lastActiveAt?: Date; isBanned?: boolean }[]) {
  return {
    countDocuments: jest.fn((filter: any = {}) => {
      const since: Date | undefined = filter.lastActiveAt?.$gte;
      const excludeBanned = filter.isBanned?.$ne === true;
      const onlyBanned = filter.isBanned === true;

      return Promise.resolve(
        users.filter((u) => {
          if (since && !(u.lastActiveAt && u.lastActiveAt >= since)) {
            return false;
          }
          if (excludeBanned && u.isBanned) return false;
          if (onlyBanned && !u.isBanned) return false;
          return true;
        }).length,
      );
    }),
  };
}

function serviceWith(userModel: any, snapshotModel: any = {}) {
  const zero = { countDocuments: jest.fn().mockResolvedValue(0) };
  const campaigns = { ...zero, distinct: jest.fn().mockResolvedValue([]) };

  return new AdminService(
    userModel,
    zero as any, // videos
    zero as any, // reports
    zero as any, // comments
    campaigns as any,
    snapshotModel,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
}

describe('AdminService active users', () => {
  const now = new Date('2026-12-13T12:00:00.000Z');
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS);

  const users = [
    { lastActiveAt: ago(0.5) }, // today
    { lastActiveAt: ago(3) }, // this week
    { lastActiveAt: ago(10) }, // this month
    { lastActiveAt: ago(45) }, // lapsed
    {}, // never seen since tracking began
    { lastActiveAt: ago(0.1), isBanned: true }, // banned, not counted
  ];

  beforeEach(() => jest.useFakeTimers().setSystemTime(now));
  afterEach(() => jest.useRealTimers());

  it('reports rolling daily, weekly and monthly counts on the dashboard', async () => {
    const stats = await serviceWith(userModelOf(users)).getDashboardStats();

    expect(stats.dailyActiveUsers).toBe(1);
    expect(stats.weeklyActiveUsers).toBe(2);
    expect(stats.monthlyActiveUsers).toBe(3);
    expect(stats.activeUsersAsOf).toBe(now.toISOString());
  });

  it('keeps every field the existing admin screen reads', async () => {
    const stats = await serviceWith(userModelOf(users)).getDashboardStats();

    expect(stats).toEqual(
      expect.objectContaining({
        totalUsers: 6,
        bannedUsers: 1,
        onlineUsers: expect.any(Number),
        runningBoosts: 0,
        runningBoostersCount: 0,
        totalVideos: 0,
        removedVideos: 0,
        totalComments: 0,
        pendingReports: 0,
        overdueReports: 0,
      }),
    );
  });

  it('snapshots the UTC day that just ended, as an upsert', async () => {
    const snapshotModel = { updateOne: jest.fn().mockResolvedValue({}) };
    const service = serviceWith(userModelOf(users), snapshotModel);

    // A snapshot taken on the 13th describes the 12th.
    const row = await service.recordActivitySnapshot(now);

    expect(row.day).toBe('2026-12-12');
    expect(snapshotModel.updateOne).toHaveBeenCalledWith(
      { day: '2026-12-12' },
      { $set: { dau: 1, wau: 2, mau: 3, totalUsers: 6 } },
      { upsert: true },
    );
  });

  it('caps and defaults the history length', async () => {
    const limit = jest.fn().mockReturnThis();
    const snapshotModel = {
      find: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      limit,
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([]),
    };
    const service = serviceWith(userModelOf([]), snapshotModel);

    await service.getActivityHistory(9999);
    await service.getActivityHistory(0);
    await service.getActivityHistory(NaN);

    expect(limit.mock.calls.map((c) => c[0])).toEqual([365, 30, 30]);
  });
});

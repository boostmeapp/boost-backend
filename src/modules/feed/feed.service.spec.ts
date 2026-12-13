import { Types } from 'mongoose';
import { FeedService } from './feed.service';
import { CampaignStatus } from '../../database/schemas/boost-campaign/boost-campaign.schema';
import { ModerationStatus } from '../../database/schemas/video/video.schema';
import { openPrivacy } from '../../common/services/privacy.service.stub';

function setup(rows: any[] = [], blockedUsers: Types.ObjectId[] = []) {
  const query: any = {};
  for (const method of [
    'select',
    'sort',
    'limit',
    'populate',
    'lean',
    'skip',
  ]) {
    query[method] = jest.fn(() => query);
  }
  query.exec = jest.fn().mockResolvedValue([...rows]);
  const videos = { find: jest.fn((_filter: any) => query) };
  const users = {
    findById: jest.fn(() => ({
      select: () => ({ lean: async () => ({ blockedUsers }) }),
    })),
  };
  const campaigns = {
    distinct: jest.fn(async (_field: string, _filter: any) =>
      rows.map((v) => v._id),
    ),
  };
  const likes = { hasUserLikedVideos: jest.fn().mockResolvedValue(new Map()) };
  const delivery = { pickForViewer: jest.fn() };
  const service = new FeedService(
    videos as any,
    {} as any,
    users as any,
    likes as any,
    { toPublicUser: (u: any) => u, toUrl: (key: string) => key } as any,
    delivery as any,
    campaigns as any,
    openPrivacy() as any,
  );
  return { service, videos, users, campaigns, likes, delivery, query };
}
// What the privacy test double returns: posts of private accounts are left out.
const PUBLIC_ONLY = { audience: { $ne: 'followers' } };
// What a build without photo support is served.
const VIDEOS_ONLY = { mediaType: { $ne: 'image' } };

const video = () => ({
  _id: new Types.ObjectId(),
  createdAt: new Date(),
  isBoosted: true,
  user: { _id: new Types.ObjectId() },
  rawVideoKey: 'video.mp4',
});

describe('Boosted feed', () => {
  it('requires live, started, unexpired campaigns with views left', async () => {
    const h = setup();
    await h.service.getBoostedFeed({});
    expect(h.campaigns.distinct).toHaveBeenCalledWith('video', {
      status: CampaignStatus.ACTIVE,
      startAt: { $lte: expect.any(Date) },
      endAt: { $gt: expect.any(Date) },
      $expr: { $lt: ['$deliveredViews', '$targetViews'] },
    });
    expect(h.videos.find).toHaveBeenCalledWith({
      _id: { $in: [] },
      $and: [PUBLIC_ONLY],
      isBoosted: true,
      processingStatus: 'ready',
      moderationStatus: { $ne: ModerationStatus.REMOVED },
      ...VIDEOS_ONLY,
    });
    expect(h.delivery.pickForViewer).not.toHaveBeenCalled();
  });
  it('filters blocked authors and preserves viewer likes and playable URLs', async () => {
    const row = video();
    const blocked = new Types.ObjectId();
    const h = setup([row], [blocked]);
    h.likes.hasUserLikedVideos.mockResolvedValue(
      new Map([[String(row._id), true]]),
    );
    const result = await h.service.getBoostedFeed(
      {},
      new Types.ObjectId().toString(),
    );
    expect(h.videos.find.mock.calls[0][0]).toMatchObject({
      _id: { $in: [row._id] },
      user: { $nin: [blocked] },
    });
    expect(result.docs[0]).toMatchObject({
      isBoosted: true,
      hasLiked: true,
      videoUrl: 'video.mp4',
    });
    expect(result.hasNextPage).toBe(false);
    expect(result.nextCursor).toBeNull();
  });
  it('paginates within the boosted filter using timestamp and ID', async () => {
    const rows = [video(), video()];
    const h = setup(rows);
    const first = await h.service.getBoostedFeed({ limit: 1 });
    expect(first.docs).toHaveLength(1);
    expect(first.hasNextPage).toBe(true);
    await h.service.getBoostedFeed({ limit: 1, cursor: first.nextCursor! });
    expect(h.videos.find.mock.calls[1][0]).toMatchObject({
      isBoosted: true,
      $and: [
        PUBLIC_ONLY,
        {
          $or: [
            { createdAt: { $lt: rows[0].createdAt } },
            { createdAt: rows[0].createdAt, _id: { $lt: rows[0]._id } },
          ],
        },
      ],
    });
    expect(h.query.skip).toHaveBeenCalledTimes(1);
    expect(h.query.limit).toHaveBeenCalledWith(2);
  });
  it('supports guests and offset pages without filling an empty feed with organic videos', async () => {
    const h = setup();
    const result = await h.service.getBoostedFeed({ page: 2, limit: 5 });
    expect(result.docs).toEqual([]);
    expect(result.hasNextPage).toBe(false);
    expect(h.query.skip).toHaveBeenCalledWith(5);
    expect(h.users.findById).not.toHaveBeenCalled();
    expect(h.likes.hasUserLikedVideos).not.toHaveBeenCalled();
  });
});

describe('Existing feeds', () => {
  it('keeps All unfiltered and injects paid slots for signed-in viewers', async () => {
    const h = setup([video()]);
    h.delivery.pickForViewer.mockResolvedValue([] as never);
    await h.service.getGlobalFeed({}, new Types.ObjectId().toString());
    expect(h.videos.find.mock.calls[0][0]).toEqual({
      processingStatus: 'ready',
      moderationStatus: { $ne: ModerationStatus.REMOVED },
      ...VIDEOS_ONLY,
      $and: [PUBLIC_ONLY],
    });
    expect(h.campaigns.distinct).not.toHaveBeenCalled();
    expect(h.delivery.pickForViewer).toHaveBeenCalled();
  });
});

describe('Photo posts', () => {
  it('leaves photo posts out for a build that cannot show them', async () => {
    const h = setup([video()]);
    await h.service.getGlobalFeed({});
    expect(h.videos.find.mock.calls[0][0]).toMatchObject(VIDEOS_ONLY);
  });

  it('includes photo posts for a build that sent X-Media-Support: image', async () => {
    const photo = {
      ...video(),
      mediaType: 'image',
      rawVideoKey: undefined,
      imageKey: 'thumbnails/u/photo.jpg',
      thumbnailKey: 'thumbnails/u/photo.jpg',
      imageWidth: 1080,
      imageHeight: 1350,
    };
    const h = setup([photo]);
    const result = await h.service.getGlobalFeed({}, undefined, true);

    expect(h.videos.find.mock.calls[0][0]).not.toHaveProperty('mediaType');
    expect(result.docs[0]).toMatchObject({
      mediaType: 'image',
      imageUrl: 'thumbnails/u/photo.jpg',
      thumbnailUrl: 'thumbnails/u/photo.jpg',
      imageWidth: 1080,
      imageHeight: 1350,
      videoUrl: undefined,
    });
  });

  it('labels a row from before photo posts as a video', async () => {
    const h = setup([video()]);
    const result = await h.service.getGlobalFeed({}, undefined, true);
    expect(result.docs[0]).toMatchObject({ mediaType: 'video', imageUrl: undefined });
  });

  it('does not serve a boosted photo in a slot to a build without photo support', async () => {
    const h = setup([video()]);
    const viewer = new Types.ObjectId().toString();
    h.delivery.pickForViewer.mockResolvedValue([
      { campaignId: 'c1', video: { ...video(), mediaType: 'image' } },
    ] as never);
    (h.delivery as any).recordImpressions = jest.fn();

    const result = await h.service.getGlobalFeed({}, viewer, false);

    expect(result.docs).toHaveLength(1);
    expect((h.delivery as any).recordImpressions).not.toHaveBeenCalled();
  });
});

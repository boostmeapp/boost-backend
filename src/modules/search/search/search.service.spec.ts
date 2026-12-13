import { Types } from 'mongoose';
import { SearchService } from './search.service';
import { openPrivacy } from '../../../common/services/privacy.service.stub';

function setup(privacy = openPrivacy()) {
  const query: any = {};
  for (const m of ['sort', 'skip', 'limit', 'populate', 'select']) {
    query[m] = jest.fn(() => query);
  }
  query.lean = jest.fn(async () => []);

  const videoModel = {
    find: jest.fn((_match: any) => query),
    aggregate: jest.fn((_pipeline: any[]) => ({ exec: async () => [] })),
  };
  const userModel = {
    aggregate: jest.fn(() => ({ exec: async () => [] })),
    findById: jest.fn(() => ({ select: () => ({ lean: async () => null }) })),
  };

  const service = new SearchService(
    videoModel as any,
    userModel as any,
    privacy as any,
  );
  return { service, videoModel, userModel };
}

describe('SearchService', () => {
  it('leaves out posts of private accounts and photo posts for an old build', async () => {
    const h = setup();
    await h.service.search({ q: 'dance', type: 'videos' });

    expect(h.videoModel.find.mock.calls[0][0]).toMatchObject({
      mediaType: { $ne: 'image' },
      $and: [{ audience: { $ne: 'followers' } }],
    });
  });

  it('finds photo posts for a build that can show them', async () => {
    const h = setup();
    await h.service.search({ q: 'dance', type: 'videos' }, undefined, true);
    expect(h.videoModel.find.mock.calls[0][0]).not.toHaveProperty('mediaType');
  });

  it("lets a viewer find followers-only posts by people they follow", async () => {
    const viewer = new Types.ObjectId().toString();
    const followed = new Types.ObjectId();
    const filter = {
      $or: [{ audience: { $ne: 'followers' } }, { user: { $in: [followed] } }],
    };
    const audienceFilter = jest.fn(async () => filter);
    const h = setup(openPrivacy({ audienceFilter }) as any);

    await h.service.search({ q: 'dance', type: 'videos' }, viewer);

    expect(audienceFilter).toHaveBeenCalledWith(viewer);
    expect(h.videoModel.find.mock.calls[0][0].$and).toEqual([filter]);
  });

  it('counts only public posts toward trending tags', async () => {
    const h = setup();
    await h.service.trendingTags();
    const match = h.videoModel.aggregate.mock.calls[0][0][0].$match;
    expect(match).toMatchObject({ audience: { $ne: 'followers' } });
  });
});

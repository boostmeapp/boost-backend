import { Types } from 'mongoose';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { VideoService } from './video.service';
import { CreateVideoDto, UpdateVideoDto } from './dto';
import { openPrivacy } from '../../common/services/privacy.service.stub';

const userId = new Types.ObjectId().toString();
const KEY = `thumbnails/${userId}/1-photo.jpg`;

function setup(opts: { head?: any; privacy?: any; existing?: any } = {}) {
  const saved: any[] = [];
  const videoModel: any = jest.fn(function (this: any, doc: any) {
    Object.assign(this, doc);
    this.save = async () => {
      this._id = new Types.ObjectId();
      saved.push(this);
      return this;
    };
  });
  videoModel.findById = jest.fn(() => ({
    exec: async () => opts.existing ?? null,
    populate: () => ({ lean: async () => opts.existing ?? null }),
  }));

  const uploadService = {
    MAX_VIDEO_UPLOAD_SIZE: 100 * 1024 * 1024,
    MAX_POST_IMAGE_UPLOAD_SIZE: 3 * 1024 * 1024,
    headObject: jest.fn(async () =>
      opts.head === undefined ? { size: 500_000, contentType: 'image/jpeg' } : opts.head,
    ),
    getPublicUrl: (key: string) => `https://bucket.test/${key}`,
  };
  const mediaUrl = {
    toUrl: (v: any) => (v ? `https://cdn.test/${v}` : null),
    toPublicUser: (u: any) => u,
  };

  const service = new VideoService(
    videoModel,
    {} as any,
    {} as any,
    { hasUserLikedVideo: async () => false } as any,
    { isFollowing: async () => false } as any,
    mediaUrl as any,
    uploadService as any,
    (opts.privacy ?? openPrivacy()) as any,
  );
  return { service, saved, uploadService };
}

const photo = (extra: any = {}) => ({
  mediaType: 'image',
  title: 'Sunset',
  imageKey: KEY,
  imageWidth: 1080,
  imageHeight: 1350,
  ...extra,
});

const errorsFor = async (cls: any, body: any) =>
  (await validate(plainToInstance(cls, body), { whitelist: true, forbidNonWhitelisted: true }))
    .map((e) => e.property);

describe('CreateVideoDto', () => {
  it('accepts a photo post without a video key or duration', async () => {
    expect(await errorsFor(CreateVideoDto, photo())).toEqual([]);
  });

  it('requires imageKey for a photo post', async () => {
    expect(await errorsFor(CreateVideoDto, photo({ imageKey: undefined }))).toEqual(['imageKey']);
  });

  it('still requires a video key and duration when mediaType is left out', async () => {
    expect(await errorsFor(CreateVideoDto, { title: 'Clip' })).toEqual(
      expect.arrayContaining(['rawVideoKey', 'duration']),
    );
    expect(
      await errorsFor(CreateVideoDto, { title: 'Clip', rawVideoKey: 'videos/u/a.mp4', duration: '12' }),
    ).toEqual([]);
  });

  it('rejects an unknown media type', async () => {
    expect(await errorsFor(CreateVideoDto, photo({ mediaType: 'gif' }))).toContain('mediaType');
  });
});

describe('UpdateVideoDto', () => {
  it('does not let the video file or the media type be changed', async () => {
    expect(await errorsFor(UpdateVideoDto, { rawVideoKey: 'videos/x/y.mp4' })).toEqual(['rawVideoKey']);
    expect(await errorsFor(UpdateVideoDto, { mediaType: 'image' })).toEqual(['mediaType']);
    expect(await errorsFor(UpdateVideoDto, { title: 'New', tags: ['a'] })).toEqual([]);
  });
});

describe('VideoService.create — photo post', () => {
  it('stores the photo as the content and as its own cover, ready at once', async () => {
    const h = setup();
    await h.service.create(userId, photo() as any);

    expect(h.saved[0]).toMatchObject({
      mediaType: 'image',
      audience: 'public',
      imageKey: KEY,
      imageWidth: 1080,
      imageHeight: 1350,
      thumbnailKey: KEY,
      thumbnailUrl: `https://bucket.test/${KEY}`,
      duration: 0,
      processingStatus: 'ready',
    });
    expect(h.saved[0].rawVideoKey).toBeUndefined();
  });

  it("refuses a key from another user's folder without touching S3", async () => {
    const h = setup();
    await expect(
      h.service.create(userId, photo({ imageKey: 'thumbnails/someone-else/1.jpg' }) as any),
    ).rejects.toThrow('Invalid thumbnails key for this user');
    expect(h.uploadService.headObject).not.toHaveBeenCalled();
  });

  it('refuses a key with no object behind it, one too large, and one that is not an image', async () => {
    await expect(setup({ head: null }).service.create(userId, photo() as any)).rejects.toThrow(
      'was not found',
    );
    await expect(
      setup({ head: { size: 4 * 1024 * 1024, contentType: 'image/jpeg' } }).service.create(
        userId,
        photo() as any,
      ),
    ).rejects.toThrow('too large');
    await expect(
      setup({ head: { size: 1000, contentType: 'video/mp4' } }).service.create(userId, photo() as any),
    ).rejects.toThrow('not an image');
  });

  it('a private account publishes followers-only', async () => {
    const h = setup({ privacy: openPrivacy({ isPrivateAccount: async () => true }) });
    await h.service.create(userId, photo() as any);
    expect(h.saved[0].audience).toBe('followers');
  });
});

describe('VideoService.update — photo post', () => {
  const existing = () => ({
    _id: new Types.ObjectId(),
    user: { toString: () => userId },
    mediaType: 'image',
    imageKey: KEY,
    thumbnailKey: KEY,
    title: 'Old',
    save: jest.fn(async function (this: any) {
      return this;
    }),
  });

  it('replaces the photo and its cover together', async () => {
    const post = existing();
    const h = setup({ existing: post });
    const next = `thumbnails/${userId}/2-edited.jpg`;

    await h.service.update(String(post._id), userId, {
      title: 'New',
      imageKey: next,
      imageWidth: 800,
      imageHeight: 800,
    });

    expect(post).toMatchObject({
      title: 'New',
      imageKey: next,
      thumbnailKey: next,
      thumbnailUrl: `https://bucket.test/${next}`,
      imageWidth: 800,
    });
  });

  it('ignores a separate thumbnail for a photo post', async () => {
    const post = existing();
    const h = setup({ existing: post });
    await h.service.update(String(post._id), userId, {
      thumbnailKey: `thumbnails/${userId}/other.jpg`,
      thumbnailUrl: 'https://elsewhere.test/x.jpg',
    });
    expect(post.thumbnailKey).toBe(KEY);
  });

  it("is refused for someone else's post", async () => {
    const h = setup({ existing: existing() });
    await expect(h.service.update('x', new Types.ObjectId().toString(), { title: 'x' })).rejects.toThrow(
      'You can only update your own videos',
    );
  });
});

describe('VideoService.findOne — private account', () => {
  const post = {
    _id: new Types.ObjectId(),
    user: { _id: new Types.ObjectId() },
    audience: 'followers',
    mediaType: 'image',
    imageKey: KEY,
    thumbnailKey: KEY,
  };

  it('answers "not found" to someone who may not see the post', async () => {
    const h = setup({ existing: post, privacy: openPrivacy({ canViewPost: async () => false }) });
    await expect(h.service.findOne(String(post._id))).rejects.toThrow('Video not found');
  });

  it('returns the photo to someone who may', async () => {
    const h = setup({ existing: post });
    expect(await h.service.findOne(String(post._id))).toMatchObject({
      mediaType: 'image',
      imageUrl: `https://cdn.test/${KEY}`,
      videoUrl: null,
    });
  });
});

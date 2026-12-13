/**
 * End-to-end check of photo posts and private accounts against the database
 * and bucket in .env (use the dev ones).
 *
 *   npm run script:smoke-photo-privacy
 *
 * Boots the real application on a free port, creates three throwaway users,
 * drives the HTTP API as each of them, prints PASS/FAIL per check, and then
 * deletes everything it created (users, posts, follows, requests, likes,
 * comments, conversations, notifications and the uploaded photo).
 *
 * Exits non-zero when any check fails.
 */
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { getConnectionToken, getModelToken } from '@nestjs/mongoose';
import { Connection, Model, Types } from 'mongoose';
import { AppModule } from '../src/app.module';
import { UsersService } from '../src/modules/users/users.service';
import { TokenService } from '../src/modules/auth/token.service';
import { UploadService } from '../src/modules/upload/upload.service';
import { BoostCampaignsService } from '../src/modules/boost-campaigns/boost-campaigns.service';
import { User } from '../src/database/schemas/user/user.schema';

// The smallest valid JPEG: one grey pixel.
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=',
  'base64',
);

let passed = 0;
const failures: string[] = [];
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ''}`);
  }
};

async function main() {
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();

  const connection = app.get<Connection>(getConnectionToken());
  const userModel = app.get<Model<User>>(getModelToken(User.name));
  const users = app.get(UsersService);
  const tokens = app.get(TokenService);
  const uploads = app.get(UploadService);
  const campaigns = app.get(BoostCampaignsService);

  console.log(`Database: ${connection.name}`);

  const run = Date.now();
  const word = `smoke${run}`;
  const created: Types.ObjectId[] = [];
  const uploadedKeys: string[] = [];

  const makeUser = async (label: string) => {
    const user = await users.create({
      email: `smoke-${run}-${label}@boostra-smoke.test`,
      password: `Smoke-${run}-pw!`,
      firstName: `Smoke${label.toUpperCase()}`,
      lastName: 'Test',
    } as any);
    await userModel.updateOne(
      { _id: user._id },
      { $set: { isEmailVerified: true, username: `smoke${run}${label}` } },
    );
    created.push(user._id as Types.ObjectId);
    const { accessToken } = await tokens.generateTokens(user);
    return { id: String(user._id), token: accessToken, isPrivate: user.isPrivate };
  };

  type Who = { id: string; token: string } | null;
  const call = async (
    who: Who,
    method: string,
    path: string,
    opts: { body?: any; photos?: boolean; form?: FormData } = {},
  ) => {
    const headers: Record<string, string> = {};
    if (who) headers.Authorization = `Bearer ${who.token}`;
    if (opts.photos !== false) headers['X-Media-Support'] = 'image';
    if (opts.body) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: opts.form ?? (opts.body ? JSON.stringify(opts.body) : undefined),
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { status: res.status, data };
  };

  const ids = (list: any[]) => (list || []).map((x) => String(x._id));

  try {
    const A = await makeUser('a');
    const B = await makeUser('b');
    const C = await makeUser('c');

    console.log('\nNew accounts');
    check('a new account is private', A.isPrivate === true);

    // ---------------------------------------------------------------- photos
    console.log('\nPhoto posts (A public)');
    let r = await call(A, 'PATCH', '/users/me/privacy', { body: { isPrivate: false } });
    check('A can switch to public', r.status === 200 && r.data?.isPrivate === false, r);

    const form = new FormData();
    form.append('file', new Blob([TINY_JPEG], { type: 'image/jpeg' }), 'photo.jpg');
    r = await call(A, 'POST', '/upload/post-image', { form });
    const imageKey: string = r.data?.key;
    if (imageKey) uploadedKeys.push(imageKey);
    check(
      'POST /upload/post-image stores the photo under the uploader',
      r.status === 201 && imageKey?.startsWith(`thumbnails/${A.id}/`),
      r,
    );

    r = await call(A, 'POST', '/videos', {
      body: {
        mediaType: 'image',
        title: `Photo ${word}`,
        description: `Caption ${word}`,
        tags: [word],
        imageKey,
        imageWidth: 1,
        imageHeight: 1,
      },
    });
    const postId: string = r.data?._id;
    check(
      'POST /videos creates a photo post',
      r.status === 201 && r.data?.mediaType === 'image' && r.data?.audience === 'public',
      r,
    );

    r = await call(B, 'POST', '/videos', {
      body: { mediaType: 'image', title: 'Stolen', imageKey },
    });
    check("someone else's photo key is refused (403)", r.status === 403, r.status);

    r = await call(A, 'POST', '/videos', { body: { mediaType: 'image', title: 'No key' } });
    check('a photo post without imageKey is refused (400)', r.status === 400, r.status);

    r = await call(A, 'POST', '/videos', { body: { title: 'No video key', duration: 3 } });
    check('a video post still requires rawVideoKey (400)', r.status === 400, r.status);

    r = await call(B, 'GET', '/feed/global?limit=50');
    const inFeed = (r.data?.docs || []).find((d: any) => String(d._id) === postId);
    check(
      'feed includes the photo for a build that supports photos',
      inFeed?.mediaType === 'image' && !!inFeed?.imageUrl && inFeed?.videoUrl === null,
      inFeed ?? r.status,
    );

    r = await call(B, 'GET', '/feed/global?limit=50', { photos: false });
    check(
      'feed hides the photo from an old build',
      r.status === 200 && !ids(r.data?.docs).includes(postId),
    );

    r = await call(B, 'GET', `/users/${A.id}/profile`);
    check(
      'profile grid includes the photo',
      ids(r.data?.gridVideos).includes(postId) && r.data?.stats?.videos === 1,
      r.data?.stats,
    );
    r = await call(B, 'GET', `/users/${A.id}/profile`, { photos: false });
    check(
      'profile grid hides the photo from an old build',
      !ids(r.data?.gridVideos).includes(postId) && r.data?.stats?.videos === 0,
    );

    r = await call(A, 'GET', '/videos/my-videos');
    check('my-videos includes the photo', ids(r.data?.data).includes(postId));

    r = await call(B, 'GET', `/search?q=${word}&type=videos`);
    check(
      'search finds the photo',
      (r.data?.items || []).some((i: any) => String(i.id ?? i._id) === postId),
      r.data?.items?.length,
    );

    r = await call(B, 'GET', `/videos/${postId}`);
    check('GET /videos/:id returns imageUrl', r.status === 200 && !!r.data?.imageUrl, r.status);

    r = await call(B, 'POST', `/videos/${postId}/like`);
    check('a photo can be liked', r.status === 200 && r.data?.liked === true, r);

    r = await call(B, 'POST', '/comments', { body: { videoId: postId, content: 'Nice shot' } });
    check('a photo can be commented on', r.status === 201, r.status);

    r = await call(B, 'POST', `/videos/${postId}/share`);
    check('a photo can be shared', r.status === 200 && r.data?.shareCount === 1, r);

    r = await call(B, 'POST', `/videos/${postId}/views`, { body: { watchSeconds: 3 } });
    const afterView = await call(B, 'GET', `/videos/${postId}`);
    check(
      'three seconds on a photo counts one view',
      r.status === 204 && afterView.data?.viewCount === 1,
      afterView.data?.viewCount,
    );

    r = await call(A, 'PATCH', `/videos/${postId}`, { body: { title: `Edited ${word}` } });
    check('the caption of a photo post can be edited', r.status === 200 && r.data?.title === `Edited ${word}`, r.status);

    r = await call(A, 'PATCH', `/videos/${postId}`, { body: { rawVideoKey: 'videos/x/y.mp4' } });
    check('the video file of a post cannot be changed (400)', r.status === 400, r.status);

    // --------------------------------------------------------------- privacy
    console.log('\nPrivate account (A private; B and C do not follow)');
    r = await call(A, 'PATCH', '/users/me/privacy', { body: { isPrivate: true } });
    check('A can switch to private', r.status === 200 && r.data?.isPrivate === true, r);

    r = await call(B, 'GET', `/videos/${postId}`);
    check('post by id is "not found" for a non-follower', r.status === 404, r.status);
    r = await call(null, 'GET', `/videos/${postId}`);
    check('post by id is "not found" for a guest', r.status === 404, r.status);
    r = await call(A, 'GET', `/videos/${postId}`);
    check('the owner still sees their post', r.status === 200, r.status);

    r = await call(B, 'GET', '/feed/global?limit=50');
    check('All feed leaves the post out', !ids(r.data?.docs).includes(postId));
    r = await call(null, 'GET', '/feed/global?limit=50');
    check('All feed leaves the post out for a guest', !ids(r.data?.docs).includes(postId));
    r = await call(A, 'GET', '/feed/global?limit=50');
    check('the owner still sees it in their own feed', ids(r.data?.docs).includes(postId));

    r = await call(B, 'GET', `/search?q=${word}&type=videos`);
    check('search leaves the post out', (r.data?.items || []).length === 0, r.data?.items?.length);
    r = await call(B, 'GET', `/search?q=smoke${run}a&type=users`);
    check('search still finds the private account itself', (r.data?.items || []).length === 1, r.data?.items?.length);

    r = await call(B, 'GET', `/users/${A.id}/profile`);
    check(
      'profile shows the header but no posts',
      r.status === 200 &&
        r.data?.isPrivate === true &&
        r.data?.canViewContent === false &&
        r.data?.followStatus === 'none' &&
        r.data?.gridVideos?.length === 0 &&
        !!r.data?.user?.firstName,
      { canViewContent: r.data?.canViewContent, grid: r.data?.gridVideos?.length },
    );
    r = await call(B, 'GET', `/users/${A.id}/videos`);
    check('profile videos page is empty', r.status === 200 && r.data?.data?.length === 0, r.status);

    r = await call(B, 'GET', `/comments/video/${postId}`);
    check('comments are hidden', r.status === 200 && r.data?.length === 0, r.data?.length);
    r = await call(C, 'POST', `/videos/${postId}/like`);
    check('liking is refused (404)', r.status === 404, r.status);
    r = await call(C, 'POST', '/comments', { body: { videoId: postId, content: 'hi' } });
    check('commenting is refused (404)', r.status === 404, r.status);

    r = await call(B, 'GET', `/follows/${A.id}/followers`);
    check('follower list is refused (403 PRIVATE_ACCOUNT)', r.status === 403 && r.data?.code === 'PRIVATE_ACCOUNT', r);
    r = await call(B, 'GET', `/connections/${A.id}/followers`);
    check('connections list is refused (403)', r.status === 403, r.status);

    r = await call(C, 'POST', `/chat/start/${A.id}`);
    check('a non-follower cannot start a chat (403 PRIVATE_ACCOUNT)', r.status === 403 && r.data?.code === 'PRIVATE_ACCOUNT', r);

    const boost = await campaigns
      .create(A.id, { videoId: postId } as any, `smoke-${run}`)
      .then(() => 'created', (e: any) => e?.message);
    check('a private account cannot start a boost', boost === 'PRIVATE_ACCOUNT', boost);

    console.log('\nFollow requests');
    r = await call(B, 'POST', `/follows/${A.id}`);
    check('following a private account sends a request', r.data?.status === 'requested', r);
    r = await call(B, 'POST', `/follows/${A.id}`);
    check('asking again is not an error', r.data?.status === 'requested', r.status);

    r = await call(B, 'GET', `/users/${A.id}/profile`);
    check(
      'requester sees "requested", no posts, and the count has not moved',
      r.data?.followStatus === 'requested' &&
        r.data?.canViewContent === false &&
        r.data?.stats?.followers === 0,
      { followStatus: r.data?.followStatus, followers: r.data?.stats?.followers },
    );
    r = await call(B, 'GET', '/follows/requests/sent');
    check('requester can list who they are waiting on', (r.data?.userIds || []).includes(A.id), r.data);

    r = await call(A, 'GET', '/follows/requests');
    check(
      'owner sees the request',
      (r.data?.docs || []).some((d: any) => String(d.requester?._id) === B.id),
      r.data?.docs?.length,
    );
    r = await call(A, 'GET', '/follows/requests/count');
    check('owner sees a request count of 1', r.data?.count === 1, r.data);

    r = await call(A, 'GET', '/notifications?limit=10');
    const noteTypes = JSON.stringify(r.data).match(/FollowRequest/g) || [];
    check('owner got a follow-request notification', noteTypes.length > 0, r.status);

    r = await call(B, 'DELETE', `/follows/${A.id}/request`);
    const afterCancel = await call(A, 'GET', '/follows/requests/count');
    check('requester can cancel', r.status === 200 && afterCancel.data?.count === 0, afterCancel.data);

    await call(B, 'POST', `/follows/${A.id}`);
    r = await call(A, 'POST', `/follows/requests/${B.id}/accept`);
    check('owner can accept', r.data?.status === 'following', r);

    r = await call(B, 'GET', `/users/${A.id}/profile`);
    check(
      'approved follower sees the posts and the count moved',
      r.data?.followStatus === 'following' &&
        r.data?.canViewContent === true &&
        ids(r.data?.gridVideos).includes(postId) &&
        r.data?.stats?.followers === 1,
      { followStatus: r.data?.followStatus, followers: r.data?.stats?.followers },
    );
    r = await call(B, 'GET', `/videos/${postId}`);
    check('approved follower can open the post', r.status === 200, r.status);
    r = await call(B, 'GET', '/feed/following?limit=50');
    check('post is in the follower\'s Following feed', ids(r.data?.docs).includes(postId));
    r = await call(B, 'GET', '/feed/global?limit=50');
    check('post is in the follower\'s All feed', ids(r.data?.docs).includes(postId));
    r = await call(B, 'GET', `/search?q=${word}&type=videos`);
    check('follower can find the post in search', (r.data?.items || []).length === 1, r.data?.items?.length);
    r = await call(B, 'GET', `/follows/${A.id}/followers`);
    check('follower can open the follower list', r.status === 200, r.status);
    r = await call(B, 'POST', `/chat/start/${A.id}`);
    check('follower can start a chat', r.status === 201, r.status);
    r = await call(C, 'GET', `/videos/${postId}`);
    check('a third user still cannot open the post', r.status === 404, r.status);

    await call(C, 'POST', `/follows/${A.id}`);
    r = await call(A, 'DELETE', `/follows/requests/${C.id}`);
    const cProfile = await call(C, 'GET', `/users/${A.id}/profile`);
    check('owner can decline; requester is back to "none"', r.status === 200 && cProfile.data?.followStatus === 'none', cProfile.data?.followStatus);

    console.log('\nBlocking a follower');
    r = await call(A, 'POST', `/moderation/block/${B.id}`);
    const blockedView = await call(B, 'GET', `/videos/${postId}`);
    check('a blocked follower loses access', blockedView.status === 404, { block: r.status, view: blockedView.status });
    await call(A, 'DELETE', `/moderation/block/${B.id}`);

    console.log('\nBack to public');
    await call(C, 'POST', `/follows/${A.id}`);
    r = await call(A, 'PATCH', '/users/me/privacy', { body: { isPrivate: false } });
    check('going public approves waiting requests', r.data?.approvedRequests === 1, r.data);
    r = await call(C, 'GET', `/users/${A.id}/profile`);
    check(
      'the waiting requester is now a follower',
      r.data?.followStatus === 'following' && r.data?.stats?.followers === 2,
      { followStatus: r.data?.followStatus, followers: r.data?.stats?.followers },
    );
    r = await call(null, 'GET', `/videos/${postId}`);
    check('the post is public again for a guest', r.status === 200, r.status);
    r = await call(C, 'POST', `/follows/${B.id}`);
    check('following a private account still requests (B is private)', r.data?.status === 'requested', r.data);
  } finally {
    console.log('\nCleaning up');
    const db = connection.db!;
    const mine = { $in: created };
    const postIds = (
      await db.collection('videos').find({ user: mine }).project({ _id: 1 }).toArray()
    ).map((d) => d._id);

    const removed: Record<string, number> = {};
    const wipe = async (name: string, filter: Record<string, any>) => {
      removed[name] = (await db.collection(name).deleteMany(filter)).deletedCount;
    };
    await wipe('likes', { videoId: { $in: postIds } });
    // `video` is stored as a string by the comments module, as an id elsewhere.
    await wipe('comments', {
      $or: [
        { user: mine },
        { video: { $in: [...postIds, ...postIds.map(String)] } },
      ],
    });
    await wipe('video_shares', { video: { $in: postIds } });
    await wipe('videos', { user: mine });
    await wipe('follows', { $or: [{ follower: mine }, { following: mine }] });
    await wipe('follow_requests', { $or: [{ requester: mine }, { target: mine }] });
    await wipe('conversations', { participants: mine });
    await wipe('notifications', { $or: [{ user: mine }, { actor: mine }] });
    await wipe('users', { _id: mine });
    for (const key of uploadedKeys) {
      await uploads.deleteFile(key).catch((e) => console.log(`  could not delete ${key}: ${e.message}`));
    }
    console.log(`  removed ${JSON.stringify(removed)} and ${uploadedKeys.length} S3 object(s)`);
    await app.close();
  }

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    failures.forEach((f) => console.log(`  - ${f}`));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

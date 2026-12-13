import { Types } from 'mongoose';
import { FollowsService } from './follows.service';
import { NotificationType } from '../notification/notification.constants';
import { openPrivacy } from '../../common/services/privacy.service.stub';

const id = () => new Types.ObjectId().toString();
const lean = (value: any) => ({ select: () => ({ lean: async () => value }) });

function setup(target: any, opts: { following?: boolean; requestExists?: boolean } = {}) {
  const followModel = {
    exists: jest.fn(async () => (opts.following ? { _id: 1 } : null)),
  };
  const userModel = {
    findById: jest.fn(() => lean(target)),
  };
  const requestModel = {
    updateOne: jest.fn(async () => ({ upsertedCount: opts.requestExists ? 0 : 1 })),
    deleteOne: jest.fn(async () => ({})),
    findOneAndDelete: jest.fn(async () =>
      opts.requestExists === false ? null : { _id: 1 },
    ),
  };
  const notifications = { notify: jest.fn(async (..._args: any[]) => undefined) };
  const boostEngagement = { onFollow: jest.fn(async () => undefined) };
  const createFollow = jest.fn(async () => true);

  const service = new FollowsService(
    followModel as any,
    userModel as any,
    notifications as any,
    boostEngagement as any,
    requestModel as any,
    openPrivacy({ createFollow }) as any,
  );
  return { service, requestModel, notifications, boostEngagement, createFollow };
}

const types = (h: ReturnType<typeof setup>) =>
  h.notifications.notify.mock.calls.map((c: any[]) => c[0].type);

describe('Following a public account', () => {
  it('follows straight away, as before', async () => {
    const [me, them] = [id(), id()];
    const h = setup({ firstName: 'Ann' });

    const result = await h.service.follow(me, them);

    expect(result.status).toBe('following');
    expect(h.createFollow).toHaveBeenCalledWith(me, them);
    expect(h.requestModel.updateOne).not.toHaveBeenCalled();
    expect(types(h)).toEqual([NotificationType.Follow]);
  });

  it('treats an account with no privacy value as public', async () => {
    const h = setup({});
    expect((await h.service.follow(id(), id())).status).toBe('following');
  });
});

describe('Following a private account', () => {
  it('creates a request instead of a follow and tells the owner', async () => {
    const [me, them] = [id(), id()];
    const h = setup({ isPrivate: true });

    const result = await h.service.follow(me, them);

    expect(result.status).toBe('requested');
    expect(h.createFollow).not.toHaveBeenCalled();
    expect(h.boostEngagement.onFollow).not.toHaveBeenCalled();
    expect(h.notifications.notify.mock.calls[0][0]).toMatchObject({
      users: them,
      actor: me,
      type: NotificationType.FollowRequest,
    });
  });

  it('asking twice is not an error and does not notify twice', async () => {
    const h = setup({ isPrivate: true }, { requestExists: true });
    expect((await h.service.follow(id(), id())).status).toBe('requested');
    expect(h.notifications.notify).not.toHaveBeenCalled();
  });

  it('refuses a request from someone the owner blocked', async () => {
    const me = id();
    const h = setup({ isPrivate: true, blockedUsers: [new Types.ObjectId(me)] });
    await expect(h.service.follow(me, id())).rejects.toThrow('You cannot follow this user');
    expect(h.requestModel.updateOne).not.toHaveBeenCalled();
  });

  it('still answers "already following" for an approved follower', async () => {
    const h = setup({ isPrivate: true }, { following: true });
    await expect(h.service.follow(id(), id())).rejects.toThrow('Already following');
  });
});

describe('Answering a request', () => {
  it('accepting turns it into a follow and tells the requester', async () => {
    const [owner, requester] = [id(), id()];
    const h = setup({ firstName: 'Owner' });

    const result = await h.service.acceptRequest(owner, requester);

    expect(result.status).toBe('following');
    expect(h.createFollow).toHaveBeenCalledWith(requester, owner);
    expect(h.notifications.notify.mock.calls[0][0]).toMatchObject({
      users: requester,
      actor: owner,
      type: NotificationType.FollowAccepted,
    });
  });

  it('declining removes it without a follow or a notification', async () => {
    const h = setup({});
    await h.service.declineRequest(id(), id());
    expect(h.createFollow).not.toHaveBeenCalled();
    expect(h.notifications.notify).not.toHaveBeenCalled();
  });

  it('accepting or declining a request that is not there is a 404', async () => {
    const h = setup({}, { requestExists: false });
    await expect(h.service.acceptRequest(id(), id())).rejects.toThrow('Follow request not found');
    await expect(h.service.declineRequest(id(), id())).rejects.toThrow('Follow request not found');
    expect(h.createFollow).not.toHaveBeenCalled();
  });
});

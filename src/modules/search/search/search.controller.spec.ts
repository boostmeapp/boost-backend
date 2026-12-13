import { SearchController } from './search.controller';

describe('SearchController', () => {
  const search = jest.fn(async () => ({ items: [] }));
  const controller = new SearchController({ search } as any);

  beforeEach(() => search.mockClear());

  it('passes the viewer and photo support through to the service', async () => {
    const user = { _id: { toString: () => 'viewer-1' } } as any;
    await controller.search({ q: 'dance' } as any, user, 'image');
    expect(search).toHaveBeenCalledWith({ q: 'dance' }, 'viewer-1', true);
  });

  it('treats a request without the header as a build that cannot show photos', async () => {
    await controller.search({ q: 'dance' } as any, undefined, undefined);
    expect(search).toHaveBeenCalledWith({ q: 'dance' }, undefined, false);
  });
});

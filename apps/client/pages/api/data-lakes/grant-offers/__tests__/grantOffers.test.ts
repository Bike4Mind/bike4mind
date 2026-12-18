import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  listOffers: vi.fn(),
  listNotices: vi.fn(),
  accept: vi.fn(),
  decline: vi.fn(),
  keep: vi.fn(),
  leave: vi.fn(),
  sendOfferEmail: vi.fn(async () => undefined),
  inTransaction: 0,
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const add =
      (m: string) =>
      (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes[m] = fns[fns.length - 1]), chain);
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      get: add('GET'),
      post: add('POST'),
      delete: add('DELETE'),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    listLakeGrantOffersForRecipient: h.listOffers,
    listLakeGrantNoticesForRecipient: h.listNotices,
    acceptLakeGrantOffer: h.accept,
    declineLakeGrantOffer: h.decline,
    keepLakeGrant: h.keep,
    leaveLakeGrant: h.leave,
  },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: () => unknown) => {
    h.inTransaction += 1;
    return fn();
  },
}));
vi.mock('@server/dataLakes/lakeGrantOfferDb', () => ({ lakeGrantOfferDb: {} }));
vi.mock('@server/utils/dataLakeGrantOfferNotifier', () => ({ sendLakeGrantOfferEmail: h.sendOfferEmail }));

import listHandler from '../index';
import acceptHandler from '../[offerId]/accept';
import declineHandler from '../[offerId]/decline';
import myGrantHandler from '../../[id]/my-grant';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const req = (method: string, query: Record<string, string> = {}) =>
  ({ method, query, user: { id: 'recipient', name: 'Rita' } }) as never;
const call = (handler: unknown, r: unknown, res: unknown) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(r, res);

const OFFER = { id: 'offer1', dataLakeId: 'lake1', offeredByUserId: 'creator', role: 'reader', status: 'accepted' };

describe('grant offer routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.inTransaction = 0;
    h.listOffers.mockResolvedValue([{ id: 'offer1' }]);
    h.listNotices.mockResolvedValue([{ dataLakeId: 'lake2' }]);
    h.accept.mockResolvedValue({ offer: OFFER });
    h.decline.mockResolvedValue({ ...OFFER, status: 'declined' });
  });

  it('lists the caller own offers and notices, scoped to the authenticated user', async () => {
    const { res, json } = makeRes();
    await call(listHandler, req('GET'), res);
    expect(h.listOffers).toHaveBeenCalledWith('recipient', expect.anything());
    expect(h.listNotices).toHaveBeenCalledWith('recipient', expect.anything());
    expect(json).toHaveBeenCalledWith({ data: { offers: [{ id: 'offer1' }], notices: [{ dataLakeId: 'lake2' }] } });
  });

  it('accepts in a transaction as the caller, then emails the offerer', async () => {
    const { res, json } = makeRes();
    await call(acceptHandler, req('POST', { offerId: 'offer1' }), res);
    expect(h.accept).toHaveBeenCalledWith('recipient', 'offer1', expect.anything());
    expect(h.inTransaction).toBe(1);
    expect(h.sendOfferEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'accepted', toUserId: 'creator', counterpartName: 'Rita' }),
      expect.anything()
    );
    expect(json).toHaveBeenCalledWith({ data: { id: 'offer1', dataLakeId: 'lake1', role: 'reader' } });
  });

  it('sends no email when the accept is refused', async () => {
    h.accept.mockRejectedValueOnce(new Error('Access offer not found'));
    await expect(call(acceptHandler, req('POST', { offerId: 'x' }), makeRes().res)).rejects.toThrow(/not found/);
    expect(h.sendOfferEmail).not.toHaveBeenCalled();
  });

  it('declines as the caller and emails the offerer', async () => {
    const { res, json } = makeRes();
    await call(declineHandler, req('POST', { offerId: 'offer1' }), res);
    expect(h.decline).toHaveBeenCalledWith('recipient', 'offer1', expect.anything());
    expect(h.sendOfferEmail).toHaveBeenCalledWith(expect.objectContaining({ kind: 'declined' }), expect.anything());
    expect(json).toHaveBeenCalledWith({ data: { id: 'offer1', status: 'declined' } });
  });

  it('keeps or leaves only the caller own grant', async () => {
    await call(myGrantHandler, req('POST', { id: 'lake2' }), makeRes().res);
    expect(h.keep).toHaveBeenCalledWith('recipient', 'lake2', expect.anything());
    await call(myGrantHandler, req('DELETE', { id: 'lake2' }), makeRes().res);
    expect(h.leave).toHaveBeenCalledWith('recipient', 'lake2', expect.anything());
    expect(h.inTransaction).toBe(1);
  });
});

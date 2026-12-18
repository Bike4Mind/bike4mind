import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  listLakeOwnershipOffersForRecipient: vi.fn(),
  acceptLakeOwnershipOffer: vi.fn(),
  declineLakeOwnershipOffer: vi.fn(),
  sendEmail: vi.fn(),
  toAccessContext: vi.fn(async () => ({ userId: 'recipient', isAdmin: false, administeredOrgIds: [] })),
  inTransaction: [] as string[],
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => {
    const routes: Record<string, (req: unknown, res: unknown) => unknown> = {};
    const chain = Object.assign((req: { method?: string }, res: unknown) => routes[req.method ?? 'POST']?.(req, res), {
      use: () => chain,
      get: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.GET = fns[fns.length - 1]), chain),
      post: (...fns: ((req: unknown, res: unknown) => unknown)[]) => ((routes.POST = fns[fns.length - 1]), chain),
    });
    return chain;
  },
}));
vi.mock('@bike4mind/server-utils/middlewares/featureFlag', () => ({ requireFeatureEnabled: () => () => {} }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: {
    listLakeOwnershipOffersForRecipient: h.listLakeOwnershipOffersForRecipient,
    acceptLakeOwnershipOffer: h.acceptLakeOwnershipOffer,
    declineLakeOwnershipOffer: h.declineLakeOwnershipOffer,
    // See the sibling transfer-ownership route test: the real renderer is pure, and these tests
    // assert WHO was emailed, not the copy (covered by renderOwnershipOfferEmail.test.ts).
    renderOwnershipOfferEmail: (input: { kind: string }) => ({
      subject:
        input.kind === 'offered' ? 'You have been offered ownership of "Lake One"' : `Ownership offer ${input.kind}`,
      html: '',
    }),
  },
}));
vi.mock('@bike4mind/database', () => ({
  withTransaction: async (fn: () => unknown) => {
    h.inTransaction.push('enter');
    try {
      return await fn();
    } finally {
      h.inTransaction.push('exit');
    }
  },
  dataLakeRepository: { findById: vi.fn().mockResolvedValue({ id: 'lake-oid-1', name: 'Lake One' }) },
  dataLakeAccessGrantRepository: {},
  dataLakeOwnershipOfferRepository: {},
  dataLakeGrantOfferRepository: {},
  // Keyed by id: the accept route mails the offerer AND each demoted owner, and every one of them
  // resolves through this same `findById`. A single canned address makes "who was mailed" unassertable.
  userRepository: { findById: vi.fn(async (id: string) => ({ id, email: `${id}@example.com` })) },
  organizationRepository: {},
  lakeConfigChangeEventRepository: { record: vi.fn().mockResolvedValue({}) },
  adminSettingsRepository: {},
}));
// Modules that import these from the subpath have to see the same mocks as the root importers.
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    adminSettingsRepository: root.adminSettingsRepository,
  };
});
vi.mock('@bike4mind/database/models/ai/LakeConfigChangeEventModel', async () => {
  const root = await import('@bike4mind/database');
  return {
    lakeConfigChangeEventRepository: root.lakeConfigChangeEventRepository,
  };
});
vi.mock('@bike4mind/server-utils/utils/mailer/queuedMailer', () => ({ queuedMailer: { sendEmail: h.sendEmail } }));
vi.mock('@bike4mind/server-utils/dataLakes/toAccessContext', () => ({ toAccessContext: h.toAccessContext }));

import offersHandler from '../index';
import acceptHandler from '../[offerId]/accept';
import declineHandler from '../[offerId]/decline';

const makeRes = () => {
  const json = vi.fn();
  return { res: { json, status: vi.fn(() => ({ json })) } as never, json };
};
const req = (method: string, query: Record<string, string> = {}) =>
  ({ method, query, user: { id: 'recipient', name: 'Rita Recipient' } }) as never;
const call = (handler: unknown, r: unknown, res: unknown) =>
  (handler as (req: unknown, res: unknown) => Promise<void>)(r, res);

const OFFER = {
  id: 'offer-1',
  dataLakeId: 'lake-oid-1',
  offeredByUserId: 'creator',
  recipientUserId: 'recipient',
  status: 'pending',
  expiresAt: new Date('2026-10-01T00:00:00Z'),
  priorOwnerUserIds: ['creator'],
  offeredVia: 'creator',
};

describe('GET /api/data-lakes/ownership-offers', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists the CALLER pending offers', async () => {
    h.listLakeOwnershipOffersForRecipient.mockResolvedValue([
      { id: 'offer-1', dataLakeId: 'lake-oid-1', lakeName: 'Lake One', expiresAt: OFFER.expiresAt },
    ]);
    const { res, json } = makeRes();

    await call(offersHandler, req('GET'), res);

    expect(h.listLakeOwnershipOffersForRecipient).toHaveBeenCalledWith('recipient', expect.anything());
    expect(json).toHaveBeenCalledWith({ data: [expect.objectContaining({ id: 'offer-1' })] });
  });
});

describe('POST /api/data-lakes/ownership-offers/:offerId/accept', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.toAccessContext.mockResolvedValue({ userId: 'recipient', isAdmin: false, administeredOrgIds: [] });
    h.acceptLakeOwnershipOffer.mockResolvedValue({
      newOwnerUserId: 'recipient',
      demotedUserIds: ['creator'],
      offer: OFFER,
    });
  });

  it('accepts as the AUTHENTICATED recipient and returns the applied transfer', async () => {
    h.inTransaction.length = 0;
    h.acceptLakeOwnershipOffer.mockImplementation(async () => {
      h.inTransaction.push('accept');
      return { newOwnerUserId: 'recipient', demotedUserIds: ['creator'], offer: OFFER };
    });
    const { res, json } = makeRes();

    await call(acceptHandler, req('POST', { offerId: 'offer-1' }), res);

    expect(h.acceptLakeOwnershipOffer).toHaveBeenCalledWith(
      'recipient',
      'offer-1',
      expect.objectContaining({ db: expect.anything() })
    );
    // The resolution and the grant writes are one transaction.
    expect(h.inTransaction).toEqual(['enter', 'accept', 'exit']);
    expect(json).toHaveBeenCalledWith({ data: { newOwnerUserId: 'recipient', demotedUserIds: ['creator'] } });
  });

  it('emails the offerer after commit', async () => {
    const { res } = makeRes();
    await call(acceptHandler, req('POST', { offerId: 'offer-1' }), res);
    expect(h.sendEmail).toHaveBeenCalledWith(
      'creator@example.com',
      expect.objectContaining({ subject: expect.stringContaining('accepted') })
    );
  });

  it('also emails a demoted prior owner who is not the offerer', async () => {
    // An org admin can offer a lake the owner controls; when the recipient accepts, that
    // owner is demoted and must be told.
    h.acceptLakeOwnershipOffer.mockResolvedValue({
      newOwnerUserId: 'recipient',
      demotedUserIds: ['prior-owner'],
      offer: OFFER,
    });
    const { res } = makeRes();

    await call(acceptHandler, req('POST', { offerId: 'offer-1' }), res);

    // One to the offerer, one to the demoted prior owner - each at their OWN address, so a mutation
    // that sends both to one person (or to the wrong person) fails here.
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
    expect(h.sendEmail).toHaveBeenCalledWith('creator@example.com', expect.anything());
    expect(h.sendEmail).toHaveBeenCalledWith('prior-owner@example.com', expect.anything());
  });

  it('does not double-email the offerer when they are also a demoted prior owner', async () => {
    // The offerer is skipped in the demotion loop: they already got the mail above.
    h.acceptLakeOwnershipOffer.mockResolvedValue({
      newOwnerUserId: 'recipient',
      demotedUserIds: ['creator'],
      offer: OFFER,
    });
    const { res } = makeRes();

    await call(acceptHandler, req('POST', { offerId: 'offer-1' }), res);

    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail).toHaveBeenCalledWith('creator@example.com', expect.anything());
  });

  it('propagates the not-found refusal for a non-recipient', async () => {
    h.acceptLakeOwnershipOffer.mockRejectedValue(new Error('Ownership offer not found'));
    const { res } = makeRes();
    await expect(call(acceptHandler, req('POST', { offerId: 'offer-1' }), res)).rejects.toThrow(/not found/i);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

describe('POST /api/data-lakes/ownership-offers/:offerId/decline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.toAccessContext.mockResolvedValue({ userId: 'recipient', isAdmin: false, administeredOrgIds: [] });
    h.declineLakeOwnershipOffer.mockResolvedValue({ ...OFFER, status: 'declined' });
  });

  it('declines as the authenticated recipient and returns the closed offer', async () => {
    const { res, json } = makeRes();
    await call(declineHandler, req('POST', { offerId: 'offer-1' }), res);
    expect(h.declineLakeOwnershipOffer).toHaveBeenCalledWith('recipient', 'offer-1', expect.anything());
    expect(json).toHaveBeenCalledWith({ data: { id: 'offer-1', status: 'declined' } });
  });

  it('emails the offerer after commit, and never on a refusal', async () => {
    const { res } = makeRes();
    await call(declineHandler, req('POST', { offerId: 'offer-1' }), res);
    expect(h.sendEmail).toHaveBeenCalledWith(
      'creator@example.com',
      expect.objectContaining({ subject: expect.stringContaining('declined') })
    );

    h.sendEmail.mockClear();
    h.declineLakeOwnershipOffer.mockRejectedValue(new Error('Ownership offer not found'));
    await expect(call(declineHandler, req('POST', { offerId: 'offer-x' }), makeRes().res)).rejects.toThrow(
      /not found/i
    );
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi } from 'vitest';
import type { IDataLakeAccessGrantDocument, IDataLakeDocument, IDataLakeGrantOfferDocument } from '@bike4mind/common';
import {
  acceptLakeGrantOffer,
  cancelLakeGrantOffer,
  createLakeGrantOffer,
  declineLakeGrantOffer,
  grantNeedsRecipientConsent,
  keepLakeGrant,
  leaveLakeGrant,
  listLakeGrantNoticesForRecipient,
  listLakeGrantOffersForRecipient,
} from './lakeGrantOffer';

const lake = (over: Partial<IDataLakeDocument> = {}): IDataLakeDocument =>
  ({
    id: 'lake1',
    name: 'Lake One',
    createdByUserId: 'creator',
    organizationId: 'org1',
    status: 'active',
    ...over,
  }) as IDataLakeDocument;

const grant = (over: Partial<IDataLakeAccessGrantDocument>): IDataLakeAccessGrantDocument =>
  ({
    dataLakeId: 'lake1',
    principalType: 'user',
    principalId: 'recipient',
    role: 'reader',
    grantedByUserId: 'creator',
    ...over,
  }) as IDataLakeAccessGrantDocument;

const offerRow = (over: Partial<IDataLakeGrantOfferDocument> = {}): IDataLakeGrantOfferDocument =>
  ({
    id: 'offer1',
    dataLakeId: 'lake1',
    organizationId: 'org1',
    offeredByUserId: 'creator',
    recipientUserId: 'recipient',
    role: 'reader',
    grantExpiresAt: null,
    status: 'pending',
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    resolvedAt: null,
    ...over,
  }) as IDataLakeGrantOfferDocument;

const makeAdapters = (
  over: {
    offer?: IDataLakeGrantOfferDocument | null;
    lakeDoc?: IDataLakeDocument | null;
    grants?: IDataLakeAccessGrantDocument[];
    existing?: IDataLakeAccessGrantDocument | null;
    principalGrants?: IDataLakeAccessGrantDocument[];
    offerer?: { id: string; isAdmin?: boolean } | null;
    administeredOrgIds?: string[];
    membershipOrgIds?: string[];
    resolveTo?: IDataLakeGrantOfferDocument | null;
    acknowledged?: boolean;
    pendingForRecipient?: IDataLakeGrantOfferDocument[];
  } = {}
) => {
  const upsertGrant = vi.fn(async (input: Record<string, unknown>) => grant(input as never));
  const removeGrant = vi.fn(async () => true);
  const acknowledgeGrant = vi.fn(async () => over.acknowledged !== false);
  const record = vi.fn(async () => ({ id: 'evt' }));
  const update = vi.fn(async () => lake());
  const resolve = vi.fn(async (id: string, toStatus: string) =>
    over.resolveTo === undefined ? offerRow({ id, status: toStatus as never }) : over.resolveTo
  );
  const create = vi.fn(async (input: Record<string, unknown>) => offerRow(input as never));
  const findPendingFor = vi.fn(async () => null as IDataLakeGrantOfferDocument | null);
  const expirePendingFor = vi.fn(async () => 0);
  return {
    upsertGrant,
    removeGrant,
    acknowledgeGrant,
    record,
    resolve,
    create,
    findPendingFor,
    adapters: {
      db: {
        dataLakes: { findById: vi.fn(async () => (over.lakeDoc === undefined ? lake() : over.lakeDoc)), update },
        dataLakeAccessGrants: {
          findGrant: vi.fn(async () => over.existing ?? null),
          upsertGrant,
          removeGrant,
          acknowledgeGrant,
          listByLake: vi.fn(async () => over.grants ?? []),
          listByPrincipal: vi.fn(async () => over.principalGrants ?? []),
        },
        users: {
          findById: vi.fn(async () => (over.offerer === undefined ? { id: 'creator', isAdmin: false } : over.offerer)),
          findByIds: vi.fn(async (ids: string[]) => ids.map(id => ({ id, name: `${id}-name` }))),
        },
        organizations: {
          findIdsWithAdminRights: vi.fn(async () => over.administeredOrgIds ?? []),
          findMembershipOrgIds: vi.fn(async () => over.membershipOrgIds ?? []),
        },
        grantOffers: {
          create,
          findById: vi.fn(async () => (over.offer === undefined ? offerRow() : over.offer)),
          findPendingFor,
          listPendingForLake: vi.fn(async () => []),
          listPendingForRecipient: vi.fn(async () => over.pendingForRecipient ?? []),
          expirePendingFor,
          resolve,
        },
        lakeConfigChangeEvents: { record },
      },
    } as never,
  };
};

describe('grantNeedsRecipientConsent', () => {
  const db = (orgIds: string[]) => ({ organizations: { findMembershipOrgIds: vi.fn(async () => orgIds) } });

  it('is instant for a member of the lake organization', async () => {
    expect(await grantNeedsRecipientConsent(lake(), 'creator', 'u1', 'curator', undefined, db(['org1']))).toBe(false);
  });

  it('needs consent from a user outside the lake organization', async () => {
    expect(await grantNeedsRecipientConsent(lake(), 'creator', 'u1', 'reader', undefined, db(['org2']))).toBe(true);
  });

  it('needs consent on a personal lake', async () => {
    expect(
      await grantNeedsRecipientConsent(
        lake({ organizationId: undefined }),
        'creator',
        'u1',
        'reader',
        undefined,
        db([])
      )
    ).toBe(true);
  });

  it('is instant for the actor granting themselves', async () => {
    expect(await grantNeedsRecipientConsent(lake(), 'u1', 'u1', 'reader', undefined, db([]))).toBe(false);
  });

  it('is instant for a change that confers nothing new, but not for reader -> curator', async () => {
    expect(await grantNeedsRecipientConsent(lake(), 'creator', 'u1', 'reader', 'curator', db([]))).toBe(false);
    expect(await grantNeedsRecipientConsent(lake(), 'creator', 'u1', 'reader', 'reader', db([]))).toBe(false);
    expect(await grantNeedsRecipientConsent(lake(), 'creator', 'u1', 'curator', 'reader', db([]))).toBe(true);
  });
});

describe('createLakeGrantOffer', () => {
  it('replaces a live offer to the same recipient rather than refusing', async () => {
    const { adapters, create, resolve, findPendingFor } = makeAdapters();
    findPendingFor.mockResolvedValueOnce(offerRow({ id: 'old' }));
    const db = (adapters as { db: Parameters<typeof createLakeGrantOffer>[3] }).db;
    await createLakeGrantOffer(
      { userId: 'creator', isAdmin: false },
      lake(),
      { recipientUserId: 'recipient', role: 'reader', grantExpiresAt: null },
      db
    );
    expect(resolve).toHaveBeenCalledWith('old', 'cancelled');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ recipientUserId: 'recipient', status: 'pending' }));
  });
});

describe('acceptLakeGrantOffer', () => {
  it('writes the grant as the offerer, acknowledged, and audits it', async () => {
    const { adapters, upsertGrant, record, resolve } = makeAdapters();
    await acceptLakeGrantOffer('recipient', 'offer1', adapters);
    expect(resolve).toHaveBeenCalledWith('offer1', 'accepted');
    expect(upsertGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        principalId: 'recipient',
        role: 'reader',
        grantedByUserId: 'creator',
        recipientAcknowledgedAt: expect.any(Date),
      })
    );
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ action: 'grant-access' }));
  });

  it('refuses a non-recipient with a not-found', async () => {
    const { adapters, upsertGrant } = makeAdapters();
    await expect(acceptLakeGrantOffer('someone-else', 'offer1', adapters)).rejects.toThrow(/not found/i);
    expect(upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses an expired offer', async () => {
    const { adapters } = makeAdapters({ offer: offerRow({ expiresAt: new Date(Date.now() - 1000) }) });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/expired/i);
  });

  it('refuses when the lake has been deleted', async () => {
    const { adapters } = makeAdapters({ lakeDoc: lake({ status: 'deleted' }) });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/no longer exists/i);
  });

  it('refuses when the lake moved organization', async () => {
    const { adapters } = makeAdapters({ lakeDoc: lake({ organizationId: 'org2' }) });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/different organization/i);
  });

  it('refuses when the offerer can no longer manage the lake', async () => {
    const { adapters, upsertGrant } = makeAdapters({ lakeDoc: lake({ createdByUserId: 'other' }) });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/can no longer share/i);
    expect(upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses a curator offer whose offerer now holds only a curator grant', async () => {
    const { adapters } = makeAdapters({
      offer: offerRow({ role: 'curator', offeredByUserId: 'cur' }),
      grants: [grant({ principalId: 'cur', role: 'curator' })],
    });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/curator access/i);
  });

  it('refuses when another caller already resolved the offer', async () => {
    const { adapters, upsertGrant } = makeAdapters({ resolveTo: null });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/no longer open/i);
    expect(upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses a reader offer over a curator grant made since, leaving the grant alone', async () => {
    const { adapters, upsertGrant, resolve } = makeAdapters({ existing: grant({ role: 'curator' }) });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/already have curator/i);
    expect(resolve).not.toHaveBeenCalled();
    expect(upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses a curator offer with an expiry over a permanent curator grant', async () => {
    const { adapters, upsertGrant, resolve } = makeAdapters({
      offer: offerRow({ role: 'curator', grantExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) }),
      existing: grant({ role: 'curator', expiresAt: null }),
    });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/longer-lasting access/i);
    expect(resolve).not.toHaveBeenCalled();
    expect(upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses a curator offer that expires before the active curator grant does', async () => {
    const { adapters } = makeAdapters({
      offer: offerRow({ role: 'curator', grantExpiresAt: new Date(Date.now() + 1 * 24 * 60 * 60 * 1000) }),
      existing: grant({ role: 'curator', expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) }),
    });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/longer-lasting access/i);
  });

  it('still accepts a curator offer that extends or removes the expiry of an active curator grant', async () => {
    const soon = new Date(Date.now() + 1 * 24 * 60 * 60 * 1000);
    const later = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const extend = makeAdapters({
      offer: offerRow({ role: 'curator', grantExpiresAt: later }),
      existing: grant({ role: 'curator', expiresAt: soon }),
    });
    await acceptLakeGrantOffer('recipient', 'offer1', extend.adapters);
    expect(extend.upsertGrant).toHaveBeenCalledWith(expect.objectContaining({ role: 'curator', expiresAt: later }));

    const permanent = makeAdapters({
      offer: offerRow({ role: 'curator', grantExpiresAt: null }),
      existing: grant({ role: 'curator', expiresAt: soon }),
    });
    await acceptLakeGrantOffer('recipient', 'offer1', permanent.adapters);
    expect(permanent.upsertGrant).toHaveBeenCalledWith(expect.objectContaining({ role: 'curator', expiresAt: null }));
  });

  it('refuses to re-role an owner', async () => {
    const { adapters } = makeAdapters({ existing: grant({ role: 'owner' }) });
    await expect(acceptLakeGrantOffer('recipient', 'offer1', adapters)).rejects.toThrow(/already own/i);
  });
});

describe('declineLakeGrantOffer', () => {
  it('closes the offer without touching grants', async () => {
    const { adapters, upsertGrant, resolve } = makeAdapters();
    const declined = await declineLakeGrantOffer('recipient', 'offer1', adapters);
    expect(declined.status).toBe('declined');
    expect(resolve).toHaveBeenCalledWith('offer1', 'declined');
    expect(upsertGrant).not.toHaveBeenCalled();
  });

  it('refuses a non-recipient with a not-found', async () => {
    const { adapters } = makeAdapters();
    await expect(declineLakeGrantOffer('x', 'offer1', adapters)).rejects.toThrow(/not found/i);
  });
});

describe('cancelLakeGrantOffer', () => {
  const loadLake = () => vi.fn(async () => ({ lake: lake(), grants: [] }));

  it('lets a manager withdraw an offer on their lake', async () => {
    const { adapters, resolve } = makeAdapters({ offer: offerRow({ offeredByUserId: 'someoneElse' }) });
    const load = loadLake();
    await cancelLakeGrantOffer({ userId: 'creator', isAdmin: false }, 'lake1', 'offer1', load, adapters);
    expect(load).toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith('offer1', 'cancelled');
  });

  it('lets the offerer withdraw without the lake access gate, which they may no longer pass', async () => {
    const { adapters, resolve } = makeAdapters({ offer: offerRow({ offeredByUserId: 'gone' }) });
    const load = vi.fn(async () => {
      throw new Error('Data lake not found');
    });
    await cancelLakeGrantOffer({ userId: 'gone', isAdmin: false }, 'lake1', 'offer1', load, adapters);
    expect(load).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith('offer1', 'cancelled');
  });

  it('refuses a non-manager who did not make the offer', async () => {
    const { adapters } = makeAdapters();
    await expect(
      cancelLakeGrantOffer({ userId: 'rdr', isAdmin: false }, 'lake1', 'offer1', loadLake(), adapters)
    ).rejects.toThrow(/permission/i);
  });

  it('refuses an offer that belongs to another lake', async () => {
    const { adapters } = makeAdapters({ offer: offerRow({ dataLakeId: 'lake2' }) });
    await expect(
      cancelLakeGrantOffer({ userId: 'creator', isAdmin: false }, 'lake1', 'offer1', loadLake(), adapters)
    ).rejects.toThrow(/not found/i);
  });
});

describe('listLakeGrantOffersForRecipient', () => {
  it('drops offers whose lake is gone and names the offerer', async () => {
    const { adapters } = makeAdapters({ pendingForRecipient: [offerRow()] });
    const offers = await listLakeGrantOffersForRecipient('recipient', adapters);
    expect(offers).toEqual([
      expect.objectContaining({ id: 'offer1', lakeName: 'Lake One', role: 'reader', offeredByName: 'creator-name' }),
    ]);

    const gone = makeAdapters({ pendingForRecipient: [offerRow()], lakeDoc: null });
    expect(await listLakeGrantOffersForRecipient('recipient', gone.adapters)).toEqual([]);
  });
});

describe('listLakeGrantNoticesForRecipient', () => {
  it('lists unacknowledged grants on lakes outside the user organizations', async () => {
    const { adapters } = makeAdapters({ principalGrants: [grant({})], membershipOrgIds: ['org2'] });
    expect(await listLakeGrantNoticesForRecipient('recipient', adapters)).toEqual([
      { dataLakeId: 'lake1', lakeName: 'Lake One', role: 'reader', grantedByName: 'creator-name' },
    ]);
  });

  it('skips same-org, acknowledged and owner grants', async () => {
    const sameOrg = makeAdapters({ principalGrants: [grant({})], membershipOrgIds: ['org1'] });
    expect(await listLakeGrantNoticesForRecipient('recipient', sameOrg.adapters)).toEqual([]);

    const acked = makeAdapters({ principalGrants: [grant({ recipientAcknowledgedAt: new Date() })] });
    expect(await listLakeGrantNoticesForRecipient('recipient', acked.adapters)).toEqual([]);

    const owner = makeAdapters({ principalGrants: [grant({ role: 'owner' })] });
    expect(await listLakeGrantNoticesForRecipient('recipient', owner.adapters)).toEqual([]);
  });
});

describe('grant offer read failures', () => {
  it.each([
    ['offers', 'lake'],
    ['offers', 'user'],
    ['notices', 'lake'],
    ['notices', 'user'],
  ] as const)(
    'propagates a failed %s %s lookup instead of reporting an empty or incomplete list',
    async (kind, lookup) => {
      const { adapters } = makeAdapters({ pendingForRecipient: [offerRow()], principalGrants: [grant({})] });
      const db = (adapters as Parameters<typeof listLakeGrantOffersForRecipient>[1]).db;
      const failure = new Error('database unavailable');
      if (lookup === 'lake') vi.spyOn(db.dataLakes, 'findById').mockRejectedValueOnce(failure);
      else vi.spyOn(db.users, 'findByIds').mockRejectedValueOnce(failure);
      const read = kind === 'offers' ? listLakeGrantOffersForRecipient : listLakeGrantNoticesForRecipient;
      await expect(read('recipient', adapters)).rejects.toBe(failure);
    }
  );
});

describe('keepLakeGrant / leaveLakeGrant', () => {
  it('keep stamps the acknowledgement', async () => {
    const { adapters, acknowledgeGrant } = makeAdapters();
    await keepLakeGrant('recipient', 'lake1', adapters);
    expect(acknowledgeGrant).toHaveBeenCalledWith('lake1', 'user', 'recipient', expect.any(Date));
  });

  it('keep refuses when there is no grant', async () => {
    const { adapters } = makeAdapters({ acknowledged: false });
    await expect(keepLakeGrant('recipient', 'lake1', adapters)).rejects.toThrow(/no access grant/i);
  });

  it('leave removes the grant and audits a revoke by the recipient', async () => {
    const { adapters, removeGrant, record } = makeAdapters({ existing: grant({}) });
    await leaveLakeGrant('recipient', 'lake1', adapters);
    expect(removeGrant).toHaveBeenCalledWith('lake1', 'user', 'recipient');
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'revoke-access', principalKind: 'user', principalId: 'recipient' })
    );
  });

  it('leave refuses an owner grant', async () => {
    const { adapters, removeGrant } = makeAdapters({ existing: grant({ role: 'owner' }) });
    await expect(leaveLakeGrant('recipient', 'lake1', adapters)).rejects.toThrow(/transfer ownership/i);
    expect(removeGrant).not.toHaveBeenCalled();
  });
});

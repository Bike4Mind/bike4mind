import type {
  DataLakeAccessRole,
  DataLakeGrantOfferRole,
  IDataLakeAccessGrantDocument,
  IDataLakeAccessGrantRepository,
  IDataLakeDocument,
  IDataLakeGrantOfferDocument,
  IDataLakeGrantOfferRepository,
  IDataLakeRepository,
  IOrganizationRepository,
  IUserRepository,
  LakeGrantNotice,
  LakeGrantOfferSummary,
  LakePendingGrantOffer,
} from '@bike4mind/common';
import { DATA_LAKE_GRANT_OFFER_TTL_DAYS } from '@bike4mind/common';
import { BadRequestError, ForbiddenError, NotFoundError, normalizeId } from '@bike4mind/utils';
import { canManageLake, type LakeGrant, type ManageActor } from './manageRule';
import { grantChange } from './diffLakeConfig';
import { lakeConfigWriteStamp } from './lakeConfigWriteStamp';
import { refuseOwnerGrantChange } from './lakeGrantWriteRule';
import { recordLakeConfigChange, type LakeConfigAuditAdapters } from './recordLakeConfigChange';

/**
 * Everything the grant-offer lifecycle reads or writes: one shape for every entry point, the same
 * choice `LakeOwnershipOfferAdapters` makes.
 */
export interface LakeGrantOfferAdapters extends LakeConfigAuditAdapters {
  db: LakeConfigAuditAdapters['db'] & {
    dataLakes: Pick<IDataLakeRepository, 'findById' | 'update'>;
    dataLakeAccessGrants: Pick<
      IDataLakeAccessGrantRepository,
      'findGrant' | 'upsertGrant' | 'removeGrant' | 'listByLake' | 'listByPrincipal' | 'acknowledgeGrant'
    >;
    users: Pick<IUserRepository, 'findById' | 'findByIds'>;
    organizations: Pick<IOrganizationRepository, 'findIdsWithAdminRights' | 'findMembershipOrgIds'>;
    grantOffers: Pick<
      IDataLakeGrantOfferRepository,
      | 'create'
      | 'findById'
      | 'findPendingFor'
      | 'listPendingForLake'
      | 'listPendingForRecipient'
      | 'expirePendingFor'
      | 'resolve'
    >;
    lakeConfigChangeEvents: NonNullable<LakeConfigAuditAdapters['db']['lakeConfigChangeEvents']>;
  };
}

const OFFER_CLOSED = 'This access offer is no longer open';
const OFFER_NOT_FOUND = 'Access offer not found';
// A lake on its way out can take no new grant; the purge sweep would orphan it.
const GONE_LAKE_STATUSES = new Set(['deleting', 'deleted', 'purging']);

const toLakeGrants = (rows: IDataLakeAccessGrantDocument[]): LakeGrant[] =>
  rows.map(g => ({ principalType: g.principalType, principalId: g.principalId, role: g.role }));

/**
 * Whether a user grant on `lake` for `recipientUserId` lands at once or needs the recipient's
 * consent. Instant inside the lake's own organization, for the actor granting themselves, and for a
 * change that confers nothing new on a grant the recipient already holds (a downgrade, a same-role
 * re-grant, an expiry move). Anything else - a new cross-org grant, or reader to curator - is offered.
 */
export async function grantNeedsRecipientConsent(
  lake: Pick<IDataLakeDocument, 'organizationId'>,
  actorUserId: string,
  recipientUserId: string,
  requestedRole: DataLakeAccessRole,
  activeExistingRole: DataLakeAccessRole | undefined,
  db: { organizations: Pick<IOrganizationRepository, 'findMembershipOrgIds'> }
): Promise<boolean> {
  if (recipientUserId === actorUserId) return false;
  if (activeExistingRole && !(activeExistingRole === 'reader' && requestedRole === 'curator')) return false;
  const lakeOrg = normalizeId(lake.organizationId);
  if (!lakeOrg) return true;
  const memberships = await db.organizations.findMembershipOrgIds(recipientUserId);
  return !memberships.includes(lakeOrg);
}

export interface CreateLakeGrantOfferInput {
  recipientUserId: string;
  role: DataLakeGrantOfferRole;
  grantExpiresAt: Date | null;
}

/**
 * Record a pending grant offer. A live offer to the same recipient is replaced, so a manager who
 * re-sends with a different role or expiry is not told to cancel first.
 */
export async function createLakeGrantOffer(
  actor: ManageActor,
  lake: Pick<IDataLakeDocument, 'id' | 'organizationId'>,
  input: CreateLakeGrantOfferInput,
  db: { grantOffers: Pick<IDataLakeGrantOfferRepository, 'create' | 'findPendingFor' | 'expirePendingFor' | 'resolve'> }
): Promise<IDataLakeGrantOfferDocument> {
  const now = new Date();
  await db.grantOffers.expirePendingFor(lake.id, input.recipientUserId, now);
  const live = await db.grantOffers.findPendingFor(lake.id, input.recipientUserId);
  if (live) await db.grantOffers.resolve(live.id, 'cancelled');

  try {
    return await db.grantOffers.create({
      dataLakeId: lake.id,
      organizationId: normalizeId(lake.organizationId) ?? null,
      offeredByUserId: actor.userId,
      recipientUserId: input.recipientUserId,
      role: input.role,
      grantExpiresAt: input.grantExpiresAt,
      status: 'pending',
      expiresAt: new Date(now.getTime() + DATA_LAKE_GRANT_OFFER_TTL_DAYS * 24 * 60 * 60 * 1000),
      resolvedAt: null,
      ...(actor.auditPrincipal ? { auditPrincipal: actor.auditPrincipal } : {}),
    });
  } catch (err) {
    // E11000: a concurrent offer to the same recipient won the slot.
    if ((err as { code?: number }).code === 11000) {
      throw new BadRequestError('An access offer to this person is already pending');
    }
    throw err;
  }
}

async function loadLiveLake(dataLakeId: string, db: LakeGrantOfferAdapters['db']): Promise<IDataLakeDocument | null> {
  const lake = await db.dataLakes.findById(dataLakeId);
  if (!lake || GONE_LAKE_STATUSES.has(lake.status)) return null;
  return lake;
}

async function stampLake(lake: IDataLakeDocument, actor: ManageActor, db: LakeGrantOfferAdapters['db']) {
  const stamp = lakeConfigWriteStamp(actor);
  if (stamp.lastUpdatedByUserId) await db.dataLakes.update({ id: lake.id, ...stamp });
}

/**
 * Accept an offer as its RECIPIENT and write the grant. Re-checks at accept time that the offer is
 * open and unexpired, the lake still exists in the same organization, and the offerer can still
 * grant this role (manage rights, and for curator a rung other than their own curator grant). The
 * offer is resolved before the grant is written, so a concurrent accept loses; the route runs this
 * in one transaction so a failed write rolls the resolution back.
 */
export async function acceptLakeGrantOffer(
  recipientUserId: string,
  offerId: string,
  { db, logger }: LakeGrantOfferAdapters
): Promise<{ offer: IDataLakeGrantOfferDocument }> {
  const offer = await db.grantOffers.findById(offerId);
  if (!offer || offer.recipientUserId !== recipientUserId) throw new NotFoundError(OFFER_NOT_FOUND);
  if (offer.status !== 'pending') throw new BadRequestError(OFFER_CLOSED);
  const now = new Date();
  if (offer.expiresAt.getTime() <= now.getTime()) throw new BadRequestError('This access offer has expired');
  if (offer.grantExpiresAt && offer.grantExpiresAt.getTime() <= now.getTime()) {
    throw new BadRequestError('The access this offer was for has already expired');
  }

  const lake = await loadLiveLake(offer.dataLakeId, db);
  if (!lake) throw new BadRequestError('The data lake this offer is for no longer exists');
  if ((normalizeId(lake.organizationId) ?? null) !== (offer.organizationId ?? null)) {
    throw new BadRequestError(
      'The data lake has moved to a different organization since this offer was made, so it can no longer be accepted'
    );
  }

  const grants = toLakeGrants(await db.dataLakeAccessGrants.listByLake(lake.id, { activeAsOf: now }));
  const offerer = await db.users.findById(offer.offeredByUserId);
  const offererActor: ManageActor = {
    userId: offer.offeredByUserId,
    isAdmin: offerer?.isAdmin === true,
    administeredOrgIds: offerer ? await db.organizations.findIdsWithAdminRights(offer.offeredByUserId) : [],
    ...(offer.auditPrincipal ? { auditPrincipal: offer.auditPrincipal } : {}),
  };
  if (!offerer || !canManageLake(lake, offererActor, grants)) {
    throw new BadRequestError('The person who made this offer can no longer share this data lake');
  }
  if (offer.role === 'curator') {
    const withoutOwnCuratorGrant = grants.filter(
      g => !(g.principalType === 'user' && g.principalId === offer.offeredByUserId && g.role === 'curator')
    );
    if (!canManageLake(lake, offererActor, withoutOwnCuratorGrant)) {
      throw new BadRequestError('The person who made this offer can no longer grant curator access');
    }
  }

  const existing = await db.dataLakeAccessGrants.findGrant(lake.id, 'user', recipientUserId);
  const ownerRefusal = refuseOwnerGrantChange(existing);
  if (ownerRefusal) throw new BadRequestError('You already own this data lake');
  const lapsed = !!existing?.expiresAt && existing.expiresAt.getTime() <= now.getTime();
  // Accepting must never lower access: a reader offer cannot overwrite a curator grant made since.
  if (!lapsed && existing?.role === 'curator' && offer.role === 'reader') {
    throw new BadRequestError('You already have curator access to this data lake');
  }
  // Same role (or curator over a reader offer) must not shorten an active grant's expiry either.
  const roleNotRaised = existing?.role === offer.role || (existing?.role === 'curator' && offer.role === 'reader');
  const offerExpiry = offer.grantExpiresAt ?? null;
  const existingExpiry = existing?.expiresAt ?? null;
  const shortensExpiry =
    offerExpiry !== null && (existingExpiry === null || offerExpiry.getTime() < existingExpiry.getTime());
  if (!lapsed && existing && roleNotRaised && shortensExpiry) {
    throw new BadRequestError('You already have longer-lasting access to this data lake');
  }

  const accepted = await db.grantOffers.resolve(offer.id, 'accepted');
  if (!accepted) throw new BadRequestError(OFFER_CLOSED);

  const grantExpiresAt = offer.grantExpiresAt ?? null;
  const change = grantChange(
    'user',
    recipientUserId,
    lapsed ? undefined : existing?.role,
    offer.role,
    lapsed ? null : (existing?.expiresAt ?? null),
    grantExpiresAt
  );

  await db.dataLakeAccessGrants.upsertGrant({
    dataLakeId: lake.id,
    principalType: 'user',
    principalId: recipientUserId,
    role: offer.role,
    grantedByUserId: offer.offeredByUserId,
    expiresAt: grantExpiresAt,
    recipientAcknowledgedAt: now,
  });
  if (change) await stampLake(lake, offererActor, db);
  await recordLakeConfigChange(
    { actor: offererActor, lake, grants, action: 'grant-access', changes: [change].filter(c => c !== null) },
    { db, logger }
  );

  return { offer: accepted };
}

/** Close an offer the recipient does not want. No grant was written, so none is touched. */
export async function declineLakeGrantOffer(
  recipientUserId: string,
  offerId: string,
  { db }: Pick<LakeGrantOfferAdapters, 'db'>
): Promise<IDataLakeGrantOfferDocument> {
  const offer = await db.grantOffers.findById(offerId);
  if (!offer || offer.recipientUserId !== recipientUserId) throw new NotFoundError(OFFER_NOT_FOUND);
  const declined = await db.grantOffers.resolve(offer.id, 'declined');
  if (!declined) throw new BadRequestError(OFFER_CLOSED);
  return declined;
}

/**
 * Withdraw a pending offer on lake `dataLakeId`: open to the offerer and to anyone who manages the
 * lake. `loadLake` is the caller's access gate, run only for a non-offerer, so an offerer who has
 * since lost access to the lake can still take back their own offer.
 */
export async function cancelLakeGrantOffer(
  actor: ManageActor,
  dataLakeId: string,
  offerId: string,
  loadLake: () => Promise<{ lake: IDataLakeDocument; grants: LakeGrant[] }>,
  { db }: Pick<LakeGrantOfferAdapters, 'db'>
): Promise<IDataLakeGrantOfferDocument> {
  const offer = await db.grantOffers.findById(offerId);
  if (!offer || offer.dataLakeId !== dataLakeId || offer.status !== 'pending') {
    throw new NotFoundError(OFFER_NOT_FOUND);
  }
  const isOfferer = !!actor.userId && actor.userId === offer.offeredByUserId;
  const access = isOfferer ? undefined : await loadLake();
  if (access && !canManageLake(access.lake, actor, access.grants)) {
    throw new ForbiddenError('You do not have permission to manage access to this data lake');
  }
  const cancelled = await db.grantOffers.resolve(offer.id, 'cancelled');
  if (!cancelled) throw new BadRequestError(OFFER_CLOSED);
  // A manager's lake write conflicts with a concurrent authority revoke, forcing the gate to retry.
  // The offerer needs no current lake authority to withdraw their own offer.
  if (access) await stampLake(access.lake, actor, db);
  return cancelled;
}

/** The live offers on one lake, for its managers' access view. */
export async function listPendingLakeGrantOffers(
  dataLakeId: string,
  { db }: Pick<LakeGrantOfferAdapters, 'db'>
): Promise<LakePendingGrantOffer[]> {
  const offers = await db.grantOffers.listPendingForLake(dataLakeId, new Date());
  if (offers.length === 0) return [];
  const recipients = await db.users.findByIds(Array.from(new Set(offers.map(o => o.recipientUserId))));
  const names = new Map(recipients.map(u => [u.id, u.name || u.username]));
  return offers.map(o => {
    const recipientName = names.get(o.recipientUserId);
    return {
      id: o.id,
      recipientUserId: o.recipientUserId,
      ...(recipientName ? { recipientName } : {}),
      role: o.role,
      expiresAt: o.expiresAt,
    };
  });
}

/**
 * The recipient's own pending offers. Narrow on purpose: lake name, offerer name, role and the two
 * expiries - the recipient cannot read the lake yet.
 */
export async function listLakeGrantOffersForRecipient(
  recipientUserId: string,
  { db }: Pick<LakeGrantOfferAdapters, 'db'>
): Promise<LakeGrantOfferSummary[]> {
  const offers = await db.grantOffers.listPendingForRecipient(recipientUserId, new Date());
  if (offers.length === 0) return [];
  const lakes = await Promise.all(offers.map(o => loadLiveLake(o.dataLakeId, db)));
  const offerers = await db.users.findByIds(Array.from(new Set(offers.map(o => o.offeredByUserId))));
  const names = new Map(offerers.map(u => [u.id, u.name || u.username]));

  return offers.flatMap((offer, i) => {
    const lake = lakes[i];
    if (!lake) return [];
    const offeredByName = names.get(offer.offeredByUserId);
    return [
      {
        id: offer.id,
        dataLakeId: lake.id,
        lakeName: lake.name,
        role: offer.role,
        ...(offeredByName ? { offeredByName } : {}),
        expiresAt: offer.expiresAt,
        grantExpiresAt: offer.grantExpiresAt ?? null,
      },
    ];
  });
}

/**
 * Grants the user holds on lakes outside every organization they belong to, which they never
 * agreed to: made before grant offers existed. Each is listed until the user keeps or leaves it.
 */
export async function listLakeGrantNoticesForRecipient(
  userId: string,
  { db }: Pick<LakeGrantOfferAdapters, 'db'>
): Promise<LakeGrantNotice[]> {
  const rows = (await db.dataLakeAccessGrants.listByPrincipal('user', userId, { activeAsOf: new Date() })).filter(
    g => g.role !== 'owner' && !g.recipientAcknowledgedAt
  );
  if (rows.length === 0) return [];

  const memberships = new Set(await db.organizations.findMembershipOrgIds(userId));
  const lakes = await Promise.all(rows.map(g => loadLiveLake(g.dataLakeId, db)));
  const granters = await db.users.findByIds(Array.from(new Set(rows.map(g => g.grantedByUserId))));
  const names = new Map(granters.map(u => [u.id, u.name || u.username]));

  return rows.flatMap((grant, i) => {
    const lake = lakes[i];
    if (!lake || lake.createdByUserId === userId) return [];
    const lakeOrg = normalizeId(lake.organizationId);
    if (lakeOrg && memberships.has(lakeOrg)) return [];
    const grantedByName = grant.grantedByUserId === userId ? undefined : names.get(grant.grantedByUserId);
    return [
      {
        dataLakeId: lake.id,
        lakeName: lake.name,
        role: grant.role as DataLakeGrantOfferRole,
        ...(grantedByName ? { grantedByName } : {}),
      },
    ];
  });
}

/** The recipient keeps a grant they were given without being asked; its notice stops showing. */
export async function keepLakeGrant(
  userId: string,
  dataLakeId: string,
  { db }: Pick<LakeGrantOfferAdapters, 'db'>
): Promise<void> {
  const kept = await db.dataLakeAccessGrants.acknowledgeGrant(dataLakeId, 'user', userId, new Date());
  if (!kept) throw new NotFoundError('You have no access grant on this data lake');
}

/**
 * The recipient removes their own reader or curator grant. Not open to an owner grant: ownership
 * moves only through a transfer. Audited as a revoke attributed to the recipient.
 */
export async function leaveLakeGrant(
  userId: string,
  dataLakeId: string,
  { db, logger }: LakeGrantOfferAdapters
): Promise<void> {
  const existing = await db.dataLakeAccessGrants.findGrant(dataLakeId, 'user', userId);
  if (!existing) throw new NotFoundError('You have no access grant on this data lake');
  const refusal = refuseOwnerGrantChange(existing);
  if (refusal) throw new BadRequestError('You own this data lake; transfer ownership instead of leaving it');

  const removed = await db.dataLakeAccessGrants.removeGrant(dataLakeId, 'user', userId);
  if (!removed) return;

  const lake = await db.dataLakes.findById(dataLakeId);
  if (!lake) return;
  const actor: ManageActor = { userId, isAdmin: false };
  await stampLake(lake, actor, db);
  await recordLakeConfigChange(
    {
      actor,
      lake,
      grants: toLakeGrants([existing]),
      action: 'revoke-access',
      changes: [grantChange('user', userId, existing.role, undefined, existing.expiresAt ?? null)].filter(
        c => c !== null
      ),
    },
    { db, logger }
  );
}

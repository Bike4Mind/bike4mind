import { z } from 'zod';
import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';
import { LAKE_CONFIG_CHANGE_PRINCIPAL_KINDS } from './LakeConfigChangeEventTypes';

// -- Data Lake Grant Offer -------------------------------------------------------------------
//
// A reader or curator grant for a user OUTSIDE the lake's organization (or on a personal lake) is
// not written directly: the grant door records one of these instead, and the grant lands only when
// the recipient accepts. A curator grant also carries the lake's system prompt into the holder's
// turns, so access the recipient never asked for is not just a surprising row in a list. Same-org
// grants stay instant. Modelled on DataLakeOwnershipOffer; types live here because the services
// that drive it cannot import @bike4mind/database.

export const DATA_LAKE_GRANT_OFFER_STATUSES = ['pending', 'accepted', 'declined', 'cancelled', 'expired'] as const;
export type DataLakeGrantOfferStatus = (typeof DATA_LAKE_GRANT_OFFER_STATUSES)[number];

/** `owner` never travels through an offer: ownership has its own offer (DataLakeOwnershipOffer). */
export const DATA_LAKE_GRANT_OFFER_ROLES = ['curator', 'reader'] as const;
export type DataLakeGrantOfferRole = (typeof DATA_LAKE_GRANT_OFFER_ROLES)[number];

/** How long a recipient has to answer. */
export const DATA_LAKE_GRANT_OFFER_TTL_DAYS = 14;

export const DataLakeGrantOffer = z.object({
  dataLakeId: z.string(),
  /** The lake's org at offer time; accept refuses if the lake has moved since. */
  organizationId: z.string().nullish(),
  offeredByUserId: z.string(),
  recipientUserId: z.string(),
  role: z.enum(DATA_LAKE_GRANT_OFFER_ROLES),
  /** The expiry the GRANT will carry once accepted; null = never expires. Not the offer's expiry. */
  grantExpiresAt: z.date().nullish(),
  status: z.enum(DATA_LAKE_GRANT_OFFER_STATUSES),
  /** When the offer itself lapses if unanswered. */
  expiresAt: z.date(),
  resolvedAt: z.date().nullish(),
  /** Resolved by the route at offer time, so the eventual audit row names the offering principal. */
  auditPrincipal: z
    .object({
      principalKind: z.enum(LAKE_CONFIG_CHANGE_PRINCIPAL_KINDS),
      principalId: z.string(),
      onBehalfOfUserId: z.string().optional(),
    })
    .optional(),
});

export type IDataLakeGrantOffer = z.infer<typeof DataLakeGrantOffer>;

export interface IDataLakeGrantOfferDocument extends IDataLakeGrantOffer, IMongoDocument {}

export interface IDataLakeGrantOfferRepository extends IBaseRepository<IDataLakeGrantOfferDocument> {
  /** The live offer for (lake, recipient), or null. At most one exists (partial unique index). */
  findPendingFor(dataLakeId: string, recipientUserId: string, asOf?: Date): Promise<IDataLakeGrantOfferDocument | null>;
  /** Every live offer on a lake, soonest-expiring first - the manager's pending list. */
  listPendingForLake(dataLakeId: string, asOf?: Date): Promise<IDataLakeGrantOfferDocument[]>;
  /** Every live offer addressed to a recipient, soonest-expiring first. */
  listPendingForRecipient(recipientUserId: string, asOf?: Date): Promise<IDataLakeGrantOfferDocument[]>;
  /**
   * Retire lapsed PENDING offers for (lake, recipient) into `expired`. The one-live-offer index keys
   * on `status` alone, so an unanswered row would otherwise hold the slot forever.
   */
  expirePendingFor(dataLakeId: string, recipientUserId: string, asOf: Date): Promise<number>;
  /**
   * Atomically move an offer out of `pending` into `toStatus`. Null means it was already resolved:
   * the caller lost the race and must not apply anything.
   */
  resolve(id: string, toStatus: DataLakeGrantOfferStatus): Promise<IDataLakeGrantOfferDocument | null>;
}

/**
 * One offer as the RECIPIENT sees it: lake name, who offered, the role, the expiries and the gate.
 * No files, no system prompt and no roster - the recipient cannot read the lake yet.
 */
export interface LakeGrantOfferSummary {
  id: string;
  dataLakeId: string;
  lakeName: string;
  role: DataLakeGrantOfferRole;
  offeredByName?: string;
  expiresAt: Date;
  grantExpiresAt?: Date | null;
}

/**
 * A grant the recipient holds on a lake outside their organizations that they never accepted -
 * one made before grant offers existed. Shown once, with a choice to keep or leave it.
 */
export interface LakeGrantNotice {
  dataLakeId: string;
  lakeName: string;
  role: DataLakeGrantOfferRole;
  grantedByName?: string;
}

/** A live offer as the lake's MANAGER sees it, for the access view's pending list. */
export interface LakePendingGrantOffer {
  id: string;
  recipientUserId: string;
  recipientName?: string;
  role: DataLakeGrantOfferRole;
  expiresAt: Date;
}

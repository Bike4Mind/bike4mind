import { IBaseRepository } from './BaseTypes';

/** Client page the digest's unsubscribe links open; the token rides in the URL fragment. */
export const LAKE_DIGEST_UNSUBSCRIBE_PATH = '/email/lake-digest/unsubscribe';
/** RFC 8058 one-click target named in the digest's List-Unsubscribe header; the token rides in the query. */
export const LAKE_DIGEST_ONE_CLICK_UNSUBSCRIBE_API_PATH = '/api/email/lake-digest/one-click';

export const LAKE_DIGEST_CADENCES = ['daily', 'weekly'] as const;
export type LakeDigestCadence = (typeof LAKE_DIGEST_CADENCES)[number];

/** A user's opt-in to a periodic email listing the files added to a data lake. */
export interface ILakeDigestSubscription {
  id: string;
  userId: string;
  dataLakeId: string;
  cadence: LakeDigestCadence;
  /** The digest has covered every file up to this instant. A new row starts at the moment of subscribing. */
  coveredThrough: Date;
  lastProcessedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ILakeDigestSubscriptionRepository extends IBaseRepository<ILakeDigestSubscription> {
  /**
   * Idempotent. An existing row keeps its `coveredThrough`. A given `cadence` is written to the row;
   * when omitted a new row is daily and an existing row keeps the cadence it has.
   */
  subscribe(
    userId: string,
    dataLakeId: string,
    now: Date,
    cadence?: LakeDigestCadence
  ): Promise<ILakeDigestSubscription>;
  /** Idempotent: removing a subscription that does not exist is a no-op. */
  unsubscribe(userId: string, dataLakeId: string): Promise<void>;
  listByUser(userId: string): Promise<ILakeDigestSubscription[]>;
  deleteAllForUser(userId: string): Promise<number>;
  deleteAllForLake(dataLakeId: string): Promise<number>;
  /** Every subscription, for the digest run, which decides per row whether it is due. */
  listAll(): Promise<ILakeDigestSubscription[]>;
  /**
   * Stamps `lastProcessedAt`, and moves `coveredThrough` forward to `coveredThrough` when given. It
   * never moves backwards: a row that gained a later `coveredThrough` meanwhile keeps it.
   */
  recordProcessed(userId: string, dataLakeId: string, processedAt: Date, coveredThrough?: Date): Promise<void>;
}

/** Claim rows expire this many days after creation. */
export const LAKE_DIGEST_CLAIM_RETENTION_DAYS = 7;

/** One digest slot per user and period; the unique row is the dedupe mechanism. */
export interface ILakeDigestClaim {
  id: string;
  userId: string;
  periodKey: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface ILakeDigestClaimRepository extends IBaseRepository<ILakeDigestClaim> {
  /** True when this call created the row, false when the slot was already claimed. */
  claim(userId: string, periodKey: string): Promise<boolean>;
  release(userId: string, periodKey: string): Promise<void>;
}

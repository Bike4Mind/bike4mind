import { IBaseRepository } from './BaseTypes';

export const LAKE_DIGEST_CADENCES = ['daily'] as const;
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
  /** Idempotent: an existing row is left unchanged, including its `coveredThrough`. */
  subscribe(userId: string, dataLakeId: string, now: Date): Promise<ILakeDigestSubscription>;
  /** Idempotent: removing a subscription that does not exist is a no-op. */
  unsubscribe(userId: string, dataLakeId: string): Promise<void>;
  listByUser(userId: string): Promise<ILakeDigestSubscription[]>;
  deleteAllForUser(userId: string): Promise<number>;
  deleteAllForLake(dataLakeId: string): Promise<number>;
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

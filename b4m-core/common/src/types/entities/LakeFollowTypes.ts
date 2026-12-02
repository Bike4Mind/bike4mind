import { IBaseRepository } from './BaseTypes';

export const LAKE_FOLLOW_SOURCES = ['user', 'migration'] as const;
export type LakeFollowSource = (typeof LAKE_FOLLOW_SOURCES)[number];

/** A user following a public data lake. Following adds the lake to the user's list and ambient retrieval. */
export interface ILakeFollow {
  id: string;
  userId: string;
  dataLakeId: string;
  /** `migration` rows were seeded from prior read history, not a user action. */
  source: LakeFollowSource;
  createdAt: Date;
  updatedAt: Date;
}

export interface ILakeFollowRepository extends IBaseRepository<ILakeFollow> {
  /** Idempotent: an existing follow is left as is (its source is not overwritten). */
  follow(userId: string, dataLakeId: string, source: LakeFollowSource): Promise<void>;
  /** Idempotent: unfollowing a lake that is not followed is a no-op. */
  unfollow(userId: string, dataLakeId: string): Promise<void>;
  listLakeIdsForUser(userId: string): Promise<string[]>;
  /** Follower counts keyed by lake id; lakes with no followers are absent from the result. */
  countByLakes(lakeIds: string[]): Promise<Record<string, number>>;
  deleteAllForUser(userId: string): Promise<number>;
}

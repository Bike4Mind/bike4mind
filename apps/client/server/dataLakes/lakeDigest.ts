import {
  NotFoundError,
  type AccessContext,
  type ILakeDigestSubscription,
  type LakeDigestCadence,
} from '@bike4mind/common';
import {
  adminSettingsRepository,
  dataLakeAccessGrantRepository,
  dataLakeRepository,
  lakeDigestSubscriptionRepository,
} from '@bike4mind/database';
import { dataLakeService } from '@bike4mind/services';
import { isFeatureEnabled } from '@bike4mind/server-utils/middlewares/featureFlag';
import { isValidObjectId, toObjectIdString } from '@bike4mind/server-utils/utils/objectId';

/**
 * Digest subscriptions behind /api/lake-digest/subscriptions. A subscription is the member
 * reader's own preference, so none of these writes lake History.
 */

/** 404 while the digest or data lakes are off, so a disabled deployment does not reveal the routes. */
export async function assertLakeDigestEnabled(): Promise<void> {
  const [lakes, digest] = await Promise.all([
    isFeatureEnabled('EnableDataLakes'),
    isFeatureEnabled('EnableLakeDigest'),
  ]);
  if (!lakes || !digest) throw new NotFoundError('Not found');
}

export interface LakeDigestSubscriptionView {
  dataLakeId: string;
  /** Set only while the lake is active and the caller still reads it as a member. */
  name: string | null;
  subscribedAt: string;
  cadence: LakeDigestCadence;
}

/**
 * Subscribes the caller to an active lake they read as a member. `ctx` must be a member context.
 * Without a `cadence` an existing subscription keeps the one it has.
 */
export async function subscribeToLakeDigest(
  lakeId: string,
  ctx: AccessContext,
  cadence?: LakeDigestCadence
): Promise<ILakeDigestSubscription> {
  // One 404 for a malformed id, an unknown lake, a non-active lake and a lake the caller cannot read.
  const notFound = () => new NotFoundError('Data lake not found');
  const id = toObjectIdString(lakeId);
  if (!id) throw notFound();
  const lake = await dataLakeService.assertLakeAccessById(id, ctx, {
    db: {
      dataLakes: dataLakeRepository,
      dataLakeAccessGrants: dataLakeAccessGrantRepository,
      settings: adminSettingsRepository,
    },
  });
  if (lake.status !== 'active') throw notFound();
  return lakeDigestSubscriptionRepository.subscribe(ctx.userId, String(lake.id), new Date(), cadence);
}

/** Checks no lake access, so a user who lost access can still unsubscribe. A malformed id gets subscribe's 404. */
export async function unsubscribeFromLakeDigest(userId: string, lakeId: string): Promise<void> {
  const id = toObjectIdString(lakeId);
  if (!id) throw new NotFoundError('Data lake not found');
  await lakeDigestSubscriptionRepository.unsubscribe(userId, id);
}

/** The caller's subscriptions. `ctx` must be a member context; lake reads are batched, never per row. */
export async function listLakeDigestSubscriptions(
  userId: string,
  ctx: AccessContext
): Promise<LakeDigestSubscriptionView[]> {
  const rows = await lakeDigestSubscriptionRepository.listByUser(userId);
  if (rows.length === 0) return [];

  const lakeIds = rows.map(row => row.dataLakeId).filter(isValidObjectId);
  const [lakes, readable] = await Promise.all([
    lakeIds.length > 0 ? dataLakeRepository.find({ _id: { $in: lakeIds } }) : [],
    dataLakeService.listDataLakes(ctx, {
      db: {
        dataLakes: dataLakeRepository,
        dataLakeAccessGrants: dataLakeAccessGrantRepository,
        settings: adminSettingsRepository,
      },
    }),
  ]);
  const readableIds = new Set(readable.map(lake => lake.id));
  const activeNames = new Map(lakes.filter(lake => lake.status === 'active').map(lake => [String(lake.id), lake.name]));

  return rows.map(row => ({
    dataLakeId: row.dataLakeId,
    name: readableIds.has(row.dataLakeId) ? (activeNames.get(row.dataLakeId) ?? null) : null,
    subscribedAt: row.createdAt.toISOString(),
    cadence: row.cadence,
  }));
}

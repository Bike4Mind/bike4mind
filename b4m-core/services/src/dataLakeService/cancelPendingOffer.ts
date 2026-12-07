import type { DataLakePrincipalType, IDataLakeGrantOfferRepository } from '@bike4mind/common';

/** Closes a user's pending grant offer once a direct write to their grant supersedes it. */
export async function cancelPendingOffer(
  dataLakeId: string,
  principalType: DataLakePrincipalType,
  principalId: string,
  db: { grantOffers: Pick<IDataLakeGrantOfferRepository, 'findPendingFor' | 'resolve'> }
): Promise<boolean> {
  if (principalType !== 'user') return false;
  const live = await db.grantOffers.findPendingFor(dataLakeId, principalId);
  if (!live) return false;
  return (await db.grantOffers.resolve(live.id, 'cancelled')) !== null;
}

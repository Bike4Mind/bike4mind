import { PLATFORM_LAKES_SYSTEM_USER_ID, type IDataLakeDocument } from '@bike4mind/common';
import { isPlatformLake } from './assertLakeAccess';

/**
 * The `ownerUserId` every lake-memory row is keyed by: the platform principal for a platform lake,
 * the creator otherwise. Every lake-memory reader and writer resolves through here, because a site
 * that reads `createdByUserId` directly would start a second ledger chain for a platform lake.
 */
export function lakeMemoryOwnerId(lake: Pick<IDataLakeDocument, 'createdByUserId' | 'ownerKind'>): string {
  return isPlatformLake(lake) ? PLATFORM_LAKES_SYSTEM_USER_ID : lake.createdByUserId;
}

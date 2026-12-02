import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { createS3Client } from '@bike4mind/fab-pipeline';
import type { Logger } from '@bike4mind/observability';
import { Resource } from 'sst';
import { premiumDataSubjectStoragePrefixes } from '../premium-generated/premiumDataSubjectRegistry.generated';
import type { ContributedStoragePrefix } from './types';

type PrefixLogger = Pick<Logger, 'error'>;

type Sources = readonly (readonly ContributedStoragePrefix[])[];
type Rejected = { holds: string; prefix?: unknown; error?: unknown };

/**
 * A prefix is used only when it ends in the user's own folder (`.../<encodedUserId>/`) and is at least two levels
 * deep, so a bad overlay cannot reach another user's or a shared folder.
 */
function checkPrefixes(userId: string, sources: Sources): { prefixes: string[]; rejected: Rejected[] } {
  const owner = encodeURIComponent(userId);
  const prefixes: string[] = [];
  const rejected: Rejected[] = [];
  for (const entry of sources.flat()) {
    let prefix: unknown;
    try {
      prefix = entry.prefixFor(owner);
    } catch (error) {
      rejected.push({ holds: entry.holds, error });
      continue;
    }
    if (
      typeof prefix !== 'string' ||
      !prefix.endsWith(`/${owner}/`) ||
      prefix.startsWith('/') ||
      // The trailing slash leaves one empty last segment; any other empty or dot segment is rejected.
      !prefix
        .split('/')
        .slice(0, -1)
        .every(s => s !== '' && s !== '.' && s !== '..')
    ) {
      rejected.push({ holds: entry.holds, prefix });
      continue;
    }
    prefixes.push(prefix);
  }
  return { prefixes, rejected };
}

/** The app-files-bucket folders overlays keep for this user, for the export; a bad one is logged and skipped. */
export function contributedStoragePrefixes(
  userId: string,
  logger: PrefixLogger,
  sources: Sources = premiumDataSubjectStoragePrefixes
): string[] {
  const { prefixes, rejected } = checkPrefixes(userId, sources);
  for (const r of rejected) logger.error('Skipped an invalid overlay storage prefix', r);
  return prefixes;
}

/**
 * The same folders for erasure. A bad one throws instead, so the purge fails and retries rather than reporting
 * the user erased with the overlay's files still stored.
 */
export function erasableStoragePrefixes(
  userId: string,
  sources: Sources = premiumDataSubjectStoragePrefixes
): string[] {
  const { prefixes, rejected } = checkPrefixes(userId, sources);
  if (rejected.length > 0) {
    throw new Error(`Invalid overlay storage prefix for: ${rejected.map(r => r.holds).join(', ')}`);
  }
  return prefixes;
}

export type ContributedStorageKey = { key: string; size?: number; lastModified?: string };

/** Every object under this user's overlay folders, for the account export's listing. */
export async function listContributedStorageKeys(
  userId: string,
  logger: PrefixLogger,
  sources?: Sources
): Promise<ContributedStorageKey[]> {
  const prefixes = contributedStoragePrefixes(userId, logger, sources);
  if (prefixes.length === 0) return [];
  // Same addressing as S3Storage: a custom endpoint (self-host MinIO) is path-style.
  const endpoint = process.env.AWS_ENDPOINT_URL_S3;
  const s3 = createS3Client(endpoint ? { endpoint, forcePathStyle: true } : {});
  const keys: ContributedStorageKey[] = [];
  for (const Prefix of prefixes) {
    let ContinuationToken: string | undefined;
    do {
      const page = await s3.send(
        new ListObjectsV2Command({ Bucket: Resource.appFilesBucket.name, Prefix, ContinuationToken })
      );
      for (const { Key, Size, LastModified } of page.Contents ?? []) {
        if (Key) keys.push({ key: Key, size: Size, lastModified: LastModified?.toISOString() });
      }
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
  }
  return keys;
}

import { createHash } from 'node:crypto';
import { SNAPSHOT_KEY_PREFIX } from '../publish/s3Publisher';

/** In the public snapshot bucket; written only by the break-glass CLI, never by the publisher. */
export const BREAKGLASS_KEY = `${SNAPSHOT_KEY_PREFIX}breakglass.json`;
export const SUMMARY_KEY = `${SNAPSHOT_KEY_PREFIX}summary.json`;
/** In the private bucket: breakglass/journal/<iam user name>/<yyyymmddThhmmssZ>-<nonce>.json */
export const JOURNAL_PREFIX = 'breakglass/journal/';

/**
 * The IAM user name from an STS caller ARN, which names the operator's journal prefix. Only IAM users
 * qualify: the operator policy scopes the journal by aws:username, which a role session does not carry.
 */
export function iamUserNameFromArn(arn: string): string | null {
  return parseIamUserArn(arn)?.userName ?? null;
}

export function parseIamUserArn(arn: string): { accountId: string; userName: string } | null {
  const match = /^arn:(?:aws[a-z-]*):iam::(\d{12}):user\/(?:[^/]+\/)*([\w+=,.@-]{1,64})$/.exec(arn);
  return match ? { accountId: match[1], userName: match[2] } : null;
}

export function journalKey(iamUserName: string, writtenAt: Date, nonce: string): string {
  const stamp = writtenAt
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[-:]/g, '');
  return `${JOURNAL_PREFIX}${iamUserName}/${stamp}-${nonce}.json`;
}

/** The journal object the CLI writes beside each break-glass entry; reconcile trusts an entry only through it. */
export interface BreakGlassJournalRecord {
  entry: unknown;
  entryHash: string;
  /** STS caller ARN of the writer. */
  actorId: string;
  writtenAt: string;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map(key => [key, canonical((value as Record<string, unknown>)[key])])
    );
  }
  return value;
}

/** sha256 over sorted-key JSON, so the CLI and reconcile agree regardless of key order on the wire. */
export function breakGlassEntryHash(entry: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(entry)))
    .digest('hex');
}

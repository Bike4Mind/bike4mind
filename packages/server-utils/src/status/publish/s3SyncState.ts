import { StatusSnapshot } from '@bike4mind/database';
import { isDuplicateKeyError } from '../../utils/isDuplicateKeyError';

const STATE_KEY = 'publishers/s3';
const NEVER = new Date(0);

export interface S3SyncState {
  /** When a full publish last completed against this bucket; null when none has. */
  syncedAt: Date | null;
  /** The etag of each content-addressed object this publisher has written to the bucket. */
  etags: ReadonlyMap<string, string>;
}

export const EMPTY_SYNC_STATE: S3SyncState = { syncedAt: null, etags: new Map() };

export interface S3SyncStateStore {
  read(bucket: string): Promise<S3SyncState>;
  save(bucket: string, state: S3SyncState, seq: number): Promise<void>;
}

interface StoredBody {
  bucket?: unknown;
  etags?: unknown;
}

/** Null when the body is unreadable or belongs to another bucket. */
function parseBody(body: string, bucket: string): ReadonlyMap<string, string> | null {
  try {
    const parsed = JSON.parse(body) as StoredBody;
    if (parsed.bucket !== bucket || !Array.isArray(parsed.etags)) return null;
    return new Map(
      (parsed.etags as { key?: unknown; etag?: unknown }[]).flatMap(entry =>
        typeof entry.key === 'string' && typeof entry.etag === 'string' ? [[entry.key, entry.etag] as const] : []
      )
    );
  } catch {
    return null;
  }
}

/**
 * One document in statusSnapshots, written only where the stored seq is lower so an expired holder
 * cannot replace a newer holder's state. The etags ride in the JSON body as pairs, since object
 * keys with dots and slashes cannot be Mongo field names. A state recorded for another bucket reads as empty.
 */
export function createMongoSyncState(): S3SyncStateStore {
  return {
    async read(bucket) {
      const doc = await StatusSnapshot.findOne({ key: STATE_KEY })
        .select('body generatedAt')
        .lean<{ body: string; generatedAt: Date } | null>();
      if (!doc) return EMPTY_SYNC_STATE;
      const etags = parseBody(doc.body, bucket);
      return { syncedAt: etags && doc.generatedAt.getTime() > 0 ? doc.generatedAt : null, etags: etags ?? new Map() };
    },
    async save(bucket, state, seq) {
      const at = state.syncedAt ?? NEVER;
      const body = JSON.stringify({
        bucket,
        etags: [...state.etags].map(([key, etag]) => ({ key, etag })),
      });
      try {
        await StatusSnapshot.updateOne(
          { key: STATE_KEY, seq: { $lt: seq } },
          { $set: { kind: 'syncState', body, etag: '-', seq, generatedAt: at, probesAsOf: NEVER } },
          { upsert: true, runValidators: true }
        );
      } catch (error) {
        if (!isDuplicateKeyError(error)) throw error;
      }
    },
  };
}

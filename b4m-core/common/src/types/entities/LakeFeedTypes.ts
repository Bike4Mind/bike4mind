import type { IDataLakeResearchRunDocument } from './DataLakeResearchTypes';

export const LAKE_FEED_DEFAULT_LIMIT = 20;
export const LAKE_FEED_MAX_LIMIT = 50;

/** Where a feed file came from. `admission` is manager-only: how a research proposal got in. */
export interface LakeFeedFileSource {
  host?: string;
  foundByResearch: boolean;
  admission?: 'auto' | 'approved';
}

/** A file joining the lake, timed by its join event rather than the file's own `createdAt`. */
export interface LakeFeedFileAddedItem {
  kind: 'file_added';
  /** The join event's id; with `at` it is the item's keyset position. */
  id: string;
  at: string;
  fabFileId: string;
  fileName: string;
  mimeType?: string;
  source?: LakeFeedFileSource;
}

/**
 * A finished research run, timed by its `completedAt` (finish). `run` is the full record and is sent to
 * a manager only; a reader gets `addedCount` alone.
 */
export interface LakeFeedRunFinishedItem {
  kind: 'run_finished';
  id: string;
  at: string;
  addedCount: number;
  run?: Omit<IDataLakeResearchRunDocument, 'apiKeyId'>;
}

export type LakeFeedItem = LakeFeedFileAddedItem | LakeFeedRunFinishedItem;

/** Pinned above the first page for a manager; never part of `limit`, `hasMore` or the cursor. */
export interface LakeFeedDecisionsWaiting {
  kind: 'decisions_waiting';
  count: number;
}

export interface LakeFeedPage {
  items: LakeFeedItem[];
  pinned?: LakeFeedDecisionsWaiting;
  hasMore: boolean;
  /** Opaque; pass back as `before` for the next page. */
  nextCursor?: string;
}

export interface LakeFeedCursor {
  createdAt: Date;
  id: string;
}

export const encodeLakeFeedCursor = (cursor: LakeFeedCursor): string => `${cursor.createdAt.getTime()}_${cursor.id}`;

/** Undefined for anything that is not a cursor this feed issued. */
export const decodeLakeFeedCursor = (value: string): LakeFeedCursor | undefined => {
  const match = /^(\d{1,15})_([0-9a-f]{24})$/.exec(value);
  if (!match) return undefined;
  return { createdAt: new Date(Number(match[1])), id: match[2] };
};

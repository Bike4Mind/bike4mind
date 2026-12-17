import type {
  AccessContext,
  IDataLakeDocument,
  IDataLakeProposalDocument,
  IDataLakeProposalRepository,
  IDataLakeResearchRunDocument,
  IDataLakeResearchRunRepository,
  IFabFileDocument,
  IFabFileRepository,
  ILakeConfigChangeEventDocument,
  ILakeConfigChangeEventRepository,
  ILakeMembershipChangeEventDocument,
  ILakeMembershipChangeEventRepository,
  LakeFeedCursor,
  LakeFeedFileSource,
  LakeFeedItem,
  LakeFeedPage,
} from '@bike4mind/common';
import {
  encodeLakeFeedCursor,
  isExcludedSessionSummary,
  LAKE_FEED_DEFAULT_LIMIT,
  LAKE_FEED_MAX_LIMIT,
} from '@bike4mind/common';
import { isFallbackLake } from './assertLakeAccess';
import { satisfiesMembershipScope } from './lakeMembership';
import { resolveLakeMembershipScope } from './lakeMembershipScope';
import { canManageLake, type LakeGrant } from './manageRule';

/** Rounds of reads before a page settles for fewer items and hands back the scan frontier. */
export const LAKE_FEED_MAX_FILL_ROUNDS = 4;

export interface ListLakeFeedAdapters {
  db: {
    lakeMembershipChangeEvents: Pick<ILakeMembershipChangeEventRepository, 'listAddsBefore' | 'find'>;
    lakeConfigChangeEvents: Pick<ILakeConfigChangeEventRepository, 'listAdmissionsBefore' | 'find'>;
    dataLakeResearchRuns: Pick<IDataLakeResearchRunRepository, 'listFinishedBefore'>;
    dataLakeProposals: Pick<IDataLakeProposalRepository, 'find' | 'countPendingByLakes'>;
    fabFiles: Pick<IFabFileRepository, 'find'>;
  };
}

export interface ListLakeFeedOptions {
  /** 'reader' forces the reader view whoever the viewer is, for output that leaves the app (email). */
  projection?: 'reader';
}

export type FeedLake = Pick<
  IDataLakeDocument,
  'id' | 'datalakeTag' | 'fileTagPrefix' | 'createdByUserId' | 'ownerKind' | 'organizationId'
>;

export interface LakeFeedViewer {
  ctx: Pick<AccessContext, 'userId' | 'isAdmin' | 'administeredOrgIds'>;
  /** Required: without grants `canManageLake` falls back to the creator, who may have transferred the lake. */
  grants: readonly LakeGrant[];
}

type Key = LakeFeedCursor;

type Row =
  | { source: 'membership'; key: Key; fabFileId: string }
  | { source: 'admission'; key: Key; fabFileId: string }
  | { source: 'run'; key: Key; run: IDataLakeResearchRunDocument };

type Survivor =
  { kind: 'file'; key: Key; file: IFabFileDocument } | { kind: 'run'; key: Key; run: IDataLakeResearchRunDocument };

interface Source {
  read: (before: Key | undefined, limit: number) => Promise<Row[]>;
  frontier?: Key;
  done: boolean;
}

const toDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));

const keyOf = (row: { createdAt: Date | string; id: string }): Key => ({
  createdAt: toDate(row.createdAt),
  id: String(row.id),
});

/** Ascending order on `(createdAt, id)`: positive when `a` is newer. */
const compareKeys = (a: Key, b: Key): number =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const sameKey = (a: Key, b: Key): boolean => compareKeys(a, b) === 0;

export const clampLakeFeedLimit = (requested?: number): number => {
  if (requested == null || !Number.isFinite(requested)) return LAKE_FEED_DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(requested), 1), LAKE_FEED_MAX_LIMIT);
};

const hostOf = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase() || undefined;
  } catch {
    return undefined;
  }
};

/** Newest first. */
const byNewest = <T extends { key: Key }>(a: T, b: T): number => compareKeys(b.key, a.key);

/**
 * What is new on one lake: files that joined it and research runs that finished, newest first, with
 * pending decisions pinned on the first page for a manager.
 *
 * A file's time is its join event, from either stream (membership 'added', or a research admission).
 * Only its newest join is an item: an add is kept when no later event for that file exists in either
 * stream (the rule `assertNoLaterFileEvent` applies to undo), and when the file is still a member and
 * not deleted or archived. Those drops can empty a whole read, so a page fills in bounded rounds; a short page
 * then carries the scan frontier as its cursor, never stalling on a window of dropped rows.
 *
 * Projection is done here (`options.projection: 'reader'` forces the reader view), so a reader's response never carries spend, drop reasons, declines,
 * admission mode or the pending count.
 */
export async function listLakeFeed(
  lake: FeedLake,
  viewer: LakeFeedViewer,
  page: { before?: LakeFeedCursor; limit?: number },
  { db }: ListLakeFeedAdapters,
  options: ListLakeFeedOptions = {}
): Promise<LakeFeedPage> {
  if (isFallbackLake(lake)) return { items: [], hasMore: false };
  const isManager = options.projection !== 'reader' && canManageLake(lake, viewer.ctx, viewer.grants);
  const limit = clampLakeFeedLimit(page.limit);
  const readLimit = limit + 1;
  const scope = resolveLakeMembershipScope(lake);

  const sources: Source[] = [
    {
      done: false,
      read: async (before, n) =>
        (await db.lakeMembershipChangeEvents.listAddsBefore(lake.id, { before, limit: n })).map(
          (e: ILakeMembershipChangeEventDocument): Row => ({
            source: 'membership',
            key: keyOf(e),
            fabFileId: e.fabFileId,
          })
        ),
    },
    {
      done: false,
      read: async (before, n) =>
        (await db.lakeConfigChangeEvents.listAdmissionsBefore(lake.id, { before, limit: n }))
          .filter((e): e is ILakeConfigChangeEventDocument & { admittedFabFileId: string } => !!e.admittedFabFileId)
          .map((e): Row => ({ source: 'admission', key: keyOf(e), fabFileId: e.admittedFabFileId })),
    },
    {
      done: false,
      read: async (before, n) =>
        (await db.dataLakeResearchRuns.listFinishedBefore(lake.id, { before, limit: n })).map((run): Row => ({
          source: 'run',
          key: keyOf({ createdAt: run.completedAt as Date, id: run.id }),
          run,
        })),
    },
  ];

  const keepAdds = async (rows: Extract<Row, { fabFileId: string }>[]): Promise<Survivor[]> => {
    if (rows.length === 0) return [];
    const fileIds = [...new Set(rows.map(r => r.fabFileId))];
    const oldest = rows.reduce((min, r) => (compareKeys(r.key, min) < 0 ? r.key : min), rows[0].key);
    const since = { $gte: oldest.createdAt };
    const [memberEvents, configEvents, files] = await Promise.all([
      db.lakeMembershipChangeEvents.find({ dataLakeId: lake.id, fabFileId: { $in: fileIds }, createdAt: since }),
      db.lakeConfigChangeEvents.find({ dataLakeId: lake.id, admittedFabFileId: { $in: fileIds }, createdAt: since }),
      db.fabFiles.find({ _id: { $in: fileIds } }),
    ]);
    const latest = new Map<string, Key>();
    const note = (fabFileId: string | undefined, key: Key) => {
      if (!fabFileId) return;
      const seen = latest.get(fabFileId);
      if (!seen || compareKeys(key, seen) > 0) latest.set(fabFileId, key);
    };
    for (const e of memberEvents) note(e.fabFileId, keyOf(e));
    for (const e of configEvents) note(e.admittedFabFileId, keyOf(e));
    const fileById = new Map(files.map(f => [String(f.id), f]));

    const kept: Survivor[] = [];
    for (const row of rows) {
      const newest = latest.get(row.fabFileId);
      if (newest && !sameKey(newest, row.key)) continue;
      const file = fileById.get(row.fabFileId);
      if (
        !file ||
        file.deletedAt ||
        file.archivedAt ||
        isExcludedSessionSummary(file) ||
        !satisfiesMembershipScope(scope, file)
      )
        continue;
      kept.push({ kind: 'file', key: row.key, file });
    }
    return kept;
  };

  const buffer: Survivor[] = [];
  let boundary: Key | undefined;
  let safe: Survivor[] = [];
  for (let round = 0; round < LAKE_FEED_MAX_FILL_ROUNDS; round++) {
    const reads = await Promise.all(
      sources.map(async s => {
        if (s.done) return [];
        const rows = await s.read(s.frontier ?? page.before, readLimit);
        if (rows.length < readLimit) s.done = true;
        if (rows.length > 0) s.frontier = rows[rows.length - 1].key;
        return rows;
      })
    );
    const rows = reads.flat();
    buffer.push(...(await keepAdds(rows.filter((r): r is Extract<Row, { fabFileId: string }> => r.source !== 'run'))));
    for (const r of rows) {
      if (r.source !== 'run') continue;
      // A reader is told only what research added, so a run that added nothing is not news to them.
      if (!isManager && (r.run.totals?.autoAdmitted ?? 0) === 0) continue;
      buffer.push({ kind: 'run', key: r.key, run: r.run });
    }

    // A source that filled its read may hold unread rows newer than another source's older rows, so
    // only items at or above the newest such frontier are certain of their order.
    boundary = undefined;
    for (const s of sources) {
      if (!s.done && s.frontier && (!boundary || compareKeys(s.frontier, boundary) > 0)) boundary = s.frontier;
    }
    const cut = boundary;
    safe = cut ? buffer.filter(item => compareKeys(item.key, cut) >= 0) : [...buffer];
    if (safe.length > limit || sources.every(s => s.done)) break;
  }

  safe.sort(byNewest);
  const unread = sources.some(s => !s.done);
  let kept: Survivor[];
  let hasMore: boolean;
  let next: Key | undefined;
  if (safe.length > limit) {
    kept = safe.slice(0, limit);
    hasMore = true;
    next = kept[kept.length - 1].key;
  } else {
    kept = safe;
    hasMore = unread;
    next = unread ? boundary : undefined;
  }

  const provenance = await loadProvenance(
    lake.id,
    kept.flatMap(s => (s.kind === 'file' ? [String(s.file.id)] : [])),
    db
  );
  const items = kept.map((s): LakeFeedItem => {
    const at = s.key.createdAt.toISOString();
    if (s.kind === 'run') {
      const addedCount = s.run.totals?.autoAdmitted ?? 0;
      if (!isManager) return { kind: 'run_finished', id: s.key.id, at, addedCount };
      // The starter's key or grant id is billing attribution, not for co-managers.
      const { apiKeyId: _apiKeyId, ...run } = s.run;
      return { kind: 'run_finished', id: s.key.id, at, addedCount, run };
    }
    const fabFileId = String(s.file.id);
    const proposal = provenance.get(fabFileId);
    const source: LakeFeedFileSource | undefined = proposal
      ? {
          host: hostOf(proposal.sourceUrl),
          foundByResearch: true,
          ...(isManager ? { admission: proposal.autoAdmission ? 'auto' : 'approved' } : {}),
        }
      : undefined;
    return {
      kind: 'file_added',
      id: s.key.id,
      at,
      fabFileId,
      fileName: s.file.fileName,
      ...(s.file.mimeType ? { mimeType: s.file.mimeType } : {}),
      ...(source ? { source } : {}),
    };
  });

  let pinned: LakeFeedPage['pinned'];
  if (isManager && !page.before) {
    const counts = await db.dataLakeProposals.countPendingByLakes([lake.id]).catch((): Record<string, number> => ({}));
    const count = counts[lake.id] ?? 0;
    if (count > 0) pinned = { kind: 'decisions_waiting', count };
  }

  return {
    items,
    ...(pinned ? { pinned } : {}),
    hasMore,
    ...(hasMore && next ? { nextCursor: encodeLakeFeedCursor(next) } : {}),
  };
}

/** The approved proposal that admitted each file, newest review first. One query per page. */
async function loadProvenance(
  dataLakeId: string,
  fabFileIds: string[],
  db: ListLakeFeedAdapters['db']
): Promise<Map<string, IDataLakeProposalDocument>> {
  const byFile = new Map<string, IDataLakeProposalDocument>();
  if (fabFileIds.length === 0) return byFile;
  const proposals = await db.dataLakeProposals.find({ dataLakeId, admittedFabFileId: { $in: fabFileIds } });
  const reviewedAt = (p: IDataLakeProposalDocument) => (p.reviewedAt ? toDate(p.reviewedAt).getTime() : 0);
  for (const p of proposals) {
    if (!p.admittedFabFileId) continue;
    const seen = byFile.get(p.admittedFabFileId);
    if (!seen || reviewedAt(p) > reviewedAt(seen)) byFile.set(p.admittedFabFileId, p);
  }
  return byFile;
}

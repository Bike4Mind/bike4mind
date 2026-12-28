import '../../registerMongoosePlugins';
import {
  type AttachmentLakeAccess,
  CHUNK_STALL_REASONS,
  EXTRACTION_REFUSAL_REASONS,
  CHUNKLESS_STALL_REASONS,
  type ChunkStallReason,
  DATALAKE_TAG_PREFIX,
  DataLakeMembershipScope,
  DataLakeTeardownScope,
  type DataLakeMembershipFileCounts,
  type DataLakeLiveMember,
  type DataLakeSweptFile,
  effectiveTagPrefixArm,
  FabFileChunkPolicyConflict,
  IFabFileChunkDocument,
  IFabFileChunkRepository,
  IFabFileDocument,
  IFabFileRepository,
  IFabFileVersion,
  type LakeMembershipMemberRow,
  type LakeSupersession,
  DocumentDateSource,
  FabFileSourceType,
  VECTORIZE_FAILURE_CAUSES,
  OWNER_ACTION_VECTORIZE_CAUSES,
  type VectorizeFailureCause,
  type VectorRepairGroupCount,
  MAX_VECTORIZE_REPAIR_ATTEMPTS,
  type VectorizeRetrySnapshot,
  VECTOR_REPAIR_MIN_AGE_MS,
  GENERATED_ASSET_LINEAGE_ROLES,
  KnowledgeType,
  countTagPathsByTagSet,
  normalizeTagPrefix,
  REBUILD_PENDING_STALE_MS,
  STORAGE_CHARGED_FILTER,
  PERSONAL_STORAGE_FILTER,
  type FabFileChargeState,
  LAKE_INGEST_SOURCE_TYPES,
  type StorageUsageGroup,
  type OrganizationStorageUploaderGroup,
  UNCATEGORIZED_TAG_SUFFIX,
  chargedBytes,
  type CitableFabFileFields,
  type CitableFabFileFieldsWithTags,
  LegalHoldError,
  MAX_LAKE_FILE_TAG_NAME_LENGTH,
  BadRequestError,
} from '@bike4mind/common';
import mongoose, { Model, PipelineStage, Schema } from 'mongoose';
import {
  getAtlasIndexForModel,
  getAtlasIndexStatus as getAtlasIndexStatusForModel,
} from '@bike4mind/fab-pipeline/atlasSearchIndex';
import { convertId, convertIds, softDeletePlugin, usableObjectIds } from '../../utils/mongo';
import BaseRepository, { withTransaction } from '@bike4mind/db-core';
import { addLowercaseField } from '../../utils/lowercaseField';
import { ShareableDocumentRepository, ShareableDocumentSchema } from './SharableDocumentModel';
import {
  buildFabFileSearchQuery,
  buildLakeArms,
  buildOwnershipConditions,
  buildSessionSummaryExclusionFilter,
  escapeRegex,
  type FabFileSearchParams,
} from '../../queries/fabFileSearchQuery';
import {
  buildDataLakeMembershipFilter,
  buildDataLakeMembershipQuery,
  buildDataLakePrefixOnlyMembershipFilter,
  buildLacksContentPrefixTagFilter,
  buildDataLakeTeardownFilter,
  buildNoOtherLakeMetaTagFilter,
  LAKE_REPORTING_EXCLUDED_STATUS,
} from '../../queries/dataLakeLifecycleScope';

// Bare regex for aggregation expressions ($regexMatch); NOT_META_TAG below is the query-operator form.
const META_TAG_REGEX = new RegExp(`^${DATALAKE_TAG_PREFIX}`);

/**
 * "not a lake membership tag", derived from the one constant rather than spelled out, so a change
 * to the namespace cannot leave a counter behind. Both tag counters exclude it: a meta-tag is
 * membership, never content, so it must not appear in the tag tree or inflate a prefix's count.
 */
const NOT_META_TAG = { $not: META_TAG_REGEX };

function assertTagRenameLength(name: string): void {
  // tags is Mixed, so runValidators cannot enforce the shared name cap here.
  if (name.length > MAX_LAKE_FILE_TAG_NAME_LENGTH) {
    throw new BadRequestError(`A tag name cannot be longer than ${MAX_LAKE_FILE_TAG_NAME_LENGTH} characters`);
  }
}

/**
 * The `$project` stage behind every MEMBERSHIP-dimension read, shared by the lake-wide scan
 * (`findDataLakeMembershipMembers`) and the per-name sibling lookup
 * (`findLakeMemberSiblingsByFileName`). One declaration because the two feed the SAME pure grouping:
 * a field projected by one and not the other sends the identity refinement down a weaker tier on
 * whichever path forgot it, with no type error and no visible failure - the admission checkpoint
 * would just quietly stop distinguishing two `README.md` files that the health report does.
 *
 * Shape is pinned by `LakeMembershipMemberRow`.
 */
function lakeMembershipMemberProjection(scope: DataLakeMembershipScope): Record<string, unknown> {
  return {
    _id: 0,
    fabFileId: { $toString: '$_id' },
    fileName: 1,
    // $ifNull collapses ABSENT to null here on purpose: at this layer both mean "no
    // fingerprint", and the pure summarizer refuses to prove identity from either (see
    // isFingerprint). The tri-state distinction matters in the datastore, not in this report.
    serverTextHash: { $ifNull: ['$serverTextHash', null] },
    fileSize: { $ifNull: ['$fileSize', null] },
    createdAt: { $ifNull: ['$createdAt', null] },
    // Neither arm carries an ownership conjunct for a registry lake, so a same-name group can
    // span contributors. The repair arm gates deletion on that; without it here the payload
    // cannot express the gate.
    userId: { $ifNull: [{ $toString: '$userId' }, null] },
    // The two stronger source-identity signals (#2238). Null on the doors that record neither,
    // which is the file-name tier this report used before they existed.
    relativePath: { $ifNull: ['$relativePath', null] },
    driveFileId: { $ifNull: ['$driveFileId', null] },
    // Which arm admitted this member. The meta-tag is authoritative when present; everything
    // else reaching the caller's $match did so through the prefix arm.
    arm: {
      $cond: [{ $in: [scope.datalakeTag, { $ifNull: ['$tags.name', []] }] }, 'meta-tag', 'prefix'],
    },
  };
}

/**
 * Trim, then drop prefixes that cannot be anchored into a meaningful regex. A blank entry
 * contributes an empty alternation, so `['acme:', '']` becomes `^(acme:|)` and matches every tag
 * name - one bad entry would return the caller's entire non-deleted tag cloud. An all-blank list
 * would likewise become `^()`.
 *
 * The rule is `normalizeTagPrefix`'s, applied here so a direct caller gets the same answer as the
 * lake-resolving ones: trim, and require the trailing colon. Trimming matters because a padded
 * `' acme:'` builds `^( acme:)` and matches nothing, so the lake reads as empty while its files
 * stay browsable. The colon matters because a bare `acme` would match `acmecorp:` tags - a
 * different lake's content.
 *
 * Deduplicated: two lakes may legitimately share a `fileTagPrefix` (it is unreserved for dynamic
 * lakes), and a repeat contributes nothing but a duplicated regex arm - which the counters below
 * pay for per query. `byPrefix` is keyed by prefix, so a repeat would only overwrite its own key.
 *
 * NOTE for `countDataLakeUniqueFilesByPrefix`: `byPrefix` is therefore keyed by the NORMALIZED
 * prefix, so a consumer indexing it with a raw stored value must normalize too.
 */
const usableTagPrefixes = (tagPrefixes: string[]): string[] => [
  ...new Set(tagPrefixes.map(p => p.trim()).filter(p => p.length > 0 && p.endsWith(':'))),
];

interface IFabFileChunkModel extends Model<IFabFileChunkDocument> {}

export interface IFabFileModel extends Model<IFabFileDocument> {}

/**
 * The vector-bearing chunks of one file that carry no `embeddingModel` yet, however the blank is
 * spelled. Shared rather than copied so `updateEmbeddingModel` (which fills these rows) and
 * `countUnlabeledVectorChunksByFabFileId` (which counts them) cannot drift into describing
 * different row sets - the file label derived from the count assumes the update is about to fill
 * exactly those rows. A fresh object per call because callers hand it straight to Mongoose.
 */
const unlabeledVectorChunkFilter = (fabFileId: string) => ({
  fabFileId,
  'vector.0': { $exists: true },
  $or: [{ embeddingModel: { $exists: false } }, { embeddingModel: null }, { embeddingModel: '' }],
});

/** Atlas `$vectorSearch` rejects a `numCandidates` above this. */
const ATLAS_MAX_NUM_CANDIDATES = 10_000;

/** Cosine similarity is undefined for a zero vector, so a probe query needs a real direction. */
const randomUnitVector = (dimensions: number): number[] => {
  const raw = Array.from({ length: dimensions }, () => Math.random() * 2 - 1);
  const norm = Math.hypot(...raw) || 1;
  return raw.map(v => v / norm);
};

export class FabFileChunkRepository extends BaseRepository<IFabFileChunkDocument> implements IFabFileChunkRepository {
  constructor(private fabFileChunkModel: IFabFileChunkModel) {
    super(fabFileChunkModel);
  }

  async deleteManyByFabFileId(fabFileId: string) {
    await this.fabFileChunkModel.deleteMany({ fabFileId });
  }

  async distinctRetrievalIndexModelsByFabFileIds(fabFileIds: string[]): Promise<string[]> {
    if (fabFileIds.length === 0) return [];
    // Both fields, not just the readiness stamp - see IFabFileChunk.retrievalIndexModel. Two
    // `distinct` calls rather than one aggregate so each still rides the { fabFileId: 1, _id: 1 }
    // compound index below for the filter half of the scan.
    const [indexed, stamped] = await Promise.all([
      this.fabFileChunkModel.distinct('retrievalIndexModel', {
        fabFileId: { $in: fabFileIds },
        retrievalIndexModel: { $ne: null },
      }),
      this.fabFileChunkModel.distinct('embeddingModel', {
        fabFileId: { $in: fabFileIds },
        embeddingModel: { $ne: null },
      }),
    ]);
    return [...new Set([...indexed, ...stamped])];
  }

  async retrievalIndexModelsByFabFileIds(fabFileIds: string[]): Promise<Record<string, string[]>> {
    if (fabFileIds.length === 0) return {};
    // Same fields as distinctRetrievalIndexModelsByFabFileIds, grouped instead of flattened.
    // `$addToSet` dedupes per file, matching `distinct`'s semantics within each group; it skips a
    // MISSING field but keeps an explicit null, hence the filter when the two sets are merged.
    const rows = await this.fabFileChunkModel.aggregate<{ _id: string; models: (string | null)[] }>([
      {
        $match: {
          fabFileId: { $in: fabFileIds },
          $or: [{ retrievalIndexModel: { $ne: null } }, { embeddingModel: { $ne: null } }],
        },
      },
      {
        $group: {
          _id: '$fabFileId',
          models: { $addToSet: '$retrievalIndexModel' },
          stampedModels: { $addToSet: '$embeddingModel' },
        },
      },
      { $project: { models: { $setUnion: ['$models', '$stampedModels'] } } },
    ]);
    const byFile: Record<string, string[]> = {};
    for (const row of rows) {
      const models = row.models.filter((model): model is string => typeof model === 'string');
      if (models.length > 0) byFile[String(row._id)] = models;
    }
    return byFile;
  }

  async confirmRetrievalIndexed(chunkIds: string[], model: string): Promise<void> {
    if (chunkIds.length === 0) return;
    await this.fabFileChunkModel.updateMany(
      { _id: { $in: chunkIds } },
      { $set: { retrievalIndexConfirmedModel: model } }
    );
  }

  async clearRetrievalIndexConfirmed(chunkIds: string[], model: string): Promise<void> {
    if (chunkIds.length === 0) return;
    await this.fabFileChunkModel.updateMany(
      { _id: { $in: chunkIds }, retrievalIndexConfirmedModel: model },
      { $unset: { retrievalIndexConfirmedModel: '' } }
    );
  }

  async clearRetrievalIndexConfirmedByFabFileIds(fabFileIds: string[]): Promise<void> {
    if (fabFileIds.length === 0) return;
    // Every model, not one: archive/delete removes a file's documents from whatever index they were
    // ever dispatched to, so any confirmation the file carries is stale afterward.
    await this.fabFileChunkModel.updateMany(
      { fabFileId: { $in: fabFileIds }, retrievalIndexConfirmedModel: { $ne: null } },
      { $unset: { retrievalIndexConfirmedModel: '' } }
    );
  }

  async annResidentFabFileIds(fabFileIds: string[], model: string): Promise<string[]> {
    if (fabFileIds.length === 0) return [];
    // Denominator is `embeddingModel`, not `retrievalIndexModel` - see the interface docblock for
    // why the latter can be skipped by a rolling self-host enable. Rides the new
    // { fabFileId: 1, embeddingModel: 1, retrievalIndexConfirmedModel: 1 } index below for both the
    // filter and the $cond projection, and touches no `vector` field - this runs on the retrieval
    // hot path, unlike the removal resolver above.
    const rows = await this.fabFileChunkModel.aggregate<{ _id: string; dispatched: number; confirmed: number }>([
      { $match: { fabFileId: { $in: fabFileIds }, embeddingModel: model } },
      {
        $group: {
          _id: '$fabFileId',
          dispatched: { $sum: 1 },
          confirmed: { $sum: { $cond: [{ $eq: ['$retrievalIndexConfirmedModel', model] }, 1, 0] } },
        },
      },
      { $match: { $expr: { $eq: ['$confirmed', '$dispatched'] } } },
    ]);
    return rows.map(row => String(row._id));
  }

  async bulkInsert(chunks: Omit<IFabFileChunkDocument, 'id'>[]) {
    const result = await this.fabFileChunkModel.insertMany(chunks);

    return result.map(d => d.toJSON());
  }

  async findByFabFileId(fabFileId: string) {
    return this.fabFileChunkModel.find({ fabFileId });
  }

  /**
   * The first `limit` chunks of one file as TEXT ONLY, ascending by `_id` (insertion order, which
   * bulkInsert preserves - there is no chunkIndex on the schema).
   *
   * Exists because `findByFabFileId` is unbounded and returns whole documents INCLUDING `vector`,
   * which is the overwhelming bulk of a chunk row. The inconsistency detector (#2242) needs prose and
   * nothing else, over a bounded sample, so it gets a read that cannot accidentally pull embeddings
   * into app memory. Deliberately per-file rather than batched: one `$in` across a lake with a `$push`
   * would accumulate every chunk before any cap applied, which is the opposite of bounded.
   */
  async findChunkTextSample(fabFileId: string, limit: number): Promise<string[]> {
    const rows = await this.fabFileChunkModel
      .find({ fabFileId }, { text: 1, _id: 0 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return rows.map(row => (row as { text?: string }).text ?? '').filter(Boolean);
  }

  /**
   * One deterministic page of vector-bearing chunks for the given files, ascending by `_id`.
   * Vectorless chunks are filtered at the DB layer and only the fields semantic search needs
   * are projected; `.lean()` skips Mongoose hydration.
   *
   * The chunk's OWN `embeddingModel` is one of those fields, read by the two data-lake cosine scans
   * (semanticDataLakeSearch and ChatCompletionFeatures) to classify each row against the query's
   * model. NOT by every caller: the attachment scan, `cosineSearch` in b4m-core/utils/src/llm,
   * pages through this same method and still guards on vector WIDTH alone.
   *
   * For the two that do read it, the FILE label they would otherwise fall back on is deliberately
   * blank for a file whose chunks span two spaces (see stampChunkEmbeddingModel) - blank is never
   * foreign, so without this a split file reaches the ranker with no cross-model guard at all, and
   * width cannot stand in for one when ten registered models share 1024 dims.
   *
   * `_id` is unique, so sorting on it is a TOTAL order and `_id > afterChunkId` is an exact
   * keyset cursor - no rows skipped or duplicated across pages regardless of the query plan.
   * That is what lets a caller walk a corpus larger than memory and still get a reproducible
   * result; the previous unsorted `.limit(cap)` returned an arbitrary slice instead.
   * Up to a couple hundred file ids the { fabFileId: 1, _id: 1 } index serves this as a
   * non-blocking SORT_MERGE across the $in. Past the planner's $in-explosion limit it cannot build
   * that plan and falls back to an _id range scan with a filter - a cap on the number of ids, not
   * on how much of the collection they cover; the `limit` keeps that bounded either way.
   */
  async findVectorsByFabFileIds(fabFileIds: string[], options: { limit?: number; afterChunkId?: string } = {}) {
    if (fabFileIds.length === 0) return [];
    const { limit = 10_000, afterChunkId } = options;
    const docs = await this.fabFileChunkModel
      .find({
        fabFileId: { $in: fabFileIds },
        vector: { $exists: true, $ne: [] },
        ...(afterChunkId ? { _id: { $gt: afterChunkId } } : {}),
      })
      .select({ _id: 1, fabFileId: 1, text: 1, vector: 1, embeddingModel: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => ({
      id: String(d._id),
      fabFileId: String(d.fabFileId),
      text: d.text ?? '',
      vector: (d.vector as number[]) ?? [],
      embeddingModel: (d.embeddingModel as string | null | undefined) ?? null,
    }));
  }

  /**
   * One deterministic page of chunk fields for the given files, `vector` excluded. See
   * IFabFileChunkRepository.findChunkFieldsByFabFileIds for what it is for.
   *
   * Unlike `findVectorsByFabFileIds` there is no `vector: { $exists: true, $ne: [] }` filter: a
   * planner reading a whole lake has to see the vectorless chunks too, or it plans over a corpus
   * smaller than the one it is describing. Same keyset contract, same $in caveat - batch the file
   * ids rather than passing a whole lake's worth.
   *
   * A paging caller MUST pass the same number as its pager's page size: `readAllPages` stops on a
   * short page, so a `limit` below that size looks like the end of the corpus and truncates it.
   */
  async findChunkFieldsByFabFileIds(fabFileIds: string[], options: { limit?: number; afterChunkId?: string } = {}) {
    if (fabFileIds.length === 0) return [];
    const { limit = 10_000, afterChunkId } = options;
    const docs = await this.fabFileChunkModel
      .find(
        {
          fabFileId: { $in: fabFileIds },
          ...(afterChunkId ? { _id: { $gt: afterChunkId } } : {}),
        },
        // The mapper below returns a fixed literal, so no caller can observe whether `vector`
        // crossed the wire - excluding it here is the entire point of this read.
        { _id: 1, fabFileId: 1, text: 1, tokenCount: 1, embeddingModel: 1 }
      )
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => ({
      id: String(d._id),
      fabFileId: String(d.fabFileId),
      text: d.text ?? '',
      // Deliberately not defaulted to 0: an absent count means "unknown", and a caller planning a
      // spend has to substitute its own overestimate rather than quote a chunk as free.
      tokenCount: d.tokenCount,
      embeddingModel: d.embeddingModel,
    }));
  }

  /**
   * One deterministic page of chunk TEXT for a single file, ascending by `_id`.
   *
   * Deliberately separate from `findVectorsByFabFileIds`: that reader filters
   * `vector: { $exists: true, $ne: [] }`, which is right for cosine but would DROP a
   * vectorless chunk that still carries text. A text consumer needs every chunk,
   * vectorized or not, so reusing it here would silently lose content.
   *
   * Same keyset contract as the vector reader: `_id` is unique, so the order is total and
   * `afterChunkId` is an exact cursor - paging never skips or repeats a chunk.
   */
  async findTextsByFabFileId(fabFileId: string, options: { limit?: number; afterChunkId?: string } = {}) {
    const { limit = 1_000, afterChunkId } = options;
    const docs = await this.fabFileChunkModel
      .find({
        fabFileId,
        ...(afterChunkId ? { _id: { $gt: afterChunkId } } : {}),
      })
      .select({ _id: 1, text: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => ({ id: String(d._id), text: d.text ?? '' }));
  }

  /**
   * Every chunk of a file, vectorless ones included. Callers that page a bounded window
   * need this to tell "you are holding the whole file" from "you are holding a slice" -
   * counting only what a projected reader returned cannot make that distinction.
   */
  async countByFabFileId(fabFileId: string): Promise<number> {
    return this.fabFileChunkModel.countDocuments({ fabFileId });
  }

  async findUnderChunkedFabFileIds(fabFileIds: string[], tokenThreshold: number): Promise<string[]> {
    if (fabFileIds.length === 0) return [];
    // Match on tokenCount first so only oversized chunks feed the group; the { fabFileId: 1, _id: 1 }
    // index serves the id-set half. Worst-first ($sort on the max oversized chunk) so a bounded
    // rebuild wave repairs the least-retrievable files before the marginal ones.
    const rows = await this.fabFileChunkModel.aggregate<{ _id: string }>([
      { $match: { fabFileId: { $in: fabFileIds }, tokenCount: { $gt: tokenThreshold } } },
      { $group: { _id: '$fabFileId', maxTokenCount: { $max: '$tokenCount' } } },
      { $sort: { maxTokenCount: -1 } },
    ]);
    return rows.map(r => r._id);
  }

  async findFabFileIdsWithChunks(fabFileIds: string[]): Promise<Set<string>> {
    if (fabFileIds.length === 0) return new Set();
    // Same shape as findUnderChunkedFabFileIds: $match on the id set, $group to distinct fabFileId,
    // both served by the { fabFileId: 1, _id: 1 } index. No chunk content is read.
    const rows = await this.fabFileChunkModel.aggregate<{ _id: string }>([
      { $match: { fabFileId: { $in: fabFileIds } } },
      { $group: { _id: '$fabFileId' } },
    ]);
    return new Set(rows.map(r => r._id));
  }

  /**
   * The file's vectorize rollup, computed in ONE pass over its chunks (the fetch is unavoidable -
   * `vector` is in no index - so it must not be paid twice per batch):
   *  - `terminalChunkCount`: chunks that have a vector OR are oversized past the model context window
   *    (permanently unembeddable). This is `vectorizedChunkCount`, recomputed from source so an SQS
   *    redelivery of a partial-batch message is idempotent (no `+=` double-counting).
   *  - `embeddedChunkCount` / `embeddedCharCount`: only chunks that TRULY carry a vector (lake-health
   *    P3, #1666), where an oversized-unembeddable chunk counts toward terminal but NOT here.
   * Scoped to one file at vectorize completion, on the {fabFileId,_id} index - not a lake-wide scan.
   */
  async computeChunkVectorRollup(
    fabFileId: string,
    contextWindow: number
  ): Promise<{ terminalChunkCount: number; embeddedChunkCount: number; embeddedCharCount: number }> {
    const hasVector = { $gt: [{ $size: { $ifNull: ['$vector', []] } }, 0] };
    const isTerminal = { $or: [hasVector, { $gt: ['$tokenCount', contextWindow] }] };
    const charLen = { $ifNull: ['$charLength', 0] };
    const [agg] = await this.fabFileChunkModel.aggregate<{
      terminalChunkCount: number;
      embeddedChunkCount: number;
      embeddedCharCount: number;
    }>([
      { $match: { fabFileId } },
      {
        $group: {
          _id: null,
          terminalChunkCount: { $sum: { $cond: [isTerminal, 1, 0] } },
          embeddedChunkCount: { $sum: { $cond: [hasVector, 1, 0] } },
          embeddedCharCount: { $sum: { $cond: [hasVector, charLen, 0] } },
        },
      },
      { $project: { _id: 0, terminalChunkCount: 1, embeddedChunkCount: 1, embeddedCharCount: 1 } },
    ]);
    return agg ?? { terminalChunkCount: 0, embeddedChunkCount: 0, embeddedCharCount: 0 };
  }

  async findAnyChunkId(fabFileId: string): Promise<string | null> {
    const doc = await this.fabFileChunkModel.findOne({ fabFileId }).select({ _id: 1 }).lean();
    return doc ? String(doc._id) : null;
  }

  async findVectorlessChunkIds(fabFileId: string): Promise<string[]> {
    const docs = await this.fabFileChunkModel
      .find({ fabFileId, 'vector.0': { $exists: false } })
      .select({ _id: 1 })
      .lean();
    return docs.map(d => String(d._id));
  }

  /**
   * Label this file's still-UNLABELED chunks with the model their vectors were generated under.
   *
   * Scoped to unlabeled on purpose - it used to be an unfiltered `updateMany({ fabFileId })`, and a
   * file's chunks are fanned across several vectorize messages that each resolve their own model
   * (see resolveEmbeddingWithKeylessFallback). If a credential appears or lapses mid-ingest, one
   * message writes 1024-dim vectors and a later one 1536-dim, and a blanket `$set` from whichever
   * message observed the file complete relabeled BOTH halves with its own model - silently
   * mislabeling half the file's vectors at the wrong dimensionality, undetectably, with no repair
   * short of a full re-embed. The vectorize handler now labels each chunk in the same transaction
   * that stores its vector, so this only fills what predates that (legacy chunks, and the
   * packages/scripts/datalake backfill's whole purpose) and can no longer overwrite a truthful label
   * with a different one.
   *
   * Safe to scope this way because a re-chunk is never an in-place relabel: `commitFabFileChunks`
   * deletes every chunk of the file and inserts fresh, unlabeled ones (fabFileService/chunk.ts), so
   * there is no path on which a stale label needs correcting here.
   *
   * Scoped to VECTOR-BEARING chunks for the second half of the same reason. The label names the
   * space a chunk's vector lives in, so a chunk with no vector has no space to name and must stay
   * blank. Oversized chunks are the ones this bites: they are skipped at embed time yet still count
   * as terminal in the rollup, so a file made entirely of them reaches completion with nothing
   * embedded - and an unscoped update stamped every one of them with a model that never touched
   * them. That is not just cosmetic, because `distinctEmbeddingModelsByFabFileId` reads these
   * labels back as evidence about the file's vectors.
   */
  async updateEmbeddingModel(fabFileId: string, embeddingModel: string): Promise<void> {
    await this.fabFileChunkModel.updateMany(unlabeledVectorChunkFilter(fabFileId), { $set: { embeddingModel } });
  }

  /**
   * Every distinct non-blank `embeddingModel` this file's VECTOR-BEARING chunks declare. More than
   * one means the file's vectors span two spaces (and so two widths) - the mid-ingest credential
   * change described on `updateEmbeddingModel`. The vectorize handler reads this at file completion
   * to decide whether a single file-level label would be a lie.
   *
   * Vectorless chunks are excluded because the question is which spaces the file's VECTORS occupy,
   * and a chunk with no vector occupies none. They should carry no label at all (see
   * `updateEmbeddingModel`); the filter also keeps rows written before that scoping from voting.
   * An EMPTY result is meaningful and not the same as a one-model result: it means nothing in this
   * file has been embedded, so there is no space to name.
   */
  async distinctEmbeddingModelsByFabFileId(fabFileId: string): Promise<string[]> {
    const models = await this.fabFileChunkModel.distinct('embeddingModel', {
      fabFileId,
      'vector.0': { $exists: true },
      embeddingModel: { $nin: [null, ''] },
    });
    return models.filter((model): model is string => typeof model === 'string');
  }

  /**
   * How many of this file's VECTOR-BEARING chunks still carry no `embeddingModel` - exactly the
   * rows `updateEmbeddingModel` is about to fill, through the one shared filter so the two cannot
   * drift apart into answering about different rows.
   *
   * `distinctEmbeddingModelsByFabFileId` alone cannot answer the question the file label needs:
   * it returns an empty set both for a file with no vectors at all and for one whose vectors are
   * all unlabeled, and those want OPPOSITE labels (unknown vs. the model about to be stamped).
   * This count is what separates them. It also says whether the pending stamp will write anything,
   * which is what stops a message that embedded nothing from voting its own model into the set.
   */
  async countUnlabeledVectorChunksByFabFileId(fabFileId: string): Promise<number> {
    return this.fabFileChunkModel.countDocuments(unlabeledVectorChunkFilter(fabFileId));
  }

  /**
   * One page of vector-bearing chunks that predate the `embeddingModel` discriminator field,
   * ascending by `_id` - the backfill script's keyset cursor (see packages/scripts/datalake).
   * Vectorless chunks are excluded: there is nothing to attribute a model to. Only `vector`'s
   * LENGTH is projected, not its contents - the backfill only needs the width to guess a
   * legacy file's model, and pulling full vectors here would be a large, pointless payload.
   */
  async findChunksMissingEmbeddingModel(options: { limit?: number; afterChunkId?: string } = {}) {
    const { limit = 5_000, afterChunkId } = options;
    const docs = await this.fabFileChunkModel
      .find({
        embeddingModel: { $exists: false },
        vector: { $exists: true, $ne: [] },
        ...(afterChunkId ? { _id: { $gt: afterChunkId } } : {}),
      })
      .select({ _id: 1, fabFileId: 1, vector: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => ({
      id: String(d._id),
      fabFileId: String(d.fabFileId),
      vectorLength: Array.isArray(d.vector) ? d.vector.length : 0,
    }));
  }

  /**
   * Atlas `$vectorSearch` over a bounded file subset, scoped to one embedding model - the
   * caller (see dataLakeService/atlasVectorSearch.ts) is responsible for only passing files it
   * has already established are Atlas-eligible for `model`. Returns [] rather than throwing when
   * `model` has no registered Atlas index, so a caller that forgets the eligibility check fails
   * closed (falls back to the brute-force scan) instead of hitting a server-side index-not-found
   * error.
   */
  async vectorSearch(
    fileIds: string[],
    queryVector: number[],
    model: string,
    options: { limit?: number; includeText?: boolean } = {}
  ): Promise<Array<{ id: string; fabFileId: string; text: string; score: number }>> {
    if (fileIds.length === 0) return [];
    const target = getAtlasIndexForModel(model);
    if (!target) return [];

    const { limit = 50, includeText = true } = options;
    // Atlas applies `filter` DURING HNSW traversal, not as a post-filter, but recall still
    // degrades as the filter gets more selective relative to the collection - and `fabfilechunks`
    // holds every user's chunks, while `fileIds` here is usually a handful of files out of that
    // whole collection. Scaling candidates with the file-set size (not just `limit`) keeps the
    // pool wide enough for a highly selective query; the per-file multiplier is a starting point,
    // not a measured constant - retune against a real lake if recall still looks low in practice.
    // Floored at 100, capped at Atlas's 10_000 max.
    const numCandidates = Math.min(ATLAS_MAX_NUM_CANDIDATES, Math.max(limit * 10, fileIds.length * 50, 100));

    const pipeline = [
      {
        $vectorSearch: {
          index: target.name,
          path: 'vector',
          queryVector,
          numCandidates,
          limit,
          filter: { $and: [{ fabFileId: { $in: fileIds } }, { embeddingModel: model }] },
        },
      },
      {
        $project: {
          _id: 1,
          fabFileId: 1,
          ...(includeText ? { text: 1 } : {}),
          score: { $meta: 'vectorSearchScore' },
        },
      },
    ];

    // any: $vectorSearch and the $meta vectorSearchScore projection are Atlas-only aggregation
    // syntax outside Mongoose's typed PipelineStage union.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const docs = await this.fabFileChunkModel.aggregate(pipeline as any);
    return docs.map((d: { _id: unknown; fabFileId: unknown; text?: string; score: number }) => ({
      id: String(d._id),
      fabFileId: String(d.fabFileId),
      text: d.text ?? '',
      score: d.score,
    }));
  }

  /**
   * One wide `$vectorSearch` over `model`'s whole index partition, so mongot keeps the index's
   * pages resident between lake turns (see apps/workers/src/cron/dataLakeVectorIndexKeepWarm.ts).
   * It walks as many candidates as a large-lake forced-retrieval pick does, and each run's random
   * query vector lands in a different region of the graph. Returns null when `model` has no
   * registered Atlas index.
   */
  async warmVectorIndex(model: string): Promise<{ hits: number } | null> {
    const target = getAtlasIndexForModel(model);
    if (!target) return null;
    const pipeline = [
      {
        $vectorSearch: {
          index: target.name,
          path: 'vector',
          queryVector: randomUnitVector(target.numDimensions),
          numCandidates: ATLAS_MAX_NUM_CANDIDATES,
          limit: 1,
          filter: { embeddingModel: model },
        },
      },
      { $project: { _id: 1 } },
    ];
    // any: Atlas-only aggregation syntax, same boundary as vectorSearch above.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const docs = await this.fabFileChunkModel.aggregate(pipeline as any);
    return { hits: docs.length };
  }

  async getAtlasIndexStatus(model: string): Promise<{ queryable: boolean; status: string } | null> {
    return getAtlasIndexStatusForModel(mongoose.connection, model);
  }

  /**
   * One page of chunk ids still missing `charLength`, ascending by `_id` - the char-length
   * backfill's keyset cursor (packages/scripts/datalake/backfill-chunk-char-length.ts).
   * `charLength: null` deliberately matches missing AND explicit null.
   */
  async findChunkIdsMissingCharLength(options: { limit?: number; afterChunkId?: string } = {}): Promise<string[]> {
    const { limit = 5_000, afterChunkId } = options;
    const docs = await this.fabFileChunkModel
      .find({ charLength: null, ...(afterChunkId ? { _id: { $gt: afterChunkId } } : {}) })
      .select({ _id: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => String(d._id));
  }

  /**
   * Stamp `charLength` on the given chunks server-side: a pipeline update computing $strLenCP
   * over the stored text, so chunk text never leaves the database. Counts Unicode code points -
   * the same number countCodePoints produces on the live write path (see that helper's comment
   * for why the two must agree).
   */
  async backfillCharLengthByIds(chunkIds: string[]): Promise<number> {
    if (chunkIds.length === 0) return 0;
    const result = await this.fabFileChunkModel.updateMany(
      { _id: { $in: chunkIds } },
      [{ $set: { charLength: { $strLenCP: '$text' } } }],
      { updatePipeline: true }
    );
    return result.modifiedCount;
  }

  /** Sum of a file's chunks' charLength, unstamped chunks counted as 0 - backfill phase 2 input. */
  async sumChunkCharLengthByFabFileId(fabFileId: string): Promise<number> {
    const [agg] = await this.fabFileChunkModel.aggregate<{ total: number }>([
      { $match: { fabFileId } },
      { $group: { _id: null, total: { $sum: { $ifNull: ['$charLength', 0] } } } },
    ]);
    return agg?.total ?? 0;
  }

  async computeFileChunkRollups(fabFileId: string): Promise<{
    chunkedCharCount: number;
    maxChunkCharLength: number;
    embeddedChunkCount: number;
    embeddedCharCount: number;
  }> {
    // All four lake-health (#1666) file rollups in ONE pass over the file's chunks, for the backfill.
    // `vector` size, not `vector.0` existence, because the per-chunk conditional cannot pre-filter -
    // the same pass also sums ALL chunks for chunkedCharCount/maxChunkCharLength. Server-side; one-time.
    const isEmbedded = { $gt: [{ $size: { $ifNull: ['$vector', []] } }, 0] };
    const charLen = { $ifNull: ['$charLength', 0] };
    const [agg] = await this.fabFileChunkModel.aggregate<{
      chunkedCharCount: number;
      maxChunkCharLength: number;
      embeddedChunkCount: number;
      embeddedCharCount: number;
    }>([
      { $match: { fabFileId } },
      {
        $group: {
          _id: null,
          chunkedCharCount: { $sum: charLen },
          maxChunkCharLength: { $max: charLen },
          embeddedChunkCount: { $sum: { $cond: [isEmbedded, 1, 0] } },
          embeddedCharCount: { $sum: { $cond: [isEmbedded, charLen, 0] } },
        },
      },
      { $project: { _id: 0, chunkedCharCount: 1, maxChunkCharLength: 1, embeddedChunkCount: 1, embeddedCharCount: 1 } },
    ]);
    return agg ?? { chunkedCharCount: 0, maxChunkCharLength: 0, embeddedChunkCount: 0, embeddedCharCount: 0 };
  }
}

const FabFileChunkSchema = new Schema<IFabFileChunkDocument, IFabFileModel>(
  {
    text: { type: String, required: true },
    fabFileId: {
      type: String,
      ref: 'FabFile',
      required: true,
      // A data constraint, not an optimization: the `ref` above already promises this addresses a
      // FabFile by `_id`, but the field is a plain String, so anything stringifies into it cleanly.
      // Rows holding a whole serialized FabFile document got in that way and were invisible to every
      // `fabFileId` query - retrieval, rollups, and `deleteManyByFabFileId`'s reap alike - so they
      // were unreachable dead weight that also crashed the embedding-model backfill. Same
      // `isObjectIdOrHexString` test the read paths use to decide a value can address a row
      // (`usableObjectIds`, b4m-core/db-core/src/utils/mongo.ts).
      validate: {
        validator: (value: string) => mongoose.isObjectIdOrHexString(value),
        message: 'fabFileId must be a 24-character hex ObjectId string',
      },
    },
    tokenCount: { type: Number, required: true },
    // Unicode code points of `text` (countCodePoints / $strLenCP); see IFabFileChunk.charLength.
    charLength: { type: Number, required: false },
    vector: { type: [Number], required: false },
    embeddingModel: { type: String, required: false },
    // Index residency, NOT readiness - see IFabFileChunk.retrievalIndexModel for why the two
    // cannot be the same field.
    retrievalIndexModel: { type: String, required: false },
    // Confirmed residency, written after the index write - see IFabFileChunk.retrievalIndexConfirmedModel.
    retrievalIndexConfirmedModel: { type: String, required: false },
  },
  {
    timestamps: true,
    virtuals: true,
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        ret.id = ret._id.toString();
      },
    },
    toObject: {
      virtuals: true,
      transform: (_doc, ret) => {
        ret.id = ret._id.toString();
      },
    },
  }
);

// Equality on the prefix + sort on `_id` lets the planner SORT_MERGE the per-file index scans
// instead of collecting and sorting them, which is what keeps findVectorsByFabFileIds' keyset
// paging non-blocking. This compound's leftmost prefix already serves the bare `fabFileId` reads
// (findByFabFileId, findTextsByFabFileId, countByFabFileId, deleteManyByFabFileId,
// computeChunkVectorRollup), and a `{ _id: 1, fabFileId: 1 }` buys nothing over `_id_` since
// `vector` is in neither index, so both plans fetch anyway. Environments deployed before this
// still held those two as orphans; 20260810000000_drop-legacy-fabfilechunk-indexes.ts drops them.
// Nothing recreates them, because autoIndex only builds what is declared here.
// fabFileChunkIndexes.test.ts pins the set (now the two below it, not just this one).
FabFileChunkSchema.index({ fabFileId: 1, _id: 1 });

// Covers annResidentFabFileIds' aggregate: without it, `retrievalIndexConfirmedModel` is not part
// of any index, so the { fabFileId: 1, _id: 1 } compound above serves only the `fabFileId` filter
// and every matching chunk row is FETCHED in full - including `vector`, on the retrieval hot path -
// before the aggregation ever applies. With this index the match, group and projection are all
// covered from the index alone.
FabFileChunkSchema.index({ fabFileId: 1, embeddingModel: 1, retrievalIndexConfirmedModel: 1 });

export const FabFileChunk =
  (mongoose.models.FabFileChunk as IFabFileChunkModel) ??
  mongoose.model<IFabFileChunkDocument, IFabFileChunkModel>('FabFileChunk', FabFileChunkSchema);

export const fabFileChunkRepository = new FabFileChunkRepository(FabFileChunk);

/**
 * Projection for metadata-only reads. Drops the heavy payload fields (matching
 * the exclusion used by `executeSearch`) AND the two URL-bearing fields, so a
 * metadata read can never carry a downloadable link even if a caller later
 * forwards the document verbatim.
 */
const METADATA_ONLY_PROJECTION = { content: 0, chunks: 0, vector: 0, presignedUrl: 0, fileUrl: 0 } as const;

/**
 * The citability projection, shared by the two readers that return it so their field lists cannot
 * drift - `findCitableFieldsWithTagsByIds` is this plus `tags`, and the difference between them is
 * meant to be exactly that one field.
 *
 * KNOWN GAP, pre-existing and NOT closed here. `isRetrievalExcluded` reads five fields; three of them
 * - `chunkStallReason`, `notes`, `chunkRebuildRequestedAt` - are not projected, and all three are
 * optional, so a row from here type-checks against that predicate and simply reads them as absent.
 * On a `vectorizedOnly` filter that makes `stalledByConvergence` unconditionally false, so the
 * convergence-stall exemption that arm documents as load-bearing cannot fire, and a stalled file is
 * dropped upstream of the withhold that exists to name it.
 *
 * Reachable, not theoretical: `findCitableFieldsByIds` backs `createReachableSourcesResolver`
 * (packages/server-utils/src/memory/lakeSourceReachability.ts), which passes a session-derived filter, and
 * `retrievalVectorizedOnly` is settable per session through the session-create schema. No in-tree
 * path sets it by default, which is the only reason this is latent rather than live - do not read
 * that as a guarantee.
 *
 * Not widened here because the fix is not free and this projection is not this change's to rewrite:
 * `notes` is owner-authored free text and the tagless reader runs once per cited source on every chat
 * turn that touches a lake. No caller narrows its way around the gap either - excluding
 * `vectorizedOnly` from an options type would make it unrepresentable, and nothing does - so the live
 * reader is the only shape it has. Widen this projection before relying on a `vectorizedOnly` verdict.
 */
const CITABLE_PROJECTION =
  '_id deletedAt archivedAt chunkCount vectorizedChunkCount embeddingModel fileName vectorized createdAt';

/**
 * Public summary fields plus every `IndexStateFile` key (services dataLakeService/retrievalUnavailable.ts),
 * so `classifyIngestionStatus` sees the same input it would from a full document. Must stay in sync
 * with that type.
 */
export const LAKE_MEMBER_PAGE_PROJECTION =
  'fileName mimeType fileSize moderationStatus createdAt chunkCount vectorizedChunkCount error chunkStallReason notes chunkRebuildRequestedAt';

/** Row cap for unbounded metadata listings. */
const CHARGE_STATE_PROJECTION = {
  userId: 1,
  organizationId: 1,
  fileSize: 1,
  storageChargedAt: 1,
  status: 1,
  createdAt: 1,
} as const;

type ChargeStateRow = {
  _id: unknown;
  userId: unknown;
  organizationId?: string | null;
  fileSize?: number | null;
  storageChargedAt?: Date | null;
  status?: string | null;
  createdAt?: Date | null;
};

const toChargeState = (row: ChargeStateRow): FabFileChargeState => ({
  userId: String(row.userId),
  organizationId: row.organizationId ?? undefined,
  fileSize: row.fileSize ?? undefined,
  storageChargedAt: row.storageChargedAt ?? undefined,
  status: row.status ?? undefined,
  createdAt: row.createdAt ?? undefined,
});

/** A sweep's per-row result: the owner fields plus the bytes it was charged (chargedBytes). */
const toSweptFile = (row: ChargeStateRow): DataLakeSweptFile => ({
  id: String(row._id),
  userId: String(row.userId),
  ...(row.organizationId ? { organizationId: row.organizationId } : {}),
  fileSize: chargedBytes(row),
});

const METADATA_PAGE_CAP = 500;

/** In-flight per-document resets in resetChunkStateByIds. Kept near the connection pool size
 *  (maxPoolSize defaults to 2) so a wave cannot monopolize every connection in the process. */
const RESET_CONCURRENCY = 10;

// Lakes per `$facet` aggregate in countDataLakeFilesByMembership and the ceiling on the
// per-prefix branch count in countDataLakeUniqueFilesByPrefix. Each branch is an extra in-memory
// pass over the chunk's matched union, so this trades round trips against the server-side work
// one query does.
const LAKE_COUNT_CHUNK = 25;

/** Byte ceiling for one lake-count aggregate's query document, well under the 16MB BSON limit.
 *  Only countDataLakeUniqueFilesByPrefix needs it: its per-prefix filter carries the caller's
 *  ownership filter, which is itself O(lakes) - it names every accessible lake - so a FIXED
 *  branch count makes the document quadratic in the lake count. It crossed the BSON limit at
 *  ~640 lakes and the endpoint 500d. Branch count is derived from this budget instead, so the
 *  document stays bounded at any lake count. countDataLakeFilesByMembership needs no such
 *  derivation: its per-scope filter names one lake, so its documents are O(LAKE_COUNT_CHUNK). */
const LAKE_COUNT_QUERY_BUDGET_BYTES = 4_000_000;

/** Chunk aggregates in flight per lake-count leg. Same reasoning as RESET_CONCURRENCY: the pool
 *  defaults to 2, so a handful in flight keeps it busy while the next query is planned, and the
 *  cap stops one admin request monopolizing every connection - the two legs run concurrently with
 *  each other, so an unbounded fan-out on either starves the other. */
const LAKE_COUNT_CONCURRENCY = 4;

/** Runs `task` over `items` in batches of `limit`, awaiting each batch before starting the next.
 *  A batch barrier, not a sliding window: one slow item holds up its batch's successors. */
const mapBounded = async <T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += limit) {
    results.push(...(await Promise.all(items.slice(i, i + limit).map(task))));
  }
  return results;
};

/** Evidence that a file's embedding run is over, as opposed to one still on its first pass. */
const vectorRunOverClauses = (cutoff: Date) => [
  { error: { $nin: [null, ''] } },
  { vectorizeFailureCause: { $ne: null } },
  { vectorizeEnqueueFailedAt: { $ne: null } },
  { vectorsPendingSince: { $lt: cutoff } },
  { vectorizeRepairAttemptedAt: { $lt: cutoff } },
];

/** Files short of vectors. The `$type` clause keeps it on the vectorsPendingSince partial index. */
const stuckVectorFilter = (cutoff: Date) => ({
  vectorsPendingSince: { $type: 'date' as const },
  chunkCount: { $gt: 0 },
  deletedAt: null,
  archivedAt: null,
  chunkStallReason: null,
  vectorized: { $ne: true },
  $or: vectorRunOverClauses(cutoff),
});

/**
 * A claimed repair clears the cause and stamps the attempt. Keep in sync with the `running` projection in
 * countVectorRepairGroups and the second-click guard in claimVectorizeRetry.
 */
const runningRepairFilter = (cutoff: Date) => ({
  vectorizeFailureCause: null,
  vectorizeRepairAttemptedAt: { $gte: cutoff },
  $expr: { $not: [{ $gt: ['$vectorizeEnqueueFailedAt', '$vectorizeRepairAttemptedAt'] }] },
});

/**
 * The write that puts a file into the failed state, shared by the first-failure CAS
 * (markFailedIfNotAlready) and the superseding write (supersedeFailureError) so the two can never
 * drift. `isVectorizing: false` beside the error is the load-bearing half: without it a file that
 * failed mid-vectorize reads as in-flight forever to lakeConvergence.
 */
const failedFileFields = (errorMessage: string): { error: string; isVectorizing: boolean } => ({
  error: errorMessage,
  isVectorizing: false,
});

/**
 * One arm of "a rebuild was stamped and has not committed": `in-flight`, for a stamp inside
 * REBUILD_PENDING_STALE_MS (countRebuildingFilesByScope), and `stale`, for an older one
 * (findConvergencePausedFilesByScope's STALE-PENDING arm). Both also require an empty `error`, which
 * is what splits them from countFailedFilesByScope. One predicate because the two arms are
 * complements by construction, and that complementarity is the whole reason the three counts can be
 * read side by side: two hand-written copies 150 lines apart are free to drift.
 *
 * Each caller computes its own `cutoff`, so the arms are cut at slightly different instants - a file
 * landing in the milliseconds between them is counted by both once, and by the stale arm alone on
 * every read after that.
 */
const rebuildPendingArm = (cutoff: Date, arm: 'in-flight' | 'stale') => ({
  chunkRebuildRequestedAt: arm === 'in-flight' ? { $gte: cutoff } : { $lt: cutoff },
  error: { $in: [null, ''] },
});

export class FabFileRepository extends BaseRepository<IFabFileDocument> implements IFabFileRepository {
  shareable: IFabFileRepository['shareable'];
  constructor(
    private fabFileModel: IFabFileModel,
    extensions: { shareable: IFabFileRepository['shareable'] }
  ) {
    super(fabFileModel);
    this.shareable = extensions.shareable;
  }

  async search(
    userId: string,
    search: string,
    filters: FabFileSearchParams['filters'],
    pagination: { page: number; limit: number },
    order: { by: 'createdAt' | 'fileName' | 'fileSize'; direction: 'asc' | 'desc' },
    options?: {
      textSearch?: boolean;
      includeShared?: boolean;
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      restrictToDataLake?: boolean;
      admitFileIds?: string[];
      /** Server-supplied only - see buildOwnershipConditions.lakeMemberships. */
      lakeMemberships?: DataLakeMembershipScope[];
      skipOwnership?: boolean;
      excludeContent?: boolean;
      excludeFilenameMarkers?: string[];
      vectorizedOnly?: boolean;
      /** See executeSearch - opts a lake-scoped search back into curator ruling metadata. */
      includeSupersessionRulings?: boolean;
    }
  ) {
    const query = buildFabFileSearchQuery({ userId, search, filters, pagination, order, options });
    return this.executeSearch(query, pagination.limit);
  }

  /**
   * The distinct generation models behind the caller's own live files, sorted, for a model filter's
   * options. Owner-only on purpose: a shared file's model is not worth a scope-widening query.
   */
  async listGenerationModelIds(userId: string): Promise<string[]> {
    const modelIds: unknown[] = await this.fabFileModel.distinct('sourceMetadata.generation.modelId', {
      userId,
      // The same live-file conjuncts as buildFabFileSearchQuery, so every option can match a file.
      deletedAt: null,
      archivedAt: null,
      'sourceMetadata.generation.modelId': { $type: 'string' },
    });
    return modelIds.filter((id): id is string => typeof id === 'string' && id.length > 0).sort();
  }

  /**
   * One page of ids of the live generated files that list `fileId` in their `derivedFrom`, newest
   * first. No access check: the caller filters the ids through a read door. The `sourceType` and
   * `deletedAt` conjuncts match the partial `derivedFrom.fileId` index.
   */
  async findDerivedChildIds(fileId: string, { limit, skip = 0 }: { limit: number; skip?: number }): Promise<string[]> {
    const children = await this.fabFileModel
      .find(
        {
          'derivedFrom.fileId': fileId,
          sourceType: FabFileSourceType.TOOL_GENERATED,
          deletedAt: null,
          archivedAt: null,
        },
        { _id: 1 }
      )
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .lean();
    return children.map(child => String(child._id));
  }

  async executeSearch(
    query: {
      filter: Record<string, unknown>;
      sort: Record<string, 1 | -1>;
      collation: { locale: string } | null;
      skip: number;
      limit: number;
      excludeContent?: boolean;
      includeSupersessionRulings?: boolean;
    },
    pageSize: number
  ) {
    const findQuery = this.fabFileModel.find(query.filter);

    if (query.collation) {
      findQuery.collation(query.collation);
    }

    if (query.excludeContent) {
      findQuery.select({ content: 0, chunks: 0, vector: 0 });
    }

    // supersededInLakes is `select: false` on the schema (see FabFileSchema) - a plain search never
    // returns it. The curator-supersession collapse (partitionBySupersession) is the one consumer
    // that needs it, so its callers opt in explicitly rather than every search exposing curator
    // ruling metadata by default.
    if (query.includeSupersessionRulings) {
      findQuery.select('+supersededInLakes');
    }

    // Mirror collation on the count query so total can never diverge from the
    // collated find result if a future filter ever adds a string-equality predicate.
    const countQuery = this.fabFileModel.countDocuments(query.filter);
    if (query.collation) countQuery.collation(query.collation);
    const total = await countQuery;

    findQuery.skip(query.skip);
    findQuery.limit(query.limit);
    findQuery.sort(query.sort);

    const result = await findQuery.exec();

    return {
      data: result.slice(0, pageSize).map(r => r.toJSON()),
      hasMore: result.length > pageSize,
      total,
    };
  }

  async findAllInIds(ids: string[]) {
    const result = await this.fabFileModel.find({ _id: { $in: usableObjectIds(ids, 'FabFileModel.findAllInIds') } });
    return result.map(d => d.toObject());
  }

  async findAccessibleInIds(
    ids: string[],
    access: { userId: string; userGroups?: string[] },
    lakeAccess?: AttachmentLakeAccess
  ) {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];
    // Lake arms mirror `getAccessibleFiles` (the attachment door): a file the caller can reach ONLY
    // through data-lake membership must resolve here too, or this predicate would be narrower than
    // the door that admitted the file and silently drop lake-only images. Same builder, same
    // `archivedAt: null` post-processing on each arm - so the two doors can never disagree.
    //
    // DRAFT lakes follow the same rule, but not from anything here: the arms are only as wide as
    // the `lakeAccess` a caller passes. Browse (`GET /api/files/byIds`, which admits the file to the
    // workbench) selects draft AND active, so every attachment door resolves its `lakeAccess` with
    // `includeDraftLakes` to match - an active-only scope would drop an unpublished lake's file
    // here that browse just showed. Retrieval and semantic search stay active-only. Pinned by
    // `queries/dataLakeDraftAttachmentScope.integration.test.ts`.
    const lakeArms = buildLakeArms({
      lakeMemberships: lakeAccess?.lakeMemberships,
      dataLakeTags: lakeAccess?.dataLakeTags,
      dataLakeTagPrefixes: lakeAccess?.dataLakeTagPrefixes,
    });
    const result = await this.fabFileModel.find({
      _id: { $in: convertIds(validIds) },
      // owner + user-share + group-share (buildOwnershipConditions) + global-read + lake arms - the
      // shares-aware equivalent of the CASL FabFile read rule for callers with no req.ability.
      $or: [
        ...buildOwnershipConditions(access.userId, { userGroups: access.userGroups }),
        { isGlobalRead: true },
        ...lakeArms.map(arm => ({ $and: [arm, { archivedAt: null }] })),
      ],
    });
    return result.map(d => d.toObject());
  }

  /**
   * Metadata-only fetch for a set of ids. The heavy fields AND the URL-bearing
   * ones are projected out (see METADATA_ONLY_PROJECTION), so a caller that only
   * needs to know *what* was attached never loads the file bodies and cannot
   * accidentally hand out a download URL.
   *
   * Invalid ObjectIds are dropped rather than throwing a BSONError, since the ids
   * come from a session's `knowledgeIds` and can outlive the file.
   *
   * Soft-deleted files ARE returned here, via the plugin's explicit
   * `includeDeleted` opt-in: an id handed to this method comes from a reference
   * that outlived the file (e.g. `session.knowledgeIds`), and "this attachment was
   * deleted at T" is the answer the caller needs - silently dropping the row would
   * look identical to the file never having existed. Callers should surface
   * `deletedAt`. This deliberately differs from `findMetadataBySessionId` below,
   * which lists what a session currently holds; do not "fix" one to match the other.
   *
   * Bounded like its sibling: the id list is caller-supplied and a session can
   * accumulate knowledge references without limit, so an uncapped `$in` would size
   * both the query and the response off whatever that array grew to. `hasMore`
   * reports the truncation so a caller can say the list is partial rather than
   * under-reporting it as complete.
   */
  async findMetadataByIds(
    ids: string[],
    cap = METADATA_PAGE_CAP
  ): Promise<{ data: IFabFileDocument[]; hasMore: boolean }> {
    const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id));
    if (validIds.length === 0) return { data: [], hasMore: false };
    const result = await this.fabFileModel
      .find({ _id: { $in: convertIds(validIds.slice(0, cap + 1)) } }, METADATA_ONLY_PROJECTION)
      .setOptions({ includeDeleted: true })
      .limit(cap + 1);
    const hasMore = result.length > cap;
    const rows = hasMore ? result.slice(0, cap) : result;
    return { data: rows.map(d => d.toJSON()), hasMore };
  }

  /**
   * As `findMetadataByIds`, for the files a session currently holds (including its
   * tool-generated files, linked by provenance - see findToolGeneratedBySessionId). Excludes
   * soft-deleted files - see the note above on why the two differ.
   *
   * Bounded at METADATA_PAGE_CAP rows; a session with more uploads than that is
   * truncated rather than returning an unbounded list. `hasMore` lets the caller
   * say so instead of silently under-reporting.
   */
  async findMetadataBySessionId(
    sessionId: string,
    cap = METADATA_PAGE_CAP
  ): Promise<{ data: IFabFileDocument[]; hasMore: boolean }> {
    const result = await this.fabFileModel
      .find(
        {
          $or: [{ sessionId }, { sourceType: FabFileSourceType.TOOL_GENERATED, 'sourceMetadata.sessionId': sessionId }],
          deletedAt: null,
        },
        METADATA_ONLY_PROJECTION
      )
      .sort({ createdAt: 1, _id: 1 })
      .limit(cap + 1);
    const hasMore = result.length > cap;
    const rows = hasMore ? result.slice(0, cap) : result;
    return { data: rows.map(d => d.toJSON()), hasMore };
  }

  async deleteManyInIds(ids: string[]) {
    await this.fabFileModel.deleteMany({ _id: { $in: ids } });
  }

  /**
   * Files matching `scope` (the caller's CASL read ability) OR any lake arm named by
   * `lakeAccess` - so an attached file the caller can reach only through lake membership still
   * resolves, not just files they own or were shared. Lake arms are built by `buildLakeArms`, the
   * same builder retrieval uses, so the two doors can never disagree about what a lake arm matches.
   *
   * `archivedAt: null` is ANDed onto the LAKE ARMS ONLY, never at top level: `scope` already
   * reflects the caller's real ability and has no `archivedAt` filter of its own (an owner's own
   * archived file must stay reachable here, exactly as before), while an archived lake's members
   * must stop resolving through the new arm the moment the lake is archived - otherwise archiving a
   * lake would stop retrieval, browse and counting but not inline delivery of a file the caller does
   * not own.
   *
   * Absent or empty `lakeAccess` reproduces the byte-identical legacy query.
   */
  async getAccessibleFiles(fabFileIds: string[], scope: Record<string, unknown>, lakeAccess?: AttachmentLakeAccess) {
    // Filter out invalid ObjectIds to prevent BSONError crashes
    const validIds = fabFileIds.filter(id => mongoose.Types.ObjectId.isValid(id));

    const lakeArms = buildLakeArms({
      lakeMemberships: lakeAccess?.lakeMemberships,
      dataLakeTags: lakeAccess?.dataLakeTags,
      dataLakeTagPrefixes: lakeAccess?.dataLakeTagPrefixes,
    });

    const filter = lakeArms.length
      ? {
          $and: [
            { _id: { $in: convertIds(validIds) } },
            { $or: [scope, ...lakeArms.map(arm => ({ $and: [arm, { archivedAt: null }] }))] },
          ],
        }
      : {
          _id: {
            $in: convertIds(validIds),
          },
          ...scope,
        };
    return await super.find(filter, { content: 0 });
  }

  /** Without this guard a CastError here is remapped by the API error handler into a confusing 404 on the notebook file list. */
  async findAllByIds(ids: string[], options?: { includeDeleted?: boolean }) {
    const query = this.fabFileModel.find({ _id: { $in: usableObjectIds(ids, 'FabFileModel.findAllByIds') } });
    if (options?.includeDeleted) query.setOptions({ includeDeleted: true });
    const result = await query;
    return result.map(d => d.toJSON());
  }

  async findSharingGrantFilesBySession(sessionId: string, userId?: string) {
    const sessionReference = /^[0-9a-f]{24}$/i.test(sessionId) ? new RegExp(`^${sessionId}$`, 'i') : sessionId;
    const row = { sessionId: sessionReference, ...(userId ? { userId } : {}) };
    const result = await this.fabFileModel.find({ users: { $elemMatch: row } }).setOptions({ includeDeleted: true });
    return result.map(file => file.toJSON());
  }

  /**
   * One ascending-by-`_id` page of the given ids, summary fields only. Same liveness as `findAllByIds`
   * (the soft-delete plugin hides deleted rows); ids that cannot address a row are skipped.
   */
  async findPageByIds(ids: string[], { afterId, limit }: { afterId?: string; limit: number }) {
    if (afterId !== undefined && !mongoose.isObjectIdOrHexString(afterId)) return { data: [], hasMore: false };
    const idCondition: Record<string, unknown> = {
      $in: convertIds(usableObjectIds(ids, 'FabFileModel.findPageByIds')),
    };
    if (afterId !== undefined) idCondition.$gt = convertId(afterId);

    const result = await this.fabFileModel
      .find({ _id: idCondition })
      .select('fileName mimeType fileSize moderationStatus createdAt')
      .sort({ _id: 1 })
      .limit(limit + 1)
      .exec();

    return { data: result.slice(0, limit).map(doc => doc.toJSON()), hasMore: result.length > limit };
  }

  /**
   * See IFabFileRepository.findLakeMemberPage. The membership filter and the browse's session-summary
   * exclusion are each a top-level `$or`, so they are `$and`-ed; spreading both would drop one.
   */
  async findLakeMemberPage(scope: DataLakeMembershipScope, { afterId, limit }: { afterId?: string; limit: number }) {
    if (afterId !== undefined && !mongoose.isObjectIdOrHexString(afterId)) return { data: [], hasMore: false };

    const result = await this.fabFileModel
      .find({
        $and: [buildDataLakeMembershipFilter(scope), buildSessionSummaryExclusionFilter()],
        deletedAt: null,
        archivedAt: null,
        ...(afterId !== undefined && { _id: { $gt: convertId(afterId) } }),
      })
      .select(LAKE_MEMBER_PAGE_PROJECTION)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .exec();

    return { data: result.slice(0, limit).map(doc => doc.toJSON()), hasMore: result.length > limit };
  }

  /**
   * Existence only, nothing hydrated. See IFabFileRepository.findExistingIdsByIds for why this is not
   * `findAllByIds`: that one builds a full mongoose document per id to answer the same question.
   */
  async findExistingIdsByIds(ids: string[]): Promise<string[]> {
    const docs = await this.fabFileModel
      .find({ _id: { $in: usableObjectIds(ids, 'FabFileModel.findExistingIdsByIds') } })
      .select('_id')
      .lean<{ _id: unknown }[]>();
    return docs.map(d => String(d._id));
  }

  /**
   * Existence including soft-deleted rows - see IFabFileRepository.findExistingIdsIncludingDeletedByIds
   * for which of the two probes a caller wants. `includeDeleted` is what makes the difference: the
   * plugin's pre('find') hook otherwise scopes this to `deletedAt: null`.
   */
  async findExistingIdsIncludingDeletedByIds(ids: string[]): Promise<string[]> {
    const docs = await this.fabFileModel
      .find({ _id: { $in: usableObjectIds(ids, 'FabFileModel.findExistingIdsIncludingDeletedByIds') } })
      .select('_id')
      .setOptions({ includeDeleted: true })
      .lean<{ _id: unknown }[]>();
    return docs.map(d => String(d._id));
  }

  /** The citability projection only - see IFabFileRepository.findCitableFieldsByIds. */
  async findCitableFieldsByIds(ids: string[]): Promise<CitableFabFileFields[]> {
    const docs = await this.fabFileModel
      .find({ _id: { $in: usableObjectIds(ids, 'FabFileModel.findCitableFieldsByIds') } })
      .select(CITABLE_PROJECTION)
      .lean<({ _id: unknown } & Omit<CitableFabFileFields, 'id'>)[]>();
    // `.lean()` skips the `id` virtual, so map it explicitly rather than leaning on toJSON (which
    // would defeat the projection by hydrating the document first).
    return docs.map(({ _id, ...rest }) => ({ ...rest, id: String(_id) }));
  }

  /** The citability projection plus tags - see IFabFileRepository.findCitableFieldsWithTagsByIds. */
  async findCitableFieldsWithTagsByIds(ids: string[]): Promise<CitableFabFileFieldsWithTags[]> {
    const docs = await this.fabFileModel
      .find({ _id: { $in: usableObjectIds(ids, 'FabFileModel.findCitableFieldsWithTagsByIds') } })
      .select(`${CITABLE_PROJECTION} tags`)
      .lean<({ _id: unknown } & Omit<CitableFabFileFieldsWithTags, 'id'>)[]>();
    return docs.map(({ _id, ...rest }) => ({ ...rest, id: String(_id) }));
  }

  async findByIdAndUserId(id: string, userId: string) {
    return this.fabFileModel.findOne({ _id: id, userId });
  }

  async softDeleteByIdsForUserBatch(ids: string[], userId: string, batchId: string): Promise<number> {
    if (ids.length === 0) return 0;
    // The three-clause filter IS the guard - `userId` and `batchId` are not optional refinements.
    // `deletedAt: null` keeps this idempotent, so a client retry does not restamp an already-deleted
    // row with a later date.
    const res = await this.fabFileModel.updateMany(
      { _id: { $in: ids }, userId, batchId, deletedAt: null },
      { $set: { deletedAt: new Date() } }
    );
    return res.modifiedCount;
  }

  /**
   * One newest-first (`_id` descending) page of the files a user owns, for the public list. Owned-only, excluding
   * archived files, matching the default view of GET /api/files; shares are left to the by-id read.
   * `search` is a case-insensitive substring match on `fileName`, the same clause GET /api/files
   * builds (buildFabFileSearchQuery), so the two doors agree on what a name search finds.
   */
  async listOwnedBeforeId(
    userId: string,
    { beforeId, limit, search }: { beforeId?: string; limit: number; search?: string }
  ) {
    const conditions: Record<string, unknown> = { userId, deletedAt: null, archivedAt: null };
    if (search) conditions.fileName = { $regex: escapeRegex(search), $options: 'i' };
    if (beforeId !== undefined) {
      if (!mongoose.isObjectIdOrHexString(beforeId)) throw new Error(`Invalid file cursor id: ${beforeId}`);
      conditions._id = { $lt: convertId(beforeId) };
    }

    const result = await this.fabFileModel
      .find(conditions)
      .select('fileName mimeType fileSize moderationStatus createdAt')
      .sort({ _id: -1 })
      .limit(limit + 1)
      .exec();

    const hasMore = result.length > limit;
    return { data: result.slice(0, limit).map(doc => doc.toJSON()), hasMore };
  }

  async findByUserId(userId: string): Promise<IFabFileDocument[]> {
    const result = await this.fabFileModel.find({ userId, deletedAt: null });
    return result.map(d => d.toJSON());
  }

  /**
   * Total `fileSize` of a user's non-deleted files, summed in the database so no
   * documents are hydrated - the only thing recalculateUserStorage needs is the
   * integer. `$ifNull` makes a missing or null `fileSize` count as 0, matching the
   * `|| 0` the load-all-and-reduce caller used to apply (the schema types `fileSize`
   * as a Number, so a non-numeric value is unreachable). Same live-file filter
   * as findByUserId, narrowed to rows counted as charged (STORAGE_CHARGED_FILTER, the Mongo form of
   * the isStorageCharged every refund site uses), so recalc agrees with the counter. Mirrors the
   * aggregate shape in computeDataLakeStats.
   */
  async sumFileSizeByUserId(userId: string): Promise<number> {
    return this.sumChargedFileSize({ userId, ...PERSONAL_STORAGE_FILTER });
  }

  async sumFileSizeByOrganizationId(organizationId: string): Promise<number> {
    // Restates the partial index's filter so the planner can use it; a bare equality match scans.
    return this.sumChargedFileSize({ organizationId: { $eq: organizationId, $type: 'string' } });
  }

  private async sumChargedFileSize(owner: Record<string, unknown>): Promise<number> {
    const [row] = await this.fabFileModel.aggregate<{ total: number }>([
      { $match: { ...owner, deletedAt: null, ...STORAGE_CHARGED_FILTER } },
      { $group: { _id: null, total: { $sum: { $ifNull: ['$fileSize', 0] } } } },
      { $project: { _id: 0, total: 1 } },
    ]);
    return row?.total ?? 0;
  }

  /**
   * sumFileSizeByUserId's rows, grouped for the storage breakdown - the groups sum to exactly what
   * it returns. Bounded by the `{ userId, deletedAt, archivedAt, _id }` index's equality prefix.
   * Lake ids are kept only for the lake-ingest sources and mime types only for generated files, so
   * the group count does not grow with the user's file count.
   */
  async summarizeChargedStorageByUserId(
    userId: string,
    options: { maxTimeMS?: number } = {}
  ): Promise<StorageUsageGroup[]> {
    const aggregate = this.fabFileModel.aggregate<StorageUsageGroup>([
      { $match: { userId, ...PERSONAL_STORAGE_FILTER, deletedAt: null, ...STORAGE_CHARGED_FILTER } },
      {
        $group: {
          _id: {
            sourceType: { $ifNull: ['$sourceType', null] },
            sourceLakeId: {
              $cond: [{ $in: ['$sourceType', LAKE_INGEST_SOURCE_TYPES] }, { $ifNull: ['$sourceLakeId', null] }, null],
            },
            mimeType: {
              $cond: [
                { $eq: ['$sourceType', FabFileSourceType.TOOL_GENERATED] },
                { $ifNull: ['$mimeType', null] },
                null,
              ],
            },
            archived: { $ne: [{ $ifNull: ['$archivedAt', null] }, null] },
          },
          bytes: { $sum: { $ifNull: ['$fileSize', 0] } },
          fileCount: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          sourceType: '$_id.sourceType',
          sourceLakeId: '$_id.sourceLakeId',
          mimeType: '$_id.mimeType',
          archived: '$_id.archived',
          bytes: 1,
          fileCount: 1,
        },
      },
    ]);
    if (options.maxTimeMS) aggregate.option({ maxTimeMS: options.maxTimeMS });
    return aggregate.exec();
  }

  /**
   * sumFileSizeByOrganizationId's rows, grouped by uploader. Bounded by the partial
   * `{ organizationId, deletedAt }` index; the group count is at most the org's uploader count.
   */
  async summarizeChargedStorageByOrganizationId(
    organizationId: string,
    { limit, maxTimeMS }: { limit: number; maxTimeMS?: number }
  ): Promise<OrganizationStorageUploaderGroup[]> {
    const aggregate = this.fabFileModel.aggregate<OrganizationStorageUploaderGroup>([
      // Restates the partial index's filter so the planner can use it; a bare equality match scans.
      {
        $match: {
          organizationId: { $eq: organizationId, $type: 'string' },
          deletedAt: null,
          ...STORAGE_CHARGED_FILTER,
        },
      },
      { $group: { _id: '$userId', bytes: { $sum: { $ifNull: ['$fileSize', 0] } }, fileCount: { $sum: 1 } } },
      { $sort: { bytes: -1, _id: 1 } },
      { $limit: limit },
      { $project: { _id: 0, userId: { $toString: '$_id' }, bytes: 1, fileCount: 1 } },
    ]);
    if (maxTimeMS) aggregate.option({ maxTimeMS });
    return aggregate.exec();
  }

  async findChargeState(id: string): Promise<FabFileChargeState | null> {
    const row = await this.fabFileModel.findOne({ _id: id, deletedAt: null }, CHARGE_STATE_PROJECTION).lean();
    return row ? toChargeState(row) : null;
  }

  async commitContentRewrite(
    id: string,
    set: Record<string, unknown>,
    filter: Record<string, unknown> = {}
  ): Promise<FabFileChargeState | null> {
    // returnDocument: 'before' is load-bearing - the caller's storage delta is computed from the pre-image.
    const pre = await this.fabFileModel
      .findOneAndUpdate(
        { ...filter, _id: id, deletedAt: null },
        { $set: { ...set, storageChargedAt: new Date() } },
        { returnDocument: 'before', projection: CHARGE_STATE_PROJECTION }
      )
      .lean();
    return pre ? toChargeState(pre) : null;
  }

  async findByBatchId(batchId: string): Promise<IFabFileDocument[]> {
    const result = await this.fabFileModel.find({ batchId, deletedAt: null });
    return result.map(d => d.toJSON());
  }

  async findToolGeneratedBySessionId(sessionId: string): Promise<IFabFileDocument[]> {
    const result = await this.fabFileModel.find({
      sourceType: FabFileSourceType.TOOL_GENERATED,
      'sourceMetadata.sessionId': sessionId,
      deletedAt: null,
    });
    return result.map(d => d.toJSON());
  }

  async claimIndexNotification(fabFileId: string, channel: string): Promise<boolean> {
    // `$ne` in the filter + `$push` in the update, atomically: a concurrent/redelivered caller for
    // the same (fabFileId, channel) pair loses the race on the filter once the first caller's push
    // commits, so at most one claim ever succeeds per channel.
    const res = await this.fabFileModel.updateOne(
      { _id: fabFileId, 'dispatchedNotifications.channel': { $ne: channel } },
      { $push: { dispatchedNotifications: { channel, at: new Date() } } }
    );
    return res.modifiedCount === 1;
  }

  /** Live files the legacy Questmaster conversion wrote for `userId` (see legacyQuestPlanConversion.ts). */
  async countQuestmasterArchiveFiles(userId: string): Promise<number> {
    return this.fabFileModel.countDocuments({
      userId,
      deletedAt: null,
      sourceType: FabFileSourceType.QUESTMASTER_ARCHIVE,
    });
  }

  async countByUserIdAndTag(userId: string, tag: string): Promise<number> {
    if (!tag) return 0;
    // Anchored and escaped for the same reason as removeTagByUserId, which queries this same
    // tags.name data: unanchored, `test` counted every file carrying `testing` too.
    const result = await this.fabFileModel.countDocuments({
      userId,
      deletedAt: null,
      tags: {
        $elemMatch: {
          name: new RegExp(`^${escapeRegex(tag)}$`, 'i'),
        },
      },
    });
    return result;
  }

  async countFilesByTagForUser(
    userId: string,
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      excludePersonalShares?: boolean;
    }
  ): Promise<{ tag: string; count: number }[]> {
    // When options are provided, include shared/group/data-lake files (narrowed by
    // excludePersonalShares when the caller opts in - see buildOwnershipConditions).
    // Without options, only count files owned by the user (backward compatible).
    const ownershipFilter = options ? { $or: buildOwnershipConditions(userId, options) } : { userId };
    const sessionFilter = {
      $or: [
        { sessionId: null },
        { sessionId: { $exists: false } },
        { tags: { $elemMatch: { name: 'curated-notebook' } } },
      ],
    };

    const result = await this.fabFileModel.aggregate([
      {
        $match: {
          $and: [ownershipFilter, sessionFilter],
          deletedAt: null,
          // archivedAt must mirror buildFabFileSearchQuery's baseFilter: this count is rendered
          // as a badge beside the list that filter produces. Equality to null matches missing
          // too, leaving files that were never archived alone. Ownership scope is the one
          // deliberate exception, and only for a caller that opts into excludePersonalShares
          // (WORKSPACES via counts.ts) - see buildOwnershipConditions for why. listFileTags does
          // NOT opt in, so its fileCount stays in step with the file list it is rendered beside.
          archivedAt: null,
          tags: { $exists: true, $ne: [] },
        },
      },
      {
        $unwind: '$tags',
      },
      {
        $group: {
          _id: '$tags.name',
          count: { $sum: 1 },
        },
      },
      {
        $project: {
          tag: '$_id',
          count: 1,
          _id: 0,
        },
      },
    ]);
    return result;
  }

  /**
   * Counts tags matching specific prefixes across data-lake-accessible files, one row per tag-tree
   * path. Used by the Data Lake Explorer to build the tag tree without fetching all articles.
   *
   * `count` is files tagged with exactly `tag`; `fileCount` is distinct files tagged with `tag` or
   * anything under it. Rows include every ancestor path of a matched tag (`acme` and `acme:legal`
   * for `acme:legal:a`), with `count: 0` when no file carries that path itself. buildTagTree reads
   * `fileCount` for branch rows. The rows come from countTagPathsByTagSet (`@bike4mind/common`),
   * which the client's Manager trees share.
   */
  async countDataLakeTagsByPrefix(
    userId: string,
    tagPrefixes: string[],
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      /** Server-supplied only - see buildOwnershipConditions.lakeMemberships. */
      lakeMemberships?: DataLakeMembershipScope[];
      /** Count only the given lakes' members - see buildOwnershipConditions.restrictToDataLake. */
      restrictToDataLake?: boolean;
    }
  ): Promise<{ tag: string; count: number; fileCount: number }[]> {
    const usablePrefixes = usableTagPrefixes(tagPrefixes);
    if (usablePrefixes.length === 0) return [];

    const ownershipFilter = options ? { $or: buildOwnershipConditions(userId, options) } : { userId };
    const sessionFilter = {
      $or: [
        { sessionId: null },
        { sessionId: { $exists: false } },
        { tags: { $elemMatch: { name: 'curated-notebook' } } },
      ],
    };

    const prefixPattern = usablePrefixes.map(p => escapeRegex(p)).join('|');
    const prefixRegex = new RegExp(`^(${prefixPattern})`);

    // Each file's matched tag names as a deduped set.
    const ownTagSet: PipelineStage[] = [
      {
        $project: {
          own: {
            $setUnion: [
              {
                $filter: {
                  input: '$tags.name',
                  cond: {
                    // $regexMatch throws on a non-string input (the old $match skipped it); tags
                    // are [Object] in the schema, so test the type first. $and short-circuits.
                    $and: [
                      { $eq: [{ $type: '$$this' }, 'string'] },
                      { $regexMatch: { input: '$$this', regex: prefixRegex } },
                      { $not: [{ $regexMatch: { input: '$$this', regex: META_TAG_REGEX } }] },
                    ],
                  },
                },
              },
            ],
          },
        },
      },
    ];

    // The aggregate stops at one row per distinct tag set, weighted by how many files share it, and
    // the path expansion runs in JS through the same countTagPathsByTagSet the client trees use, so
    // the two cannot disagree. If an unordered set splits one tag set into two groups, counts still add.
    const tagSets = await this.fabFileModel.aggregate<{ _id: unknown[]; files: number }>([
      {
        // Pre-unwind filter: use $elemMatch with the prefix regex so MongoDB can use
        // the tags.name index and skip non-data-lake files entirely before the $unwind
        // stage materializes every tag of every file.
        $match: {
          $and: [ownershipFilter, sessionFilter],
          deletedAt: null,
          // Load-bearing, not just symmetry with the list: archiving a lake stamps archivedAt on
          // its prefix-tagged files, and a file caught by a COLLIDING sibling prefix belongs to a
          // lake that is still active (see archiveDataLake). Its prefix therefore does reach this
          // aggregate, so without the conjunct that lake's tag tree counts files its own browse
          // hides.
          archivedAt: null,
          tags: { $elemMatch: { name: { $regex: prefixRegex } } },
        },
      },
      ...ownTagSet,
      { $group: { _id: '$own', files: { $sum: 1 } } },
    ]);
    // The compat path's $regex also matches a string INSIDE an array-valued name, which the default
    // path's $type check rejects, so drop non-strings here to keep the two paths' rows identical.
    return countTagPathsByTagSet(
      tagSets.map(set => ({ tags: set._id.filter((tag): tag is string => typeof tag === 'string'), files: set.files }))
    );
  }

  /**
   * Unique data-lake FILE counts (not tag occurrences) under the same scoping as
   * countDataLakeTagsByPrefix. Returns the combined unique total plus a per-prefix
   * breakdown. NOTE: per-prefix counts can sum to MORE than `total` if a single file
   * carries tags from multiple lakes (counted once per lake but once overall), so `total`
   * is computed independently via its own count rather than by summing the breakdown.
   */
  async countDataLakeUniqueFilesByPrefix(
    userId: string,
    tagPrefixes: string[],
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      /** Server-supplied only - see buildOwnershipConditions.lakeMemberships. */
      lakeMemberships?: DataLakeMembershipScope[];
    }
  ): Promise<{ total: number; byPrefix: Record<string, number> }> {
    const usablePrefixes = usableTagPrefixes(tagPrefixes);
    if (usablePrefixes.length === 0) return { total: 0, byPrefix: {} };

    const ownershipFilter = options ? { $or: buildOwnershipConditions(userId, options) } : { userId };
    const sessionFilter = {
      $or: [
        { sessionId: null },
        { sessionId: { $exists: false } },
        { tags: { $elemMatch: { name: 'curated-notebook' } } },
      ],
    };
    // archivedAt: null for the same reason as countDataLakeTagsByPrefix above - a colliding
    // sibling lake's files are archived while that lake itself stays active.
    const accessMatch = { $and: [ownershipFilter, sessionFilter] };

    // $elemMatch on the anchored prefix regex lets MongoDB use the tags.name index and counts
    // each file once regardless of how many matching tags it carries.
    //
    // Deliberately WITHOUT `accessMatch`: this arm is repeated once per prefix in the unions
    // below, and `accessMatch` is O(lakes) - `buildOwnershipConditions` names every accessible
    // lake's meta-tag and prefix - so folding it in here squares the query document. Access is
    // applied once, past a `$facet` barrier; `scopedPrefixMatch` is the conjunction where a
    // single filter is needed.
    const prefixMatch = (prefix: string) => ({
      tags: { $elemMatch: { name: { $regex: new RegExp(`^${escapeRegex(prefix)}`), ...NOT_META_TAG } } },
      deletedAt: null,
      archivedAt: null,
    });
    const scopedPrefixMatch = (prefix: string) => ({ $and: [accessMatch, prefixMatch(prefix)] });

    // Every union below is `$or` of the single-prefix arms, NEVER one `^(a|b|c)` alternation:
    // a regex only yields index bounds when `^` is followed by literal characters, so an
    // alternation drops `tags.name` entirely and scans every tag of every file in the install.
    // `$or` lets the planner bound each arm and union the results.
    //
    // The `$facet` is a planner barrier as much as a fan-out: consecutive `$match` stages
    // coalesce into one `$and`, and an `$and` wrapping the union is no longer a ROOTED `$or`,
    // which is the only form the subplanner bounds per arm. Applying access inside a branch is
    // what keeps one copy of the O(lakes) filter AND the index bounds - measured at 525 keys
    // examined either way, against 20,500 for both the coalesced and the alternation shapes.
    const countTotal = async () => {
      const [row] = await this.fabFileModel.aggregate<{ total?: { n: number }[] }>([
        { $match: { $or: usablePrefixes.map(prefixMatch) } },
        { $facet: { total: [{ $match: accessMatch }, { $count: 'n' }] } },
      ]);
      return row?.total?.[0]?.n ?? 0;
    };

    // The per-prefix breakdown fans out over `$facet` branches for the same reason as
    // countDataLakeFilesByMembership: `tagPrefixes` is one entry per lake the caller can see,
    // which on the admin tag-count path is every lake of every tenant. Branches stay independent
    // because a file carrying two lakes' prefixes must count once for EACH - the reason the
    // docblock above warns that `byPrefix` can outsum `total`.
    //
    // A branch cannot share the outer access match (each needs access AND its own prefix), so the
    // branch count - unlike countDataLakeFilesByMembership's - is derived from the byte budget
    // rather than fixed: `accessMatch` grows with the lake set, so a fixed 25 branches is what
    // put this query over the BSON limit at ~640 lakes. It degrades to one prefix per aggregate
    // rather than throwing.
    const accessMatchBytes = mongoose.mongo.BSON.calculateObjectSize(accessMatch);
    const branchCount = Math.max(
      1,
      Math.min(LAKE_COUNT_CHUNK, Math.floor(LAKE_COUNT_QUERY_BUDGET_BYTES / Math.max(accessMatchBytes, 1)))
    );

    const byPrefix: Record<string, number> = {};
    const chunkCounts = async (start: number) => {
      const chunk = usablePrefixes.slice(start, start + branchCount);
      // Synthetic branch keys: a facet field name may not contain a '.' or start with a '$',
      // and a prefix is a user-derived string. Mapped back positionally.
      const [row] = await this.fabFileModel.aggregate<Record<string, { n: number }[]>>([
        { $match: { $or: chunk.map(prefixMatch) } },
        {
          $facet: Object.fromEntries(
            chunk.map((prefix, j) => [`p${j}`, [{ $match: scopedPrefixMatch(prefix) }, { $count: 'n' }]])
          ),
        },
      ]);
      chunk.forEach((prefix, j) => {
        byPrefix[prefix] = row?.[`p${j}`]?.[0]?.n ?? 0;
      });
    };

    const chunkStarts = Array.from(
      { length: Math.ceil(usablePrefixes.length / branchCount) },
      (_, i) => i * branchCount
    );
    // `total` stays its own count rather than a sum of the branches, per the docblock above.
    const [total] = await Promise.all([countTotal(), mapBounded(chunkStarts, LAKE_COUNT_CONCURRENCY, chunkCounts)]);

    return { total, byPrefix };
  }

  /**
   * Per-namespace unique file counts, served alongside countFilesByTagForUser by
   * GET /api/files/tags/counts. That route calls the sibling twice with two different scopes
   * (unnarrowed for tagCounts, excludePersonalShares:true for workspaceTagCounts); this must be
   * called with the SAME (narrowed) scope as the workspaceTagCounts call specifically, since the
   * workspace rows are keyed off that count but sized by this one - an owner-only namespace
   * count renders a shared or data-lake workspace as zero.
   */
  async countUniqueFilesByNamespaceForUser(
    userId: string,
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      excludePersonalShares?: boolean;
    }
  ): Promise<{ namespace: string; fileCount: number }[]> {
    // Caller must pass the SAME options (including excludePersonalShares) as
    // countFilesByTagForUser - see that function's doc comment.
    const ownershipFilter = options ? { $or: buildOwnershipConditions(userId, options) } : { userId };
    // Exclude session summaries (unless curated-notebook) to match search behavior. Both this and
    // the ownership filter can be an $or, so they go under $and rather than into one object where
    // the second $or key would overwrite the first.
    const sessionFilter = {
      $or: [
        { sessionId: null },
        { sessionId: { $exists: false } },
        { tags: { $elemMatch: { name: 'curated-notebook' } } },
      ],
    };

    const result = await this.fabFileModel.aggregate([
      {
        $match: {
          $and: [ownershipFilter, sessionFilter],
          deletedAt: null,
          // See countFilesByTagForUser: a count beside a list covers the list's file set.
          archivedAt: null,
          tags: { $exists: true, $ne: [] },
        },
      },
      { $unwind: '$tags' },
      {
        // Extract root namespace (part before first ":")
        $addFields: {
          rootNamespace: {
            $cond: {
              if: { $eq: [{ $indexOfCP: ['$tags.name', ':'] }, -1] },
              then: '$tags.name',
              else: { $substrCP: ['$tags.name', 0, { $indexOfCP: ['$tags.name', ':'] }] },
            },
          },
        },
      },
      {
        // Count unique files per namespace
        $group: {
          _id: { namespace: '$rootNamespace', fileId: '$_id' },
        },
      },
      {
        $group: {
          _id: '$_id.namespace',
          fileCount: { $sum: 1 },
        },
      },
      {
        $project: {
          namespace: '$_id',
          fileCount: 1,
          _id: 0,
        },
      },
      { $sort: { fileCount: -1 } },
    ]);
    return result;
  }

  async claimTagRewriteByUserId(
    userId: string,
    tag: string,
    newTag: string | null,
    excludeIds: readonly string[] = []
  ): Promise<Pick<IFabFileDocument, 'id' | 'userId' | 'tags'> | null> {
    if (!tag) return null;
    if (newTag) assertTagRenameLength(newTag);
    // The SAME anchored, escaped, case-insensitive match removeTagByUserId/updateTagsByUserId run,
    // so a claim and the bulk mop-up behind it can never act on different file sets.
    const nameRegex = new RegExp(`^${escapeRegex(tag)}$`, 'i');
    // One file per call, claimed by the write itself: the returned pre-image is the state THIS
    // write saw, so a caller minting a durable per-file fact from a bulk tag rewrite describes a
    // transition it actually caused. A snapshot read plus updateMany cannot do that - updateMany
    // reports one aggregate count, and two concurrent requests reading the same snapshot would
    // both claim to have moved every file.
    //
    // `excludeIds` is what terminates the caller's loop: a case-only rename still matches
    // nameRegex after the rewrite, so the caller excludes what it has already claimed rather than
    // relying on the filter no longer matching.
    //
    // deletedAt conjunct, unlike those writes: a soft-deleted file is already out of every lake
    // read, so a membership event for it would double-report against the delete door's own.
    const filter: Record<string, unknown> = {
      userId,
      deletedAt: null,
      tags: { $elemMatch: { name: nameRegex } },
    };
    if (excludeIds.length > 0) filter._id = { $nin: convertIds([...excludeIds]) };
    // `$[elem]` and not `$`, matching updateTagsByUserId: the first-positional operator rewrites
    // only the first matching element, leaving a stale copy on a file carrying the name twice.
    const prior = newTag
      ? await this.fabFileModel.findOneAndUpdate(
          filter,
          { $set: { 'tags.$[elem].name': newTag } },
          { returnDocument: 'before', projection: 'userId tags', arrayFilters: [{ 'elem.name': nameRegex }] }
        )
      : await this.fabFileModel.findOneAndUpdate(
          filter,
          { $pull: { tags: { name: nameRegex } } },
          { returnDocument: 'before', projection: 'userId tags' }
        );
    return prior ? prior.toJSON() : null;
  }

  async removeTagByUserId(userId: string, tag: string): Promise<number> {
    if (!tag) return 0;
    // Anchored, not a substring match: unanchored, removing `test` also stripped `testing` and
    // `unit-test` off every file. Escaped because a tag name is user-chosen and can carry regex
    // metacharacters. Case-insensitive so a `Foo` document also clears files carrying `foo`.
    const nameRegex = new RegExp(`^${escapeRegex(tag)}$`, 'i');
    // No deletedAt conjunct, unlike most reads here: a soft-deleted file that kept the name would
    // resurrect a tag document that no longer exists the moment it is undeleted. includeDeleted
    // opts past softDeletePlugin's update hook, which otherwise skips tombstones.
    const result = await this.fabFileModel
      .updateMany(
        {
          userId,
          tags: {
            $elemMatch: {
              name: nameRegex,
            },
          },
        },
        {
          $pull: {
            tags: {
              name: nameRegex,
            },
          },
        }
      )
      .setOptions({ includeDeleted: true });
    // Same reasoning as pullTagsByFabFileId: a primaryTag naming a tag the file no longer carries
    // later fails the data-lake write gate on PUT /api/files/[id]. Separate filtered write because
    // a plain update cannot clear a field conditionally on its own value.
    await this.fabFileModel
      .updateMany({ userId, primaryTag: nameRegex }, { $unset: { primaryTag: '' } })
      .setOptions({ includeDeleted: true });
    return result.modifiedCount;
  }

  async bulkUpdateTags(
    updates: {
      id: string;
      tags: { name: string; strength: number }[];
      expectedTags: { name: string; strength: number }[];
    }[]
  ): Promise<number> {
    if (updates.length === 0) return 0;

    // `tags: expectedTags` is an exact, order-sensitive array match (Mongo array-equality
    // semantics) - ANY concurrent change (add/remove/reorder) makes this op a no-op rather
    // than overwriting with a merge computed from data that's no longer current. Order-
    // sensitivity is safe only because every other tags writer in this file (push/pull/dedupe)
    // preserves order - it appends or removes, never reshuffles. That's an invariant of those
    // methods, not of this one; a future writer that resorts/rebuilds `tags` would silently
    // defeat this CAS. Keep it that way, or switch to a version counter instead of a full-array
    // compare.
    //
    // `tags` is a schema-less [Object] array with no default enforced on legacy rows (see the
    // $ifNull guards in dedupeTagByUserId above), so "no tags" can be stored as `null`, an
    // absent field, or `[]`. A caller's `file.tags ?? []` read collapses all three to `[]`
    // before it ever reaches expectedTags, so an exact-array filter of `{ tags: [] }` would
    // never match the null/missing cases and permanently strand those files. `{ tags: null }`
    // alone covers both the explicit-null and the missing-field case (Mongo treats them as the
    // same match), so two clauses - not three - cover all storage forms as equivalent to an
    // empty snapshot, mirroring the read side.
    const result = await this.fabFileModel.bulkWrite(
      updates.map(({ id, tags, expectedTags }) => ({
        updateOne: {
          filter: {
            _id: convertId(id),
            deletedAt: null,
            ...(expectedTags.length === 0 ? { $or: [{ tags: [] }, { tags: null }] } : { tags: expectedTags }),
          },
          update: { $set: { tags } },
        },
      })),
      { ordered: false, session: this._txn ?? undefined }
    );
    return result.modifiedCount;
  }

  /**
   * Atomically mark a file as failed only if it isn't already errored.
   * Returns true if THIS call performed the marking (i.e. first failure), false on retry.
   * Used by queue handlers to avoid double-incrementing batch failure counters when SQS
   * redelivers a message for an already-failed file.
   */
  async markFailedIfNotAlready(fabFileId: string, errorMessage: string): Promise<boolean> {
    const result = await this.fabFileModel.findOneAndUpdate(
      { _id: fabFileId, $or: [{ error: null }, { error: { $exists: false } }, { error: '' }] },
      { $set: failedFileFields(errorMessage) },
      { returnDocument: 'before' }
    );
    return result !== null;
  }

  /**
   * Unconditional counterpart to markFailedIfNotAlready, for a caller holding a PERMANENT verdict
   * that outranks whatever error the file already carries. Returns the error it replaced (null if
   * there was none, or the file is gone) so the caller can keep that text in the log - this write
   * is the only thing that destroys it.
   */
  async supersedeFailureError(fabFileId: string, errorMessage: string): Promise<string | null> {
    const previous = await this.fabFileModel.findOneAndUpdate(
      { _id: fabFileId },
      { $set: failedFileFields(errorMessage) },
      { returnDocument: 'before' }
    );
    return previous?.error ?? null;
  }

  async claimVectorizeRetry(fabFileId: string, attemptedAt: Date): Promise<VectorizeRetrySnapshot | null> {
    const cutoff = new Date(attemptedAt.getTime() - VECTOR_REPAIR_MIN_AGE_MS);
    // `error` stays set, so a repeat failure is not charged to the file's batch a second time.
    // update-validators-off: the pipeline writes only literals, nulls and dates.
    const previous = await this.fabFileModel.findOneAndUpdate(
      {
        _id: fabFileId,
        chunkCount: { $gt: 0 },
        deletedAt: null,
        archivedAt: null,
        isChunking: { $ne: true },
        vectorized: { $ne: true },
        $and: [
          // A first run still in flight has nothing to retry.
          { $or: vectorRunOverClauses(cutoff) },
          // Refuses a second click while the first Retry is still running.
          {
            $or: [
              { vectorizeFailureCause: { $ne: null } },
              // An old hand-off failure stays on the row for the worker to reconcile.
              { $expr: { $gt: ['$vectorizeEnqueueFailedAt', '$vectorizeRepairAttemptedAt'] } },
              { vectorizeRepairAttemptedAt: { $not: { $gte: cutoff } } },
            ],
          },
        ],
      },
      [
        {
          $set: {
            // Stops the chunk handler from re-chunking a legacy file that has chunks but no flag.
            chunked: true,
            chunkStallReason: null,
            vectorizeFailureCause: null,
            vectorizeRepairAttempts: 0,
            vectorizeRepairAttemptedAt: attemptedAt,
            vectorsPendingSince: { $ifNull: ['$vectorsPendingSince', attemptedAt] },
          },
        },
      ],
      { returnDocument: 'before', updatePipeline: true }
    );
    if (!previous) return null;
    return {
      chunked: previous.chunked ?? false,
      chunkStallReason: previous.chunkStallReason ?? null,
      vectorizeFailureCause: previous.vectorizeFailureCause ?? null,
      vectorizeRepairAttempts: previous.vectorizeRepairAttempts ?? 0,
      vectorizeRepairAttemptedAt: previous.vectorizeRepairAttemptedAt ?? null,
      vectorsPendingSince: previous.vectorsPendingSince ?? null,
    };
  }

  async restoreVectorizeRetry(fabFileId: string, attemptedAt: Date, previous: VectorizeRetrySnapshot): Promise<void> {
    await this.fabFileModel.updateOne(
      {
        _id: fabFileId,
        vectorizeRepairAttemptedAt: attemptedAt,
        vectorsPendingSince: previous.vectorsPendingSince ?? attemptedAt,
        vectorizeFailureCause: null,
        chunkStallReason: null,
        vectorized: { $ne: true },
        isChunking: { $ne: true },
      },
      { $set: previous },
      { runValidators: true }
    );
  }

  async countVectorRepairGroups(cutoff: Date): Promise<VectorRepairGroupCount[]> {
    const rows = await this.fabFileModel.aggregate<{
      _id: { cause: VectorizeFailureCause; running: boolean; gaveUp: boolean };
      count: number;
      oldestAt: Date;
    }>([
      {
        $match: {
          ...stuckVectorFilter(cutoff),
          // A file being chunked is one the retry skips, unless the chunking is the repair itself.
          $nor: [{ isChunking: true, $nor: [runningRepairFilter(cutoff)] }],
        },
      },
      {
        $project: {
          vectorsPendingSince: 1,
          cause: { $ifNull: ['$vectorizeFailureCause', 'stopped'] },
          running: {
            $and: [
              { $eq: [{ $ifNull: ['$vectorizeFailureCause', null] }, null] },
              { $gte: ['$vectorizeRepairAttemptedAt', cutoff] },
              // A hand-off failure newer than the claim ended that run.
              { $not: [{ $gt: ['$vectorizeEnqueueFailedAt', '$vectorizeRepairAttemptedAt'] }] },
            ],
          },
          spent: {
            $or: [
              { $in: ['$vectorizeFailureCause', OWNER_ACTION_VECTORIZE_CAUSES] },
              { $gte: ['$vectorizeRepairAttempts', MAX_VECTORIZE_REPAIR_ATTEMPTS] },
            ],
          },
        },
      },
      {
        $group: {
          _id: { cause: '$cause', running: '$running', gaveUp: { $and: ['$spent', { $not: ['$running'] }] } },
          count: { $sum: 1 },
          oldestAt: { $min: '$vectorsPendingSince' },
        },
      },
    ]);
    return rows.map(({ _id, count, oldestAt }) => ({ ..._id, count, oldestAt }));
  }

  async findVectorRepairRetryCandidates(
    cause: VectorizeFailureCause,
    cutoff: Date,
    limit: number
  ): Promise<{ id: string; userId: string }[]> {
    const files = await this.fabFileModel
      .find({
        ...stuckVectorFilter(cutoff),
        // The claim refuses a file being chunked, so listing one would only use up a slot.
        isChunking: { $ne: true },
        // null also matches a file that never stored a cause.
        vectorizeFailureCause: cause === 'stopped' ? { $in: [null, cause] } : cause,
        $nor: [runningRepairFilter(cutoff)],
      })
      .sort({ vectorsPendingSince: 1 })
      .limit(limit)
      .select('_id userId')
      .lean();
    return files.map(file => ({ id: String(file._id), userId: String(file.userId) }));
  }

  async countGaveUpVectorRepairs(cutoff: Date, { limit }: { limit: number }): Promise<number> {
    return this.fabFileModel.countDocuments(
      {
        ...stuckVectorFilter(cutoff),
        vectorizeFailureCause: { $nin: OWNER_ACTION_VECTORIZE_CAUSES },
        vectorizeRepairAttempts: { $gte: MAX_VECTORIZE_REPAIR_ATTEMPTS },
        isChunking: { $ne: true },
        $nor: [runningRepairFilter(cutoff)],
      },
      { limit }
    );
  }

  /** Records a failure for the current chunk set, returning true only for its first error. */
  async recordVectorizeFailure(
    fabFileId: string,
    cause: VectorizeFailureCause,
    error: string,
    vectorsPendingSince: Date | null
  ): Promise<boolean> {
    // update-validators-off: the pipeline preserves the stored error and accepts only a typed cause.
    const previous = await this.fabFileModel.findOneAndUpdate(
      {
        _id: fabFileId,
        chunkCount: { $gt: 0 },
        deletedAt: null,
        vectorsPendingSince,
        $or: [
          { vectorized: { $ne: true } },
          { $expr: { $lt: [{ $ifNull: ['$vectorizedChunkCount', 0] }, '$chunkCount'] } },
        ],
      },
      [
        {
          $set: {
            isVectorizing: false,
            error: {
              $cond: [{ $eq: [{ $ifNull: ['$error', ''] }, ''] }, { $literal: error }, '$error'],
            },
            // A sibling's retryable failure must not erase an owner-only refusal.
            vectorizeFailureCause: OWNER_ACTION_VECTORIZE_CAUSES.includes(cause)
              ? cause
              : {
                  $cond: [
                    { $in: ['$vectorizeFailureCause', OWNER_ACTION_VECTORIZE_CAUSES] },
                    '$vectorizeFailureCause',
                    cause,
                  ],
                },
          },
        },
      ],
      { returnDocument: 'before', updatePipeline: true }
    );
    return previous !== null && !previous.error;
  }

  async updateVectorizeGeneration(
    fabFileId: string,
    vectorsPendingSince: Date | null,
    fields: Partial<IFabFileDocument>
  ): Promise<boolean> {
    const result = await this._plainUpdate(
      { _id: fabFileId, chunkCount: { $gt: 0 }, vectorsPendingSince, deletedAt: null },
      fields
    );
    return result !== null;
  }

  /**
   * Advance a file's partial vectorize progress WITHOUT ever regressing it or reopening a
   * settled file. A file's chunks fan out across several vectorize messages, each of which
   * recomputes the whole-file rollup; a message that finishes late still holds the count it
   * measured before its peers committed theirs. An unguarded write of that stale rollup lands
   * after the last message stamped the terminal state and leaves the stored count below
   * chunkCount - which isMemberIndexingInFlight (lakeConvergence.ts) reads as forever-indexing,
   * silently withholding a fully-vectorized file from every semantic read with no path back.
   *
   * Two conditions, both load-bearing. The count may only move up. And the file must not already
   * be settled: either `chunkEmbeddingModelStampedAt` is still unset, or the stamp is there but
   * the stored count is still short of `chunkCount` - a file only a stale terminal write could
   * have left in, and one a later message must still be able to repair. The stamp (not
   * `vectorized`/`isVectorizing`) is the terminal marker: rows written before `vectorized` meant
   * "every chunk" can read true while short, and re-chunking clears the stamp for the next round.
   *
   * The lake-health rollups move with the count, so they ride the same guarded write.
   *
   * Derives `vectorized` and `isVectorizing` from whether the new count has reached `chunkCount`; the terminal state itself is stamped by
   * stampChunkEmbeddingModel.
   *
   * Returns true if this call advanced the file.
   */
  async advanceVectorizeProgress(
    fabFileId: string,
    vectorizedChunkCount: number,
    rollup?: { embeddedChunkCount: number; embeddedCharCount: number },
    vectorsPendingSince?: Date | null
  ): Promise<boolean> {
    const result = await this.fabFileModel.findOneAndUpdate(
      {
        _id: fabFileId,
        ...(vectorsPendingSince === undefined ? {} : { chunkCount: { $gt: 0 }, vectorsPendingSince }),
        $and: [
          {
            $or: [
              // Matches an unset stamp as well as an explicitly null one.
              { chunkEmbeddingModelStampedAt: null },
              // A stamped file still short of its own chunkCount is the wedge a stale terminal
              // write leaves behind; refusing it here would make that state unrepairable.
              { $expr: { $lt: ['$vectorizedChunkCount', '$chunkCount'] } },
            ],
          },
          // $lte alone would exclude a file whose count has never been written.
          { $or: [{ vectorizedChunkCount: { $lte: vectorizedChunkCount } }, { vectorizedChunkCount: null }] },
        ],
      },
      [
        {
          $set: {
            vectorized: {
              $and: [{ $gt: [{ $ifNull: ['$chunkCount', 0] }, 0] }, { $gte: [vectorizedChunkCount, '$chunkCount'] }],
            },
            vectorizedChunkCount,
            // Derived, not a literal true: a repair landing the count exactly on chunkCount would
            // otherwise leave a settled file flagged as vectorizing, which the guard above then
            // refuses to advance again and the UI reprocess controls refuse to reset.
            isVectorizing: { $lt: [vectorizedChunkCount, { $ifNull: ['$chunkCount', 0] }] },
            ...rollup,
          },
        },
      ],
      { returnDocument: 'before', updatePipeline: true }
    );
    return result !== null;
  }

  async confirmChunkClaim(fabFileId: string, chunkClaimedAt: Date): Promise<boolean> {
    // The WRITE succeeding or not is the signal (#1802 Phase 2), not any field it changes - but the
    // write must ACTUALLY be a write, not a no-op MongoDB is free to elide. A bare
    // `$set: {chunkClaimedAt}` writes back the value it just matched on, and verified against a
    // real replica set: when nothing else in the update changes, a concurrent non-transactional
    // takeover landing inside this transaction's snapshot window can be silently invisible to it -
    // the match succeeds against the stale snapshot and no conflict is ever raised. `chunkClaimedAt`
    // stays untouched deliberately (fabFileChunk.ts's release CAS matches on this run's exact
    // original stamp), so chunkClaimConfirmedAt exists for the sole purpose of making this write
    // always genuinely different, so MongoDB can never treat it as a no-op regardless of whether
    // this schema's `timestamps` option happens to be doing the same job by accident.
    const result = await this.fabFileModel.findOneAndUpdate(
      { _id: fabFileId, chunkClaimedAt },
      { $set: { chunkClaimedAt, chunkClaimConfirmedAt: new Date() } },
      { returnDocument: 'before' }
    );
    return result !== null;
  }

  async setChunkPolicyConflict(
    fabFileId: string,
    chunkedPassageTokenTarget: number,
    conflict: FabFileChunkPolicyConflict | null
  ): Promise<void> {
    // One atomic $set so the recorded target and the conflict decided from it can never disagree
    // (#1662). `null` clears a now-resolved conflict; the target is always recorded.
    await this.fabFileModel.updateOne(
      { _id: fabFileId },
      { $set: { chunkedPassageTokenTarget, chunkPolicyConflict: conflict } }
    );
  }

  async findByContentHashes(userId: string, hashes: string[]): Promise<IFabFileDocument[]> {
    const result = await this.fabFileModel.find({
      userId,
      contentHash: { $in: hashes },
      deletedAt: null,
      // Exclude incomplete/orphan uploads: a record is created with the hash before the
      // upload lands and stays 'pending' if it never completes, so a failed prior upload
      // would otherwise block a legit re-upload. $ne (not === 'complete') is deliberate -
      // it drops only the known-incomplete state and preserves legacy/undefined-status rows.
      status: { $ne: 'pending' },
    });
    return result.map(d => d.toJSON());
  }

  async findByContentHashesInDataLake(hashes: string[], datalakeTag: string): Promise<IFabFileDocument[]> {
    const result = await this.fabFileModel.find({
      contentHash: { $in: hashes },
      deletedAt: null,
      archivedAt: null,
      tags: { $elemMatch: { name: datalakeTag } },
      // Same incomplete-upload exclusion as findByContentHashes: an orphan 'pending' record
      // must not count as a live match, or sync-delta skips a legit re-upload and the restore
      // paths (un/archive, un/delete) would discard the good copy in favor of the orphan.
      status: { $ne: 'pending' },
    });
    return result.map(d => d.toJSON());
  }

  async findByServerTextHashesInDataLake(hashes: string[], datalakeTag: string): Promise<IFabFileDocument[]> {
    if (hashes.length === 0) return [];
    const result = await this.fabFileModel.find({
      serverTextHash: { $in: hashes },
      deletedAt: null,
      archivedAt: null,
      tags: { $elemMatch: { name: datalakeTag } },
      // Same orphan-pending exclusion as findByContentHashesInDataLake: a file whose ingest never
      // completed is not a live member, and treating it as one would suppress a legitimate proposal.
      status: { $ne: 'pending' },
    });
    return result.map(d => d.toJSON());
  }

  async isLiveDataLakeMember(fabFileId: string, datalakeTag: string): Promise<boolean> {
    // Deliberately WITHOUT the `status: { $ne: 'pending' }` conjunct its hash-keyed siblings carry,
    // and that divergence is the whole point. Those match on `serverTextHash`, which a file that has
    // not chunked yet does not have - so excluding 'pending' there costs nothing and stops an
    // orphaned upload from suppressing a legitimate re-upload. Here the caller already KNOWS a human
    // approved this exact file (it passes `admittedFabFileId` off the proposal row), so the only
    // question is whether the lake still holds it. A file mid-ingest is held: it was admitted, its
    // bytes are landing, and its chunks are coming. Treating 'pending' as absent re-opened the source
    // for proposal during the whole approval->ingest window, which is how a reviewer could be handed
    // a second card for content already on its way in - and approving both admits one source twice.
    // Verified live: a just-approved file sits at 'pending' until the S3 ObjectCreated handler runs.
    const found = await this.fabFileModel.exists({
      _id: fabFileId,
      deletedAt: null,
      archivedAt: null,
      tags: { $elemMatch: { name: datalakeTag } },
    });
    return found !== null;
  }

  async findByDriveFileIdsInDataLake(driveFileIds: string[], datalakeTag: string): Promise<IFabFileDocument[]> {
    if (driveFileIds.length === 0) return [];
    // The recursive Drive walk can surface up to 100k children PER folder, so an unchunked $in
    // would risk Mongo's 16 MB BSON query ceiling and a degraded plan long before it. Query in
    // id-chunks and concatenate.
    const CHUNK_SIZE = 5000;
    const results: IFabFileDocument[] = [];
    for (let i = 0; i < driveFileIds.length; i += CHUNK_SIZE) {
      const chunk = driveFileIds.slice(i, i + CHUNK_SIZE);
      const docs = await this.fabFileModel.find({
        driveFileId: { $in: chunk },
        deletedAt: null,
        archivedAt: null,
        tags: { $elemMatch: { name: datalakeTag } },
        // Same orphan-pending exclusion as findByContentHashesInDataLake: a failed prior ingest
        // left 'pending' must not block a legit re-ingest of the same Drive file.
        status: { $ne: 'pending' },
      });
      results.push(...docs.map(d => d.toJSON()));
    }
    return results;
  }

  /** Shared by a connector's finder and count so the disconnect dialog and the purge agree. */
  private connectorInDataLakeFilter(
    connectorFilter: Record<string, string>,
    datalakeTag: string
  ): mongoose.QueryFilter<IFabFileDocument> {
    return {
      ...connectorFilter,
      tags: { $elemMatch: { name: datalakeTag } },
      // Exclude in-flight rows: a 'pending' file from a sync still mid-upload is not yet a
      // durable member, so it must not be mistaken for a delete (absent from the fresh walk it
      // has not finished ingesting) nor for a stale copy.
      status: { $ne: 'pending' },
    };
  }

  /**
   * Every file a given connector connection (Drive or GitHub) has ingested into a lake. The basis
   * a re-sync diffs its fresh walk/tree against: a stored file absent from the fresh read was
   * DELETED, and one whose content moved was EDITED - neither detectable from the walk alone.
   *
   * `includeDeleted` drops the archivedAt/deletedAt filters for the disconnect purge, which must
   * reach an archived lake's members (every member is archivedAt-stamped when its lake archives)
   * and soft-deleted rows, mirroring `hardDeleteByDataLakeTag`. `status: 'pending'` rows are
   * excluded either way.
   */
  private async findByConnectorInDataLake(
    connectorFilter: Record<string, string>,
    datalakeTag: string,
    options?: { includeDeleted?: boolean; limit?: number }
  ): Promise<IFabFileDocument[]> {
    const filter = this.connectorInDataLakeFilter(connectorFilter, datalakeTag);
    const query = options?.includeDeleted
      ? this.fabFileModel.find(filter).setOptions({ includeDeleted: true })
      : this.fabFileModel.find({ ...filter, deletedAt: null, archivedAt: null });
    if (options?.limit !== undefined) query.limit(options.limit);
    const docs = await query;
    return docs.map(d => d.toJSON());
  }

  async findByDriveConnectionIdInDataLake(
    driveConnectionId: string,
    datalakeTag: string,
    options?: { includeDeleted?: boolean; limit?: number }
  ): Promise<IFabFileDocument[]> {
    return this.findByConnectorInDataLake({ driveConnectionId }, datalakeTag, options);
  }

  async countByDriveConnectionIdInDataLake(driveConnectionId: string, datalakeTag: string): Promise<number> {
    // countDocuments is not soft-delete-plugin-filtered, so this counts the includeDeleted set the
    // disconnect purge reaches, archived and soft-deleted rows included.
    return this.fabFileModel.countDocuments(this.connectorInDataLakeFilter({ driveConnectionId }, datalakeTag));
  }

  async findLiveNonMembersByDriveConnectionId(
    driveConnectionId: string,
    datalakeTag: string
  ): Promise<IFabFileDocument[]> {
    // No element of `tags` may name this lake: the unpick pulled exactly that meta-tag, so a row
    // still carrying the connection's provenance but not the tag is the orphan this connection's
    // meta-tag-scoped purge cannot see. `find` (unlike `countDocuments` above) is soft-delete
    // plugin-filtered, so leaving deletedAt unmentioned is exactly the intent: skip reaped rows.
    const docs = await this.fabFileModel.find({
      driveConnectionId,
      'tags.name': { $ne: datalakeTag },
      status: { $ne: 'pending' },
      archivedAt: null,
    });
    return docs.map(d => d.toJSON());
  }

  async findByGitHubConnectionIdInDataLake(
    githubConnectionId: string,
    datalakeTag: string,
    options?: { includeDeleted?: boolean; limit?: number }
  ): Promise<IFabFileDocument[]> {
    return this.findByConnectorInDataLake({ githubConnectionId }, datalakeTag, options);
  }

  async countByGitHubConnectionIdInDataLake(githubConnectionId: string, datalakeTag: string): Promise<number> {
    // Same includeDeleted set the disconnect purge reaches, as countByDriveConnectionIdInDataLake.
    return this.fabFileModel.countDocuments(this.connectorInDataLakeFilter({ githubConnectionId }, datalakeTag));
  }

  async findDriveFileIdsByBatchId(batchId: string): Promise<string[]> {
    // Excludes 'pending' - a row this slice's own createFabFile minted but whose storage.upload
    // never confirmed (see the interface docs and markUploaded). `distinct` keeps this a projection
    // over the { batchId: 1 } index rather than loading a whole slice's documents.
    const ids = await this.fabFileModel.distinct('driveFileId', {
      batchId,
      driveFileId: { $ne: null },
      status: { $ne: 'pending' },
    });
    return ids.filter((id): id is string => typeof id === 'string');
  }

  async markUploaded(fabFileId: string): Promise<void> {
    await this.fabFileModel.updateOne(
      { _id: fabFileId, status: { $ne: 'complete' } },
      { $set: { status: 'complete' } }
    );
  }

  // Data lake lifecycle. Membership is the two-signal rule in buildDataLakeMembershipFilter
  // (meta-tag OR a fileTagPrefix match on a file the lake's creator owns), shared with the
  // single-lake browse so a read and a whole-lake write never disagree about who is a member.

  /**
   * Authoritative lake stats from source records via an aggregate - counts only live files
   * (not archived, not deleted, not an orphan upload still `pending`). Runs at batch completion
   * AND on the reconcile read path, so it must NOT load-all-and-count.
   *
   * `status: { $ne: 'pending' }` matters here specifically because this count also drives
   * `activateIfDraft` (recomputeLakeStats.ts): a presigned FabFile row is tagged into the lake
   * before a byte is sent, and without this exclusion an upload that never completed could
   * still count toward "the lake has a member" and activate it - permanently, since the
   * transition is one-way. Same exclusion as findByContentHashes, for the same reason.
   *
   * The `{ 'tags.name': 1, archivedAt: 1, deletedAt: 1 }` index bounds the meta-tag arm fully.
   * An OWNED scope's prefix arm is bounded by the `{ userId: 1, 'tags.name': 1, archivedAt: 1,
   * deletedAt: 1 }` index declared further down this file: `userId` equality narrows the scan to
   * the lake creator's own files before the `tags.name` range is applied, so a prefix-heavy lake
   * no longer fetches every other user's matching documents to check ownership.
   *
   * A REGISTRY scope emits no `userId` conjunct at all (see DataLakeMembershipScope), so that
   * sentence does not apply to it. Its prefix arm is still index-bound, just more widely: the
   * `{ 'tags.name': 1, ... }` index leads on `tags.name`, which bounds an anchored `^prefix`
   * regex as a range scan rather than a collection scan.
   */
  async computeDataLakeStats(
    scope: DataLakeMembershipScope
  ): Promise<{ fileCount: number; totalSizeBytes: number; totalChunkedChars: number }> {
    const [agg] = await this.fabFileModel.aggregate<{
      fileCount: number;
      totalSizeBytes: number;
      totalChunkedChars: number;
    }>([
      {
        $match: {
          ...buildDataLakeMembershipFilter(scope),
          deletedAt: null,
          archivedAt: null,
          status: { $ne: LAKE_REPORTING_EXCLUDED_STATUS },
        },
      },
      {
        $group: {
          _id: null,
          fileCount: { $sum: 1 },
          totalSizeBytes: { $sum: { $ifNull: ['$fileSize', 0] } },
          totalChunkedChars: { $sum: { $ifNull: ['$chunkedCharCount', 0] } },
        },
      },
      { $project: { _id: 0, fileCount: 1, totalSizeBytes: 1, totalChunkedChars: 1 } },
    ]);
    return agg ?? { fileCount: 0, totalSizeBytes: 0, totalChunkedChars: 0 };
  }

  /**
   * Top content tags for a lake by document count (#1292) - the tag tree read as a topic map.
   * Same membership + liveness filter as computeDataLakeStats, so a lake's topic list is scoped
   * identically to its own count and browse rather than by a second, independently-written
   * predicate (see lakeScope's docblock in knowledgeBaseCount for the parity bug that mistake
   * caused once already).
   *
   * Excludes every signal that made a file a MEMBER rather than describing what it is ABOUT:
   *  - the `datalake:` meta-tag namespace (NOT_META_TAG, shared with the tag-count surfaces above);
   *  - for a prefix-arm lake, the bare fileTagPrefix with no suffix - `acme:` alone identifies the
   *    lake, not a topic within it (mirrors buildLacksContentPrefixTagFilter's same distinction);
   *  - and `<prefix>uncategorized`, which the write doors (createDataLakeFallbackTagger,
   *    addFileToDataLake, the backfill migration) stamp on every prefix-arm member carrying no
   *    other content tag. It means "nothing else covers this file" - a membership placeholder, and
   *    typically the MODAL tag on a lake, so leaving it in would rank it first and hand the model
   *    "untagged" as the corpus's leading topic.
   */
  async countDataLakeTopicTags(scope: DataLakeMembershipScope, limit = 15): Promise<{ tag: string; count: number }[]> {
    const bareMembershipPrefix = effectiveTagPrefixArm(scope);
    const tagFilter = bareMembershipPrefix
      ? {
          $and: [
            { tagNames: NOT_META_TAG },
            { tagNames: { $nin: [bareMembershipPrefix, `${bareMembershipPrefix}${UNCATEGORIZED_TAG_SUFFIX}`] } },
          ],
        }
      : { tagNames: NOT_META_TAG };

    return this.fabFileModel.aggregate([
      {
        $match: {
          ...buildDataLakeMembershipFilter(scope),
          deletedAt: null,
          archivedAt: null,
          status: { $ne: 'pending' },
        },
      },
      // Dedupe a document's own tag array before unwinding - a file carrying the same tag name
      // twice (e.g. imported from two sources) must count as ONE document for that topic, not two.
      // `tags` is [Object] with no sub-schema and legacy rows carry elements with a missing or
      // non-string `name` (see pullTagsByFabFileId's own $ifNull note above) - filtered out here
      // rather than surfaced as a spurious "null" topic.
      {
        $project: {
          tagNames: {
            $setUnion: [
              {
                $map: {
                  input: { $filter: { input: '$tags', as: 't', cond: { $eq: [{ $type: '$$t.name' }, 'string'] } } },
                  as: 't',
                  in: '$$t.name',
                },
              },
              [],
            ],
          },
        },
      },
      { $unwind: '$tagNames' },
      { $match: tagFilter },
      { $group: { _id: '$tagNames', count: { $sum: 1 } } },
      { $sort: { count: -1, _id: 1 } },
      { $limit: limit },
      { $project: { tag: '$_id', count: 1, _id: 0 } },
    ]);
  }

  /**
   * Whole-lake indexing health as five scalars (#1292) - what a corpus-shape answer needs, without
   * hydrating a row per member to produce them.
   *
   * Deliberately NOT `findDataLakeHealthMembers`, and the difference is correctness, not only cost.
   * That read exists to feed the per-member evaluator, so its `$match` admits only members that
   * produced chunks (or that the kill switch stopped): a file whose EXTRACTION failed before
   * chunking is invisible to it, and a caller counting failures from its rows reports "0 failed"
   * for a lake that has real ones. This runs on the same membership + liveness predicate as
   * `computeDataLakeStats`, so every live member is in scope and a pre-chunk failure counts.
   *
   * The bucket definitions track `evaluateMemberHealth` (@bike4mind/common/constants/lakeHealth),
   * which is the owner of what these words mean - keep them in step:
   *  - `fullyVectorizedFiles` keys on `embeddedChunkCount`, the count of vector-bearing ROWS, and
   *    NOT `vectorizedChunkCount`, which also counts an oversized un-embeddable chunk as done.
   *  - `unmeasuredFiles` is the member the evaluator grades `unknown`: chunked, not failed, and
   *    carrying NO `embeddedChunkCount` at all (legacy rows predate the counter). Absent is not
   *    zero and not in flight - it means nobody measured it - so it gets its own bucket rather
   *    than riding `inFlightFiles`, which a caller renders as a positive "still indexing" claim.
   *    Folding the two reported a fully-indexed 74-member lake as 31 done and 43 working (#2737),
   *    the same collapse `PredicateStatus`'s third arm exists to forbid.
   *  - `inFlightFiles` is therefore MEASURED and genuinely short: `embeddedChunkCount` present and
   *    below `chunkCount`.
   *  - `failedFiles` is `error` being a NON-EMPTY string, matching the evaluator's `hasError`.
   *    A legacy `error: ''` row is not a failure, and `{ $ne: null }` would have called it one.
   *  - `totalEmbeddedChunks` sums an absent counter as 0, so it is a FLOOR whenever
   *    `unmeasuredFiles > 0`. Counting vector-bearing chunk ROWS instead would cost a read of the
   *    chunk collection this method exists to avoid (#1666), so the honest move is for the caller
   *    to report it as a floor - which it can, because `unmeasuredFiles` tells it when to.
   *
   * `retrievalOnlyFiles` is the second half of #2737 and is NOT one of the buckets above: it counts
   * the live members that retrieval serves and this report does not, i.e. exactly the rows
   * `LAKE_REPORTING_EXCLUDED_STATUS` drops. The pending exclusion is deliberate on both sides (see
   * that constant), but two readers derived opposite corpus sizes from one lake because the gap was
   * invisible. Hence the `$match` here admits pending rows and every bucket gates on `reported`
   * instead - identical numbers to the old `$match`, plus the size of the difference.
   */
  async summarizeDataLakeIndexingHealth(scope: DataLakeMembershipScope): Promise<{
    chunkedFiles: number;
    fullyVectorizedFiles: number;
    failedFiles: number;
    inFlightFiles: number;
    unmeasuredFiles: number;
    retrievalOnlyFiles: number;
    totalChunks: number;
    totalEmbeddedChunks: number;
  }> {
    const hasChunks = { $gt: [{ $ifNull: ['$chunkCount', 0] }, 0] };
    // `$type` rather than a null compare: `error` is a free-form field and a legacy row can carry a
    // non-string value, which `{ $ne: null }` would read as a failure.
    const hasError = {
      $and: [{ $eq: [{ $type: '$error' }, 'string'] }, { $gt: [{ $strLenCP: { $ifNull: ['$error', ''] } }, 0] }],
    };
    // The BSON-type aliases, NOT `$type: 'number'`: the aggregation `$type` returns the concrete
    // alias ('double', 'int', ...) and never the query-operator's 'number' umbrella, so comparing
    // against 'number' is false for every row - which reads as "no member is measured" and reports
    // a fully-indexed lake as 0 fully vectorized. `$isNumber` would say this in one word but has no
    // precedent in this codebase's DocumentDB-compatible pipelines.
    const embeddedMeasured = { $in: [{ $type: '$embeddedChunkCount' }, ['double', 'int', 'long', 'decimal']] };
    const fullyVectorized = {
      $and: [hasChunks, embeddedMeasured, { $gte: ['$embeddedChunkCount', { $ifNull: ['$chunkCount', 0] }] }],
    };
    // The reporting/retrieval divergence, moved out of `$match` so its size is reportable rather
    // than invisible. Absent and null `status` both read as reported, exactly as `{ $ne: PENDING }`
    // did, so every bucket below returns what the narrower `$match` returned.
    const isRetrievalOnly = { $eq: ['$status', LAKE_REPORTING_EXCLUDED_STATUS] };
    const reported = { $not: [isRetrievalOnly] };
    const count = (cond: unknown) => ({ $sum: { $cond: [cond, 1, 0] } });
    const sumReported = (field: string) => ({
      $sum: { $cond: [reported, { $ifNull: [field, 0] }, 0] },
    });

    const [agg] = await this.fabFileModel.aggregate<{
      chunkedFiles: number;
      fullyVectorizedFiles: number;
      failedFiles: number;
      inFlightFiles: number;
      unmeasuredFiles: number;
      retrievalOnlyFiles: number;
      totalChunks: number;
      totalEmbeddedChunks: number;
    }>([
      {
        $match: {
          ...buildDataLakeMembershipFilter(scope),
          deletedAt: null,
          archivedAt: null,
        },
      },
      {
        $group: {
          _id: null,
          chunkedFiles: count({ $and: [reported, hasChunks] }),
          fullyVectorizedFiles: count({ $and: [reported, fullyVectorized] }),
          failedFiles: count({ $and: [reported, hasError] }),
          // Chunked, not failed, MEASURED, and short - a file vectorization is genuinely still
          // working on. The unmeasured member below used to land here and be rendered as progress.
          inFlightFiles: count({
            $and: [reported, hasChunks, { $not: [hasError] }, embeddedMeasured, { $not: [fullyVectorized] }],
          }),
          // Chunked, not failed, and never measured. Disjoint from `inFlightFiles` by
          // `embeddedMeasured`, so the two together are the old bucket exactly.
          unmeasuredFiles: count({
            $and: [reported, hasChunks, { $not: [hasError] }, { $not: [embeddedMeasured] }],
          }),
          retrievalOnlyFiles: count(isRetrievalOnly),
          totalChunks: sumReported('$chunkCount'),
          totalEmbeddedChunks: sumReported('$embeddedChunkCount'),
        },
      },
      { $project: { _id: 0 } },
    ]);

    return (
      agg ?? {
        chunkedFiles: 0,
        fullyVectorizedFiles: 0,
        failedFiles: 0,
        inFlightFiles: 0,
        unmeasuredFiles: 0,
        retrievalOnlyFiles: 0,
        totalChunks: 0,
        totalEmbeddedChunks: 0,
      }
    );
  }

  /**
   * Per-member health rollups for a lake (#1666): the raw numbers the pure predicate evaluator
   * (`summarizeLakeHealth` in @bike4mind/common) grades. Reads only FabFile documents - never the
   * chunk collection - so a lake with a million chunks still costs an O(members) file scan. Same
   * membership + liveness filter as computeDataLakeStats, and only members that produced chunks
   * (`chunkCount > 0`): a chunkless image or a still-pending upload carries no retrievable content.
   *
   * `fileSize` and `serverTextHash` both feed `findDuplicateMembers`: a same-fileName pair whose
   * sizes disagree, or whose hashes disagree, is confirmed to differ in content; a pair whose hashes
   * match is confirmed IDENTICAL, which size alone can never prove. Both come back for free in this
   * same `$project` - no second read - and `chunkCount` cannot serve either purpose (see that
   * function's doc).
   *
   * ONE exception, and it is the case this report exists for: a member the convergence kill switch
   * stopped is chunkless because the switch halted the work that would have given it passages -
   * whether a wave had already DELETED them (`rechunkPaused`) or it arrived empty and none were ever
   * built (`unchunkedPaused`). Excluding it made a lake report "Reachable 100%" over the members it
   * still had while a document sat entirely unsearchable and absent from the drill-down - the green-
   * counters-but-broken reading the four rules exist to catch. Admitted by CHUNKLESS_STALL_REASONS
   * (the chunk arm only - a vectorize-paused file keeps its chunks) so it grades its real zero.
   *
   * `limit` bounds how many rows reach app memory. It fetches one extra to detect overflow, so the
   * caller can report coverage as partial and log it, rather than silently truncating a percentage.
   */
  async findDataLakeHealthMembers(
    scope: DataLakeMembershipScope,
    limit = 25_000
  ): Promise<
    Array<{
      fabFileId: string;
      fileName?: string;
      fileSize: number | null;
      serverTextHash: string | null;
      chunkCount: number;
      vectorizedChunkCount: number | null;
      error: string | null;
      chunkStallReason: ChunkStallReason | null;
      chunkRebuildRequestedAt: Date | null;
      chunkedCharCount: number | null;
      maxChunkCharLength: number | null;
      embeddedChunkCount: number | null;
      embeddedCharCount: number | null;
    }>
  > {
    return this.fabFileModel.aggregate([
      {
        // buildDataLakeMembershipQuery, NOT a spread: the membership predicate's prefix arm is itself
        // a top-level `$or`, so spreading it beside this one would drop it and grade every file in
        // the install as a member of this lake.
        $match: buildDataLakeMembershipQuery(scope, {
          deletedAt: null,
          archivedAt: null,
          status: { $ne: 'pending' },
          // Plus the pending-rebuild stamp (#1939): between a wave's reset and its chunk worker's
          // commit a member is chunkless with no marker of any other kind, so without this arm it
          // leaves the denominator for the whole rebuild - and never comes back if the rebuild was
          // never enqueued. It grades as in-flight, not as a failure; see evaluateMemberHealth.
          $or: [
            { chunkCount: { $gt: 0 } },
            { chunkStallReason: { $in: [...CHUNKLESS_STALL_REASONS] } },
            { chunkRebuildRequestedAt: { $ne: null } },
          ],
        }),
      },
      // Deterministic order before the truncation bound, so which members a very large lake reports
      // on (and therefore the headline it shows) is reproducible across refreshes rather than jittering.
      { $sort: { _id: 1 } },
      { $limit: limit + 1 },
      {
        $project: {
          _id: 0,
          fabFileId: { $toString: '$_id' },
          fileName: 1,
          fileSize: { $ifNull: ['$fileSize', null] },
          // Server-verified SHA-256 over normalized extracted text, stamped at chunk time. Equal hash
          // is PROOF of identity - the thing `fileSize` cannot give (see the doc comment above).
          serverTextHash: { $ifNull: ['$serverTextHash', null] },
          chunkCount: { $ifNull: ['$chunkCount', 0] },
          // Preserve null (UNMEASURED) rather than coalescing to 0 - the evaluator must tell "not yet
          // measured" from "measured as zero". $ifNull with null keeps an ABSENT field as null too.
          vectorizedChunkCount: { $ifNull: ['$vectorizedChunkCount', null] },
          // Terminal-failure marker: an errored file is graded as settled (fails P3) rather than
          // hidden as still-indexing. Preserve null so "no error" stays distinct.
          error: { $ifNull: ['$error', null] },
          // The SECOND terminal-stall marker. The convergence kill switch abandons a vectorize by
          // stamping `chunkStallReason` and never sets `error`, so omitting this here would leave the
          // evaluator's arm reading undefined and silently never firing - the same shape as the
          // contract gap that disabled the vectorizedChunkCount gate.
          chunkStallReason: { $ifNull: ['$chunkStallReason', null] },
          // The FOURTH stall/in-flight input. A member reset by a wave carries none of the three
          // above, so omitting this would admit it at the $match and then grade it as a settled
          // zero - worse than dropping it, because it would fail P3 on a rebuild that is merely
          // in progress.
          chunkRebuildRequestedAt: { $ifNull: ['$chunkRebuildRequestedAt', null] },
          chunkedCharCount: { $ifNull: ['$chunkedCharCount', null] },
          maxChunkCharLength: { $ifNull: ['$maxChunkCharLength', null] },
          embeddedChunkCount: { $ifNull: ['$embeddedChunkCount', null] },
          embeddedCharCount: { $ifNull: ['$embeddedCharCount', null] },
        },
      },
    ]);
  }

  /**
   * Per-member membership facts (#2245). See the interface doc for why this is a third read.
   *
   * The `$match` is deliberately WIDER than findDataLakeHealthMembers': no chunk-bearing conjunct,
   * because a chunkless copy of a document is precisely the duplicate an owner wants to remove.
   * Filtering it out would report a lake with two generations of the same file as clean.
   */
  async findDataLakeMembershipMembers(
    scope: DataLakeMembershipScope,
    limit = 25_000
  ): Promise<LakeMembershipMemberRow[]> {
    return this.fabFileModel.aggregate([
      {
        // buildDataLakeMembershipQuery, NOT a spread - the prefix arm is itself a top-level `$or`,
        // and spreading would drop it and grade every file in the install as a member.
        $match: buildDataLakeMembershipQuery(scope, {
          deletedAt: null,
          archivedAt: null,
          status: { $ne: 'pending' },
        }),
      },
      // Deterministic order before the bound, so which members a very large lake reports on is
      // reproducible across refreshes rather than jittering - a plan an owner reviewed has to be
      // comparable to the next one.
      { $sort: { _id: 1 } },
      { $limit: limit + 1 },
      { $project: lakeMembershipMemberProjection(scope) },
    ]);
  }

  async findLakeMemberSiblingsByFileName(
    scope: DataLakeMembershipScope,
    fileName: string,
    excludeFabFileId?: string | null,
    limit = 50
  ): Promise<LakeMembershipMemberRow[]> {
    // An empty name matches nothing by design: `buildDuplicateGroups` skips a nameless member, so a
    // lookup on one would fetch a set no caller can group. Guarded here rather than trusted, because
    // an unguarded `fileName: ''` is a plain tag-range scan of the whole lake.
    if (!fileName) return [];
    // An id that cannot address a row is a caller bug, and the safe direction is "no siblings": the
    // admission check is report-only, so no offer costs nothing, while skipping the exclusion below
    // would report the admitted member as its own duplicate. `usableObjectIds` warns as it drops.
    // A caller that passes NO id wants the whole group and is not affected.
    const [excludeId] = usableObjectIds(excludeFabFileId ? [excludeFabFileId] : [], 'findLakeMemberSiblingsByFileName');
    if (excludeFabFileId && !excludeId) return [];
    return this.fabFileModel.aggregate([
      {
        // Same membership + liveness predicate as the lake-wide scan above, plus the name. The
        // `fileName` equality is what the { 'tags.name', fileName, deletedAt } index serves; without
        // it this is a tag-range fetch on the ingestion hot path.
        $match: buildDataLakeMembershipQuery(scope, {
          fileName,
          deletedAt: null,
          archivedAt: null,
          status: { $ne: 'pending' },
        }),
      },
      // The candidate is normally already a member by the time the post-chunk checkpoint runs, and
      // detectSameIdentityAdmission requires it to be absent - left in, it reports a member as its
      // own duplicate. Excluded in the pipeline rather than by the caller so no caller can forget.
      ...(excludeId ? [{ $match: { _id: { $ne: convertId(excludeId) } } }] : []),
      // NEWEST first, unlike the lake-wide scan's `_id`-ascending order: this set is bounded per
      // name, so a truncation must keep the generations a decision is actually about. The pure
      // grouping re-sorts anyway (byNewestFirst), which is what makes the bound safe rather than
      // merely tidy.
      { $sort: { createdAt: -1, _id: 1 } },
      { $limit: limit },
      { $project: lakeMembershipMemberProjection(scope) },
    ]);
  }

  /**
   * Per-member facts for owner-triggered convergence (#1681). See the interface doc for why this is
   * a separate read from findDataLakeHealthMembers rather than an extension of it.
   */
  async findLakeConvergenceMembers(
    scope: DataLakeMembershipScope,
    limit = 25_000
  ): Promise<
    Array<{
      fabFileId: string;
      userId: string;
      fileName?: string;
      tags: { name: string }[];
      chunkCount: number;
      vectorizedChunkCount: number | null;
      error: string | null;
      chunkStallReason: ChunkStallReason | null;
      chunkRebuildRequestedAt: Date | null;
      maxChunkCharLength: number | null;
      chunkedPassageTokenTarget: number | null;
    }>
  > {
    return this.fabFileModel.aggregate([
      {
        // buildDataLakeMembershipQuery, NOT a spread - see findDataLakeHealthMembers. Dropping the
        // membership predicate here is the worse of the two, because this read decides which files a
        // wave REWRITES: it would re-chunk other lakes' documents at this lake's target.
        $match: buildDataLakeMembershipQuery(scope, {
          deletedAt: null,
          archivedAt: null,
          status: { $ne: 'pending' },
          // `chunkCount > 0` OR a chunk-arm halt marker. A member the kill switch stopped has no
          // chunks because the switch halted the work that would have built them - its own were
          // deleted, or none ever existed - and excluding it is what let it disappear from this plan
          // at the same time as from health and from search - repairable by exactly the rewrite this
          // plan produces, but only if it is allowed to reach the grader.
          // Same third arm as findDataLakeHealthMembers, same reason (#1939): a member between its
          // reset and its rebuild is chunkless and unmarked, and dropping it here is what let a
          // never-enqueued rebuild disappear from the plan that would have re-driven it.
          $or: [
            { chunkCount: { $gt: 0 } },
            { chunkStallReason: { $in: [...CHUNKLESS_STALL_REASONS] } },
            { chunkRebuildRequestedAt: { $ne: null } },
          ],
          // A file a chunk worker is mid-run on is excluded, not refused later: its rollups describe
          // chunks that are already being replaced, so grading them would decide on stale facts.
          isChunking: { $ne: true },
        }),
      },
      // Deterministic order before the truncation bound, so a truncated plan is reproducible.
      { $sort: { _id: 1 } },
      { $limit: limit + 1 },
      {
        $project: {
          _id: 0,
          fabFileId: { $toString: '$_id' },
          userId: { $toString: '$userId' },
          fileName: 1,
          // Only the tag NAME is projected - findMemberLakesForFile is the sole consumer and reads
          // nothing else, and a lake can carry thousands of members.
          tags: { $map: { input: { $ifNull: ['$tags', []] }, as: 't', in: { name: '$$t.name' } } },
          chunkCount: { $ifNull: ['$chunkCount', 0] },
          // Preserve null (UNMEASURED) rather than coalescing to 0: the decision must tell "not yet
          // measured" from "measured as zero", and collapsing them would rewrite a whole lake whose
          // #1665 backfill has not run.
          vectorizedChunkCount: { $ifNull: ['$vectorizedChunkCount', null] },
          error: { $ifNull: ['$error', null] },
          chunkStallReason: { $ifNull: ['$chunkStallReason', null] },
          // See findDataLakeHealthMembers: without it a member admitted by the stamp above would be
          // graded on stale facts instead of being reported as `indexingInFlight`.
          chunkRebuildRequestedAt: { $ifNull: ['$chunkRebuildRequestedAt', null] },
          maxChunkCharLength: { $ifNull: ['$maxChunkCharLength', null] },
          chunkedPassageTokenTarget: { $ifNull: ['$chunkedPassageTokenTarget', null] },
        },
      },
    ]);
  }

  /**
   * One page of a lake's live members for the lake-memory extraction producer
   * (`extractLakeMemoryForBatch`), ascending by `_id`.
   *
   * Deliberately NOT `findIdsByDataLakeTag` + `findAllByIds`, which is what this replaced. That pair
   * returned every id the lake had ever held (tombstones included, by design - lifecycle sweeps need
   * them) and then hydrated all of them UNPROJECTED, so `content`, `chunks` and `vector` all landed in
   * the Lambda before the producer's own per-run cap applied. A lake of a few thousand ~1MB documents
   * pulled GBs into one invocation and was killed before the deadline guard could yield, and every SQS
   * redelivery was killed the same way until the message reached the DLQ.
   *
   * So the liveness filter, the ordering and the bound all run in the DATABASE, and the projection is
   * an inclusion list of lightweight identity and readiness fields: the id to fetch chunks by and to
   * persist as its continuation cursor, the file name as the extractor's doc title, and the tag names
   * that decide the evidence tier. The document text comes separately from `fabFileChunkRepository`, so
   * none of the heavy fields are wanted here at all.
   *
   * `after` is a KEYSET boundary, not an offset: ObjectId order is creation order, so a document
   * uploaded mid-scan sorts after the cursor and is picked up by a later run rather than shifting the
   * window under an in-progress one. An `after` that is not a valid ObjectId is ignored (the page
   * starts from the top) rather than throwing a cast error - the producer's ledger append de-dups, so
   * an over-broad re-scan is merely wasteful, whereas a throw would fail the run into the DLQ.
   *
   * `limit` is the caller's bound verbatim; the producer asks for one row past its cap and uses that
   * probe row to tell "the lake continues" from "the slice happened to fill exactly", which is cheaper
   * than a second count query.
   */
  async findLakeMemoryExtractionMembers(
    scope: DataLakeMembershipScope,
    options: { after?: string | null; limit: number }
  ): Promise<
    Array<{ fabFileId: string; fileName?: string; tags: { name: string }[]; chunkCount?: number; isChunking?: boolean }>
  > {
    const after = options.after && mongoose.Types.ObjectId.isValid(options.after) ? convertId(options.after) : null;
    return this.fabFileModel.aggregate([
      {
        // buildDataLakeMembershipQuery, NOT a spread - see findDataLakeHealthMembers. An aggregate is
        // outside the soft-delete plugin's query middleware, so `deletedAt` is filtered here
        // explicitly rather than by default.
        $match: buildDataLakeMembershipQuery(scope, {
          deletedAt: null,
          archivedAt: null,
          ...(after ? { _id: { $gt: after } } : {}),
        }),
      },
      { $sort: { _id: 1 } },
      { $limit: options.limit },
      {
        $project: {
          _id: 0,
          fabFileId: { $toString: '$_id' },
          fileName: 1,
          chunkCount: 1,
          isChunking: 1,
          // Only the tag NAME, as in findLakeConvergenceMembers: a lake member can carry many tags and
          // the tier decision reads nothing else off them.
          tags: { $map: { input: { $ifNull: ['$tags', []] }, as: 't', in: { name: '$$t.name' } } },
        },
      },
    ]);
  }

  /**
   * One page of file ids that have chunks but no `chunkedCharCount` (missing or nulled by a
   * content rewrite), ascending by `_id` - the char-length backfill's phase-2 cursor.
   */
  async findFileIdsMissingChunkedCharCount(options: { limit?: number; afterFileId?: string } = {}): Promise<string[]> {
    const { limit = 1_000, afterFileId } = options;
    const docs = await this.fabFileModel
      .find({
        chunkedCharCount: null,
        chunkCount: { $gt: 0 },
        ...(afterFileId ? { _id: { $gt: afterFileId } } : {}),
      })
      .select({ _id: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => String(d._id));
  }

  /** Stamp a file's recomputed `chunkedCharCount` - the char-length backfill's phase-2 write. */
  async setChunkedCharCount(id: string, chunkedCharCount: number): Promise<void> {
    await this.fabFileModel.updateOne({ _id: id }, { $set: { chunkedCharCount } });
  }

  /**
   * One page of file ids with chunks but missing the lake-health (#1666) rollups, keyed by
   * `maxChunkCharLength` (absent on every file that predates the field, and on any the content-rewrite
   * patch cleared). Ascending by `_id` - the backfill's phase-2 cursor. Superset of the
   * chunkedCharCount gap: a file the #1665 backfill already gave chunkedCharCount but not these fields
   * is still selected here, so one rerun trues up both.
   */
  async findFileIdsMissingChunkRollups(options: { limit?: number; afterFileId?: string } = {}): Promise<string[]> {
    const { limit = 500, afterFileId } = options;
    const docs = await this.fabFileModel
      .find({
        maxChunkCharLength: null,
        chunkCount: { $gt: 0 },
        ...(afterFileId ? { _id: { $gt: afterFileId } } : {}),
      })
      .select({ _id: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => String(d._id));
  }

  /**
   * One page of file ids that DECLARE vectorized chunks (`vectorizedChunkCount > 0`), ascending by
   * `_id` for cursor paging - the #2583 detection sweep's candidate list. Pair with
   * `fabFileChunkRepository.findFabFileIdsWithChunks` to find which of these have zero chunk rows
   * behind that count.
   */
  async findFileIdsWithPositiveVectorizedCount(
    options: { limit?: number; afterFileId?: string } = {}
  ): Promise<{ id: string; fileName?: string }[]> {
    const { limit = 500, afterFileId } = options;
    const docs = await this.fabFileModel
      .find({
        vectorizedChunkCount: { $gt: 0 },
        ...(afterFileId ? { _id: { $gt: afterFileId } } : {}),
      })
      .select({ _id: 1, fileName: 1 })
      .sort({ _id: 1 })
      .limit(limit)
      .lean();
    return docs.map(d => ({ id: String(d._id), fileName: d.fileName }));
  }

  /** Stamp all four recomputed chunk-derived rollups together - the health backfill's phase-2 write. */
  async setChunkRollups(
    id: string,
    rollups: {
      chunkedCharCount: number;
      maxChunkCharLength: number;
      embeddedChunkCount: number;
      embeddedCharCount: number;
    }
  ): Promise<void> {
    await this.fabFileModel.updateOne({ _id: id }, { $set: rollups });
  }

  /**
   * Distinct live file count per lake, keyed by `datalakeTag`. Browse surfaces used to size a
   * lake from `<prefix>:` tag matches, which reads 0 for a lake whose files carry only the
   * membership tag - the shape the upload wizard and bulk ingest produce - and over-counts a
   * file carrying several taxonomy tags. Same predicate and live-file filter as
   * computeDataLakeStats, so a displayed count and a lake's stored stats cannot disagree.
   */
  async findChunkedFilesByScope(scope: DataLakeMembershipScope): Promise<{ id: string; userId: string }[]> {
    const docs = await this.fabFileModel
      .find(
        // `isChunking: {$ne: true}` excludes a file a chunk WORKER is mid-run on (the worker CAS in
        // fabFileChunk.ts is the only writer of isChunking:true - no producer pre-claims), so a
        // rebuild can't select a file that is already being chunked.
        {
          ...buildDataLakeMembershipFilter(scope),
          deletedAt: null,
          archivedAt: null,
          chunked: true,
          isChunking: { $ne: true },
        },
        { _id: 1, userId: 1 }
      )
      .lean();
    return docs.map(d => ({ id: d._id.toString(), userId: String(d.userId) }));
  }

  /** Ceiling on one stale-space read. Far above any real lake; see the note in the docblock
   *  below for why a lake at the cap loses nothing. */
  private static readonly STALE_EMBEDDING_SPACE_SCAN_LIMIT = 10_000;

  /**
   * The lake's members still carrying a DIFFERENT file-level embedding space than `embeddingModel`.
   *
   * `$nin: [null, '', embeddingModel]` rather than `$ne` plus blank arms, for two reasons. A missing
   * path reads as null for `$in`, so one operator covers all three blank shapes - which this
   * deliberately leaves alone, since blank is unattributable rather than foreign. And it keeps every
   * condition here free of a top-level `$or`: `buildDataLakeMembershipFilter`'s prefix arm IS one,
   * so spreading it beside an `$or` of our own would silently drop the membership predicate and
   * offer every file in the install for this lake's re-embed.
   *
   * `vectorizedChunkCount: {$gt: 0}` is what makes this a stale-SPACE read rather than a
   * not-yet-embedded one: a file with no vectors has no space to leave and will be embedded in the
   * current one unaided. It also drops a file the instant a wave resets it (the reset zeroes this
   * count), which is what lets a caller read the count falling as progress - and is also what makes
   * the cap below safe: a lake larger than one read re-offers its remainder on the next wave, so a
   * capped result reads as "at least this many" rather than losing anything.
   */
  async findFilesOutsideEmbeddingSpaceByScope(
    scope: DataLakeMembershipScope,
    embeddingModel: string
  ): Promise<{ id: string; userId: string }[]> {
    const docs = await this.fabFileModel
      .find(
        {
          ...buildDataLakeMembershipFilter(scope),
          deletedAt: null,
          archivedAt: null,
          isChunking: { $ne: true },
          vectorizedChunkCount: { $gt: 0 },
          embeddingModel: { $nin: [null, '', embeddingModel] },
        },
        { _id: 1, userId: 1 }
      )
      .limit(FabFileRepository.STALE_EMBEDDING_SPACE_SCAN_LIMIT)
      .lean();
    return docs.map(d => ({ id: d._id.toString(), userId: String(d.userId) }));
  }

  // Unindexed on embeddingModel; callers reach it only when a keyless substitution fires.
  async hasVectorizedFileInEmbeddingSpace(embeddingModel: string): Promise<boolean> {
    const hit = await this.fabFileModel.exists({
      embeddingModel,
      vectorizedChunkCount: { $gt: 0 },
      // Only a COMPLETED file's label is authoritative. Chunking writes the requested model with an
      // explicit null stamp, and a non-final vectorize message raises the count while leaving the
      // label and the stamp alone - so an in-flight file (explicit null stamp) must not match its own
      // substitution, or it would refuse every later message on the keyless stage the fallback exists
      // for. A file completed before the stamp field existed carries NO stamp at all, yet its label
      // is the space it settled in, so an absent stamp counts as settled too; only an explicit null
      // excludes. The completion stamp writes the real label and this timestamp in one transaction,
      // and re-chunking rewrites the label to the requested model and clears the stamp.
      $or: [{ chunkEmbeddingModelStampedAt: { $ne: null } }, { chunkEmbeddingModelStampedAt: { $exists: false } }],
      deletedAt: null,
    });
    return hit !== null;
  }

  /**
   * The lake's convergence-stranded files: everything the kill switch left with NO searchable
   * passage, by either arm. `error:null` on both, so countFailedFilesByScope cannot see them.
   *
   *  - CHUNK arm: passages deleted by a halted wave, so `chunked:false` and `chunkCount:0` - a shape
   *    findChunkedFilesByScope cannot see either, and one indistinguishable from an image or a
   *    pending upload without the marker.
   *  - VECTORIZE arm: chunks exist but carry no vector. `chunked:true`, so this file DOES appear in
   *    findChunkedFilesByScope - but only reaches the rebuild wave if it also has an oversized chunk,
   *    which a correctly-chunked file does not. QA measured a lake at `Reachable 41%` with ten such
   *    files and neither Converge nor Rebuild offered: convergence graded them conformant (they are
   *    at target) and this read passed over them, so the panel exposed no self-service repair at all.
   *
   *  - STALE-PENDING arm: a rebuild was stamped by `resetChunkStateByIds` and never committed
   *    (#1939). The producer died between the reset and its sends, or the message was lost; either
   *    way there is no marker to upgrade and nothing scheduled to rebuild it. Shaped like the CHUNK
   *    arm and invisible in exactly the same way, so it belongs behind the same door - it is simply
   *    identified by an OLD stamp instead of a stall reason. The age bound is what keeps this door off a
   *    rebuild that is merely in flight; REBUILD_PENDING_STALE_MS derives it from the chunk queue's
   *    visibility timeout, so a message still awaiting its first redelivery is never re-driven.
   *
   * Selected by the marker plus "nothing of it is retrievable", the same condition
   * `partitionByIndexAvailability` withholds on, rather than by chunk count - so this door offers a
   * repair for exactly the population search refuses to serve. `$in` over the shared
   * CHUNK_STALL_REASONS so it cannot drift from `isChunkStalled`.
   */
  async findConvergencePausedFilesByScope(scope: DataLakeMembershipScope): Promise<{ id: string; userId: string }[]> {
    const docs = await this.fabFileModel
      .find(
        // buildDataLakeMembershipQuery, NOT a spread: the conditions below name a top-level `$or`
        // and the membership predicate's prefix arm is one too, so spreading would silently delete
        // the membership predicate and offer every file in the install for this lake's rebuild.
        buildDataLakeMembershipQuery(scope, {
          deletedAt: null,
          archivedAt: null,
          $or: [
            { chunkStallReason: { $in: [...CHUNK_STALL_REASONS] } },
            // `error` empty on this arm, unlike the stall-reason arm where it is empty by construction: a
            // rebuild that failed TERMINALLY keeps its stamp, and re-driving it would repeat the
            // same deterministic failure every wave. Those files are reported by
            // countFailedFilesByScope instead, which is the split this door already relies on.
            rebuildPendingArm(new Date(Date.now() - REBUILD_PENDING_STALE_MS), 'stale'),
          ],
          // Keeps a REPAIRED file out of the wave. `$not: {$gt: 0}` deliberately also matches a null
          // or absent count, so a legacy file carrying the marker is offered the repair rather than
          // silently skipped. commitFabFileChunks clearing the marker is the primary guard; this is
          // what holds if a marker is ever left behind.
          vectorizedChunkCount: { $not: { $gt: 0 } },
          isChunking: { $ne: true },
        }),
        { _id: 1, userId: 1 }
      )
      .lean();
    return docs.map(d => ({ id: d._id.toString(), userId: String(d.userId) }));
  }

  async markConvergencePaused(id: string): Promise<void> {
    // One pipeline update rather than read-then-write, because the reason to write DEPENDS on a field
    // the same statement clears. A separate read could be overtaken by a concurrent
    // `resetChunkStateByIds`, and the file would then be labelled as having lost passages a wave was
    // in the middle of removing, or vice versa.
    //
    // `chunkRebuildRequestedAt` is the discriminator: `resetChunkStateByIds` stamps it in the write
    // that deletes the passages, so non-null means a producer really did remove them and null means
    // the file reached the handler already empty (the rescue sweep selects on `chunkCount: 0` and
    // never resets). Getting this wrong is user-visible - `describePipelineStall` shows the reason's
    // prose to the file's owner, `knowledge_base_search` reports it to the model, and lake health
    // files it under "passages removed".
    //
    // Idempotent by the outer `$cond`: a redelivery after a successful mark finds the stamp already
    // nulled and would otherwise downgrade the accurate "passages removed" reason to the
    // never-chunked one. fabFileChunkQueue's visibility timeout is 60 minutes with `dlq: {retry: 3}`,
    // so a second delivery is an ordinary occurrence. An existing chunk-arm reason is kept as-is.
    await this.fabFileModel.updateOne(
      { _id: id },
      [
        {
          $set: {
            chunkStallReason: {
              $cond: [
                { $in: ['$chunkStallReason', [...CHUNKLESS_STALL_REASONS]] },
                '$chunkStallReason',
                { $cond: [{ $ifNull: ['$chunkRebuildRequestedAt', false] }, 'rechunkPaused', 'unchunkedPaused'] },
              ],
            },
            chunkRebuildRequestedAt: null,
          },
        },
      ],
      { updatePipeline: true }
    );
  }

  async resetChunkStateByIds(
    ids: string[],
    options: { concurrency?: number; supersedeRunning?: boolean } = {}
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    // The ONE reset shape for re-chunking, shared by the bulk "Rebuild passages" wave and the
    // per-file reprocess route, so the two cannot drift on which fields they clear.
    //
    // `isChunking: {$ne: true}` is a REQUIRED precondition by default, not a claim. The reset writes
    // isChunking:false, so without it a reset lands on a file a worker is actively chunking and
    // RELEASES that worker's lease - which is strictly worse than not claiming, because the freed
    // file can then be acquired by a second worker while the first is still inside chunkFabfile's
    // unconditional delete-then-insert. Per-document atomicity makes this race-free: a file that
    // raced to isChunking:true after selection is simply not reset, and its stray enqueue then
    // correctly LOSES the worker CAS instead of racing it.
    //
    // `supersedeRunning` is the one exception, for a content rewrite: the running worker holds the
    // OLD text, so it must lose. Nulling `chunkClaimedAt` is what makes releasing its lease safe -
    // `confirmChunkClaim` and its release both match on that stamp, so it can neither commit nor
    // clear a successor's claim. The filter skips a never-chunked file, whose raw text is what
    // readers already use; it is decided here because the caller's copy of the file can be stale.
    //
    // Returns the ids actually reset - never the input set - so the caller enqueues exactly what it
    // changed and its reported count cannot overstate the work.
    //
    // `error` MUST be cleared with the rest. A file that chunked then FAILED vectorization carries a
    // non-empty error with chunked:true, and detection doesn't check error, so it can land in a wave.
    // Leaving it set would strand the file: chunked:false + a stale error is invisible to both
    // re-detection (needs chunked:true) and the rescue sweep (needs empty error).
    //
    // Batched rather than one Promise.all over the whole wave: maxPoolSize defaults to 2
    // (b4m-core/db-core/src/utils/mongo.ts), so fanning 200 findOneAndUpdates out at once just
    // queues 198 of them, and on self-host - one long-lived process sharing that pool with every
    // other request - it stalls unrelated queries for the length of the wave. Purely a scheduling
    // bound: the per-document precondition and the exact returned-id set are unchanged.
    const concurrency = Math.max(1, options.concurrency ?? RESET_CONCURRENCY);
    const precondition = options.supersedeRunning
      ? {
          deletedAt: null,
          $or: [
            { chunked: true },
            { isChunking: true },
            { chunkCount: { $gt: 0 } },
            { vectorized: true },
            { vectorizedChunkCount: { $gt: 0 } },
            { chunkRebuildRequestedAt: { $ne: null } },
            // Halted between its reset and its rebuild: chunkCount is 0 but the old rows still exist.
            { chunkStallReason: 'rechunkPaused' as const },
          ],
        }
      : { isChunking: { $ne: true } };
    const results: (string | null)[] = [];
    for (let i = 0; i < ids.length; i += concurrency) {
      const batch = await Promise.all(
        ids.slice(i, i + concurrency).map(async id => {
          const doc = await this.fabFileModel.findOneAndUpdate(
            { _id: id, ...precondition },
            {
              $set: {
                ...(options.supersedeRunning && { chunkClaimedAt: null }),
                isChunking: false,
                chunked: false,
                chunkCount: 0,
                vectorized: false,
                vectorizedChunkCount: 0,
                error: null,
                // Same rule as `error` above, for the marker the stranded-vectorize sweep selects
                // on (buildStrandedVectorizeScanFilter). A file that stranded and is now being
                // re-chunked has no chunks left for that sweep to rescue, and the only other place
                // the marker is cleared is the resume path - which is reachable only for an
                // already-chunked file. Leaving it set would have the sweep re-enqueue this file on
                // every pass until it finishes chunking again, duplicating the wave's own send and
                // spending a CHUNK_RESCUE_MAX_PER_RUN slot each time.
                vectorizeEnqueueFailedAt: null,
                vectorsPendingSince: null,
                vectorizeRepairAttempts: 0,
                vectorizeRepairAttemptedAt: null,
                vectorizeFailureCause: null,
                // The two machine-written pipeline markers, and NOT `notes` (#2016). `notes` is the
                // owner's own text: blanking it here silently deleted whatever they had typed on
                // every "Rebuild passages" wave and every per-file reprocess. Clearing these two is
                // what makes reprocess the documented way back in for a file the rescue sweep has
                // written off (`noExtractableTextAt`) or the kill switch halted (`chunkStallReason`).
                chunkStallReason: null,
                noExtractableTextAt: null,
                extractionRefusalReason: null,
                // The four lake-health rollups go with the rest. They describe chunks this reset is
                // about to invalidate, and the PR that added them states the rule for exactly this
                // case (FAB_FILE_CONTENT_REWRITE_PATCH, and chunk.ts's rewrite path). Harmless today
                // only because chunkCount:0 drops the row at the health aggregate's $match - which is
                // an accident of another filter, not something this method should rely on.
                chunkedCharCount: null,
                maxChunkCharLength: null,
                embeddedChunkCount: null,
                embeddedCharCount: null,
                // A stale readiness stamp would make the Atlas cutover read path treat the file as
                // ANN-ready before its new chunks are re-stamped (see vectorSearchEligibility.ts).
                chunkEmbeddingModelStampedAt: null,
                // The whole point of doing this in ONE write (#1939). Everything above takes the
                // file's passages away on paper; this is what says so. Without it the gap between
                // this reset and the caller's queue send carries no marker at all, and a producer
                // that dies in that gap - or a consumer whose own marker write is lost - leaves a
                // chunkless, error-less, marker-less file that health, convergence, the retrieval
                // withhold and the rebuild door all read as an image. (`notes` is deliberately NOT
                // one of the fields this reset touches - it is the owner's own text, #2016.)
                chunkRebuildRequestedAt: new Date(),
              },
            }
          );
          return doc ? id : null;
        })
      );
      results.push(...batch);
    }
    return results.filter((id): id is string => id !== null);
  }

  async countFailedFilesByScope(scope: DataLakeMembershipScope): Promise<number> {
    // Files whose re-chunk gave up (error set, no chunks). They are invisible to both
    // findChunkedFilesByScope (needs chunked:true) and the rescue sweep (needs empty error), so the
    // rebuild badge would read zero for them; surfaced separately so a manager can tell "done" from
    // "some files failed and won't retry on their own". `status:{$ne:'pending'}` mirrors
    // computeDataLakeStats: a still-uploading file isn't a failed re-chunk.
    return this.fabFileModel.countDocuments({
      ...buildDataLakeMembershipFilter(scope),
      deletedAt: null,
      archivedAt: null,
      status: { $ne: 'pending' },
      chunkCount: { $lte: 0 },
      error: { $nin: [null, ''] },
    });
  }

  async countRebuildingFilesByScope(scope: DataLakeMembershipScope): Promise<number> {
    // Reset, not yet committed, and not past REBUILD_PENDING_STALE_MS: older stamps are reported by
    // findConvergencePausedFilesByScope and errored ones by countFailedFilesByScope, so the three
    // counts never overlap.
    return this.fabFileModel.countDocuments({
      ...buildDataLakeMembershipFilter(scope),
      deletedAt: null,
      archivedAt: null,
      ...rebuildPendingArm(new Date(Date.now() - REBUILD_PENDING_STALE_MS), 'in-flight'),
    });
  }

  /**
   * Per-lake live file counts, keyed by membership tag, split into the whole lake and the slice
   * of it a prefix-keyed tag tree structurally cannot render:
   *   `total`         - every member (meta-tag arm OR prefix arm). What a lake picker shows.
   *   `uncategorized` - the members carrying no tag under the lake's `fileTagPrefix`, so a
   *                     browse tree can offer them as an "Uncategorized" bucket rather than
   *                     counting files it never lists. A lake with no usable prefix reports 0:
   *                     with no prefix there is no taxonomy to be outside of, and the tree
   *                     renders no branches for it either.
   * Both come from the SAME membership predicate, one narrowed by the shared uncategorized rule
   * (`buildLacksContentPrefixTagFilter`, whose in-memory twin `satisfiesTagPrefix` is what the
   * write-door reconciler and the backfill migration stamp on), so a surface can subtract one
   * from the other and get exactly the files its prefix-keyed branches do cover. A lake with no
   * members reports zeros rather than dropping out of the map.
   *
   * Batched into `$facet` aggregates rather than one `countDocuments` per scope: the tag-count
   * surface hands this every lake an ADMIN can see - every lake of every tenant - and a fan-out
   * that wide is thousands of round trips through a pool that defaults to two connections
   * (b4m-core/db-core/src/utils/mongo.ts), which is what times the request out. The two figures
   * ride ONE pass for the same reason: a second fan-out of this shape would double the round
   * trips this batching exists to avoid, where a second branch per scope is one more in-memory
   * pass over a union the aggregate already matched.
   *
   * Each facet branch re-applies its OWN scope filter to the chunk's union, so the counts stay
   * per-scope INDEPENDENT: a file that belongs to two lakes (co-owned meta-tags, or a colliding
   * prefix) counts once for each, exactly as the per-scope counts did. A `$group` on a single
   * matched lake would have undercounted it.
   *
   * Chunks run at LAKE_COUNT_CONCURRENCY, the same bound countDataLakeUniqueFilesByPrefix uses:
   * these two legs are issued concurrently with each other, so neither may fan out freely.
   */
  async countDataLakeFilesByMembership(
    scopes: DataLakeMembershipScope[]
  ): Promise<Record<string, DataLakeMembershipFileCounts>> {
    if (scopes.length === 0) return {};
    const counts: Record<string, DataLakeMembershipFileCounts> = {};
    const chunkStarts = Array.from(
      { length: Math.ceil(scopes.length / LAKE_COUNT_CHUNK) },
      (_, i) => i * LAKE_COUNT_CHUNK
    );
    await mapBounded(chunkStarts, LAKE_COUNT_CONCURRENCY, async i => {
      const chunk = scopes.slice(i, i + LAKE_COUNT_CHUNK);
      const filters = chunk.map(scope => ({
        ...buildDataLakeMembershipFilter(scope),
        deletedAt: null,
        archivedAt: null,
        status: { $ne: 'pending' },
      }));
      // $and, never a spread: the membership half can carry a top-level `tags` key (the prefix
      // arm) and so does the uncategorized half, and the later spread would silently DELETE the
      // earlier - widening the branch to every file in the install.
      const uncategorizedFilters = chunk.map((scope, j) => {
        const prefix = normalizeTagPrefix(scope.fileTagPrefix);
        return prefix ? { $and: [filters[j], buildLacksContentPrefixTagFilter(prefix)] } : null;
      });
      // Synthetic branch keys: a facet field name may not contain a '.' or start with a '$',
      // and `datalakeTag` is a user-derived string. Mapped back positionally.
      const branches: Record<string, PipelineStage.FacetPipelineStage[]> = {};
      filters.forEach((filter, j) => {
        branches[`s${j}`] = [{ $match: filter }, { $count: 'n' }];
        const uncategorized = uncategorizedFilters[j];
        if (uncategorized) branches[`u${j}`] = [{ $match: uncategorized }, { $count: 'n' }];
      });
      const [row] = await this.fabFileModel.aggregate<Record<string, { n: number }[]>>([
        { $match: { $or: filters } },
        { $facet: branches },
      ]);
      chunk.forEach((scope, j) => {
        counts[scope.datalakeTag] = {
          total: row?.[`s${j}`]?.[0]?.n ?? 0,
          uncategorized: row?.[`u${j}`]?.[0]?.n ?? 0,
        };
      });
    });
    return counts;
  }

  /**
   * Per-lake membership split into its two disjoint arms. `metaCount` reuses the plain meta-tag
   * arm; `prefixOnlyCount` reuses `buildDataLakePrefixOnlyMembershipFilter`, which already
   * excludes files also carrying the meta-tag, so the two never double-count a file. A lake with
   * no usable prefix arm (fallback/registry lakes, or one with no creator to anchor to) reports
   * `prefixOnlyCount: 0` rather than running a query with nothing to match.
   *
   * Batched the same way `countDataLakeFilesByMembership` is (chunked `$facet`s at
   * LAKE_COUNT_CONCURRENCY): this is handed the identical `membershipScopes` array in the same
   * `Promise.all`, so an unchunked fan-out here would compete for the same bounded connection pool
   * that method was chunked to protect.
   */
  async countDataLakeFilesByMembershipArm(
    scopes: DataLakeMembershipScope[]
  ): Promise<Record<string, { metaCount: number; prefixOnlyCount: number }>> {
    if (scopes.length === 0) return {};
    const counts: Record<string, { metaCount: number; prefixOnlyCount: number }> = {};
    const chunkStarts = Array.from(
      { length: Math.ceil(scopes.length / LAKE_COUNT_CHUNK) },
      (_, i) => i * LAKE_COUNT_CHUNK
    );
    await mapBounded(chunkStarts, LAKE_COUNT_CONCURRENCY, async i => {
      const chunk = scopes.slice(i, i + LAKE_COUNT_CHUNK);
      const exclusions = { deletedAt: null, archivedAt: null, status: { $ne: 'pending' } as const };
      const branches = chunk.map(scope => {
        const prefixOnlyFilter = buildDataLakePrefixOnlyMembershipFilter(scope);
        return {
          scope,
          metaFilter: { 'tags.name': scope.datalakeTag, ...exclusions },
          prefixOnlyFilter: prefixOnlyFilter ? { ...prefixOnlyFilter, ...exclusions } : null,
        };
      });
      // Synthetic branch keys, same reason as countDataLakeFilesByMembership: a facet field name
      // may not contain '.' or start with '$', and datalakeTag is a user-derived string.
      const orFilters = branches.flatMap(branch =>
        branch.prefixOnlyFilter ? [branch.metaFilter, branch.prefixOnlyFilter] : [branch.metaFilter]
      );
      const [row] = await this.fabFileModel.aggregate<Record<string, { n: number }[]>>([
        { $match: { $or: orFilters } },
        {
          $facet: Object.fromEntries(
            branches.flatMap((branch, j) => [
              [`m${j}`, [{ $match: branch.metaFilter }, { $count: 'n' }]],
              ...(branch.prefixOnlyFilter ? [[`p${j}`, [{ $match: branch.prefixOnlyFilter }, { $count: 'n' }]]] : []),
            ])
          ),
        },
      ]);
      branches.forEach((branch, j) => {
        counts[branch.scope.datalakeTag] = {
          metaCount: row?.[`m${j}`]?.[0]?.n ?? 0,
          prefixOnlyCount: branch.prefixOnlyFilter ? (row?.[`p${j}`]?.[0]?.n ?? 0) : 0,
        };
      });
    });
    return counts;
  }

  /**
   * DISTINCT live files across every scope - the honest "all my lakes" figure, where the per-lake
   * counts above deliberately count a file once per lake it belongs to. So those can sum to MORE
   * than this, which is dedupe rather than disagreement; what they can no longer do is describe a
   * different POPULATION than the total shown above them.
   *
   * One `countDocuments`, no chunking: unlike `countDataLakeUniqueFilesByPrefix` there is no
   * per-lake `$facet` branch to repeat an O(lakes) filter into, so the query document stays
   * linear in the scope count. Each arm is a rooted `$or` member, the shape the planner bounds
   * per arm against the `tags.name` index.
   */
  async countDistinctDataLakeFilesByMembership(scopes: DataLakeMembershipScope[]): Promise<number> {
    if (scopes.length === 0) return 0;
    return this.fabFileModel.countDocuments({
      $or: scopes.map(scope => buildDataLakeMembershipFilter(scope)),
      deletedAt: null,
      archivedAt: null,
      status: { $ne: 'pending' },
    });
  }

  // The delete/restore pair below is stamp-keyed. Phase-1 delete passes `at` to write one shared
  // stamp across every row it flips, records that value on the lake, and restore passes it back as
  // `stampedAt` to reverse exactly that batch. Equality, not a range: a lower bound would also match
  // a file the creator deleted DURING the deleted window (the per-file delete routes stamp
  // `deletedAt` too), and those deletions are the creator's to keep, not the teardown's to reverse.
  // Omitting `stampedAt` matches every stamped row, which is the pre-mark behavior and the fallback
  // for a lake torn down before the mark existed.
  //
  // The archive axis is stamped the same way (`at`, from `IDataLake.filesArchivedAt`), because
  // restore now also clears `archivedAt` (an archive->delete->restore must not leave files
  // archived-and-invisible) - so equality-bounding that clear against the stamp is what stops it
  // from freeing a prefix-sharing sibling's independently-archived files, the same way the delete
  // axis avoids reviving a file the creator deleted on their own. `unarchiveByDataLakeTag` and
  // `findArchivedByDataLakeTag` bound themselves the same way, over the WHOLE membership filter -
  // a meta-tag match is not exempt: `addFileToLake` lets one file carry more than one lake's
  // meta-tag with no exclusivity check, so a meta-tagged row can just as easily belong to a
  // co-owning lake's own archive as a prefix-tagged row can belong to a sibling's.

  async archiveByDataLakeTag(scope: DataLakeMembershipScope, at: Date = new Date()): Promise<number> {
    const result = await this.fabFileModel.updateMany(
      { ...buildDataLakeMembershipFilter(scope), deletedAt: null, archivedAt: null },
      { $set: { archivedAt: at } }
    );
    return result.modifiedCount;
  }

  async unarchiveByDataLakeTag(scope: DataLakeMembershipScope, stampedAt?: Date): Promise<number> {
    const result = await this.fabFileModel.updateMany(
      { ...buildDataLakeMembershipFilter(scope), deletedAt: null, archivedAt: stampedAt ?? { $ne: null } },
      { $set: { archivedAt: null } }
    );
    return result.modifiedCount;
  }

  // `stampedAt` narrows the dedup read the same way it narrows the reversal above - omitting it
  // (a lake with no recorded stamp) matches every archived row, same as before this parameter
  // existed. Without this, the dedup pass could read a co-owning or sibling lake's own archived
  // member and, if it happens to share a contentHash with one of THIS lake's live files,
  // soft-delete that other lake's row as a "duplicate" it never owned.
  async findArchivedByDataLakeTag(scope: DataLakeMembershipScope, stampedAt?: Date): Promise<IFabFileDocument[]> {
    const result = await this.fabFileModel.find({
      ...buildDataLakeMembershipFilter(scope),
      deletedAt: null,
      archivedAt: stampedAt ?? { $ne: null },
    });
    return result.map(d => d.toJSON());
  }

  // Unbounded existence probe, deliberately with no `stampedAt` param unlike
  // findArchivedByDataLakeTag above - its one caller (archiveDataLake's hasUnstampedArchive
  // guard) needs to know whether ANY member is already archived, stamped or not, to decide
  // whether claiming a fresh stamp would strand a pre-existing one; scoping it by a stamp that
  // does not exist yet would defeat the check.
  //
  // EXCLUSIVE to this lake's own meta-tag: a row also carrying another lake's meta-tag is that
  // lake's under that lake's own stamp, not this lake's orphan (addFileToLake has no exclusivity
  // check, so one file can carry more than one lake's tag). Counting it here would make this
  // lake skip claiming its own stamp, stay permanently unstamped, and fall back to the pre-fix
  // unbounded restore on every one of its OWN future unarchive calls - freeing the co-owner's
  // legitimately-archived row. Says nothing about a prefix-ARM collision, which carries no lake
  // attribution at all and remains a known, accepted limitation (#1729).
  async hasArchivedMemberExclusiveToDataLakeTag(scope: DataLakeMembershipScope): Promise<boolean> {
    return (
      (await this.fabFileModel.exists({
        ...buildDataLakeMembershipFilter(scope),
        ...buildNoOtherLakeMetaTagFilter(scope.datalakeTag),
        deletedAt: null,
        archivedAt: { $ne: null },
      })) != null
    );
  }

  async findDeletedByDataLakeTag(scope: DataLakeMembershipScope, stampedAt?: Date): Promise<IFabFileDocument[]> {
    // `includeDeleted` is load-bearing for BOTH forms, not just tidiness: the soft-delete plugin's
    // find hook does `this.where({ deletedAt: null })`, which REPLACES the condition on that key, so
    // without the option this query silently returns nothing.
    const result = await this.fabFileModel
      .find({ ...buildDataLakeMembershipFilter(scope), deletedAt: stampedAt ?? { $ne: null } })
      .setOptions({ includeDeleted: true });
    return result.map(d => d.toJSON());
  }

  async undeleteByDataLakeTag(
    scope: DataLakeMembershipScope,
    excludeIds: string[] = [],
    stampedAt?: Date,
    archiveStampToClear?: Date
  ): Promise<DataLakeSweptFile[]> {
    const base: Record<string, unknown> = {
      ...buildDataLakeMembershipFilter(scope),
      deletedAt: stampedAt ?? { $ne: null },
    };
    if (excludeIds.length > 0) base._id = { $nin: excludeIds };

    // Enumerate, then flip each row under its own conditional write, and report the rows that
    // actually moved. A single updateMany is cheaper but reports one aggregate count, and the
    // restore door mints a durable per-file membership fact from this - two restores re-entering
    // the 'restoring' state concurrently would otherwise both claim to have revived every row.
    // includeDeleted: the soft-delete plugin's pre('find') hook otherwise ANDs `deletedAt: null`
    // onto the filter, which contradicts the stamp bound and matches nothing.
    // userId and charged bytes are carried through so the caller can re-charge each file's own owner.
    const candidates = await this.fabFileModel
      .find(base, null, { includeDeleted: true })
      .select('_id userId organizationId fileSize storageChargedAt status createdAt');
    const restored: DataLakeSweptFile[] = [];
    for (const candidate of candidates) {
      // An aggregation-pipeline $set so one atomic write covers both fields: a row stamped by THIS
      // lake's own archive gets both cleared, any other value (a different lake's stamp, or none)
      // only un-deletes and keeps its archive marker - the equality bound that stops this freeing
      // a prefix-sharing sibling's independently-archived files.
      const result = await this.fabFileModel.updateOne(
        { ...base, _id: candidate._id },
        [
          {
            $set: {
              deletedAt: null,
              ...(archiveStampToClear
                ? { archivedAt: { $cond: [{ $eq: ['$archivedAt', archiveStampToClear] }, null, '$archivedAt'] } }
                : {}),
            },
          },
        ],
        { updatePipeline: true }
      );
      if (result.modifiedCount === 1) {
        restored.push(toSweptFile(candidate));
      }
    }
    return restored;
  }

  async softDeleteByDataLakeTag(
    scope: DataLakeMembershipScope,
    teardown: DataLakeTeardownScope,
    at: Date = new Date()
  ): Promise<DataLakeSweptFile[]> {
    const docs = await this.fabFileModel.find(
      { ...buildDataLakeTeardownFilter(scope, teardown), deletedAt: null },
      { _id: 1, userId: 1, organizationId: 1, fileSize: 1, storageChargedAt: 1, status: 1, createdAt: 1 }
    );
    if (docs.length === 0) return [];
    // Per-row conditional write, not a bulk updateMany + read-back-by-stamp-equality: a bulk write
    // can't say which caller's write actually landed, and reading back "every row now carrying this
    // stamp" answers a DIFFERENT question - "who else shares it" - not "did THIS call flip it".
    // Those used to be the same answer because the only consumer was a membership-audit log, where
    // two overlapping sweeps sharing a stamp both reporting the full set was harmless (a duplicate
    // `removed` row). It stopped being harmless the moment a second consumer - the owner's storage
    // debit - started reading the same return value: two concurrent deletes on one lake (a
    // double-click, a retried request) legitimately share a stamp via claimFilesDeletedAt's
    // set-if-unset read-back, and the bulk form let both compute and apply the same debit. Mirrors
    // undeleteByDataLakeTag's own per-row modifiedCount gate for the identical reason.
    const flipped: DataLakeSweptFile[] = [];
    for (const doc of docs) {
      // Membership can change after enumeration; only the final write may decide to delete.
      const result = await this.fabFileModel.updateOne(
        { $and: [buildDataLakeTeardownFilter(scope, teardown), { _id: doc._id, deletedAt: null }] },
        { $set: { deletedAt: at } }
      );
      if (result.modifiedCount === 1) {
        flipped.push(toSweptFile(doc));
      }
    }
    return flipped;
  }

  async hardDeleteByIds(fabFileIds: string[]): Promise<string[]> {
    if (fabFileIds.length === 0) return [];
    // Blocked files are legal-hold evidence (18 U.S.C. section 2258A). Pre-check catches the
    // common case. The deleteMany filter below is the safety net for the narrow window where
    // a concurrent scan transitions a file to 'blocked' between the two calls.
    const blocked = await this.fabFileModel
      .find({ _id: { $in: fabFileIds }, moderationStatus: 'blocked' }, { _id: 1 })
      .setOptions({ includeDeleted: true })
      .lean();
    if (blocked.length > 0) {
      const ids = blocked.map(d => String(d._id)).join(', ');
      throw new LegalHoldError(`Cannot hard-delete FabFiles with moderationStatus 'blocked' (legal hold): ${ids}`);
    }
    // hardDelete bypasses the soft-delete plugin's deleteMany override (phase-2 purge).
    // The moderationStatus guard here is the belt to the pre-check's suspenders.
    await this.fabFileModel.deleteMany({ _id: { $in: fabFileIds }, moderationStatus: { $ne: 'blocked' } }, {
      hardDelete: true,
    } as Record<string, unknown>);
    return fabFileIds;
  }

  async hardDeleteWithChunks(
    fabFileId: string,
    chunkBatchSize = 1000,
    beforeBatch?: () => Promise<void>
  ): Promise<void> {
    if (!Number.isInteger(chunkBatchSize) || chunkBatchSize < 1 || chunkBatchSize > 1000) {
      throw new Error('Cleanup chunk batch size must be between 1 and 1000');
    }
    // Guard before the chunk deletion loop: a blocked file with >1000 chunks would otherwise
    // lose its first chunk batches before hardDeleteOneById fires the legal-hold check inside
    // the final transaction. Checking here is a belt-and-suspenders measure -- the atomic check
    // inside hardDeleteOneById still applies -- but it prevents partial chunk destruction.
    const candidate = await this.fabFileModel
      .findOne({ _id: fabFileId }, { moderationStatus: 1 })
      .setOptions({ includeDeleted: true })
      .lean();
    if (candidate?.moderationStatus === 'blocked') {
      throw new LegalHoldError(`Cannot hard-delete FabFile ${fabFileId}: moderationStatus is 'blocked' (legal hold)`);
    }
    for (;;) {
      await beforeBatch?.();
      const chunks = await FabFileChunk.find({ fabFileId }, { _id: 1 })
        .limit(chunkBatchSize + 1)
        .lean();
      const ids = chunks.slice(0, chunkBatchSize).map(chunk => chunk._id);
      const removeBatch = () => FabFileChunk.deleteMany({ fabFileId, _id: { $in: ids } });
      if (chunks.length > chunkBatchSize) {
        // Keep the row as a retry locator while earlier chunk batches make partial progress.
        await removeBatch();
        continue;
      }
      const completed = await withTransaction(async () => {
        await beforeBatch?.();
        // Include chunks committed between the candidate read and transaction start.
        const finalChunks = await FabFileChunk.find({ fabFileId }, { _id: 1 })
          .limit(chunkBatchSize + 1)
          .lean();
        if (finalChunks.length > chunkBatchSize) return false;
        await this.hardDeleteOneById(fabFileId);
        await FabFileChunk.deleteMany({ fabFileId, _id: { $in: finalChunks.map(chunk => chunk._id) } });
        return true;
      });
      if (completed) return;
    }
  }

  async hardDeleteOneById(fabFileId: string): Promise<boolean> {
    // Blocked files are legal-hold evidence (18 U.S.C. section 2258A). The moderationStatus guard
    // is folded into findOneAndDelete atomically so a concurrent scan that transitions the file
    // from 'pending' -> 'blocked' between a pre-check and the delete cannot slip through.
    const doc = await this.fabFileModel
      .findOneAndDelete({ _id: fabFileId, moderationStatus: { $ne: 'blocked' } }, { hardDelete: true } as Record<
        string,
        unknown
      >)
      .setOptions({ includeDeleted: true });
    if (!doc) {
      // Null means either the file does not exist or it is blocked. Check which.
      const existing = await this.fabFileModel
        .findOne({ _id: fabFileId }, { moderationStatus: 1 })
        .setOptions({ includeDeleted: true })
        .lean();
      if (existing?.moderationStatus === 'blocked') {
        throw new LegalHoldError(`Cannot hard-delete FabFile ${fabFileId}: moderationStatus is 'blocked' (legal hold)`);
      }
      return false;
    }
    return true;
  }

  async hardDeleteByDataLakeTag(scope: DataLakeMembershipScope): Promise<string[]> {
    // Include soft-deleted files: the phase-2 sweep must purge every member.
    const docs = await this.fabFileModel
      .find(buildDataLakeMembershipFilter(scope), { _id: 1 })
      .setOptions({ includeDeleted: true });
    return this.hardDeleteByIds(docs.map(d => d.id));
  }

  async findIdsByDataLakeTag(scope: DataLakeMembershipScope): Promise<string[]> {
    const docs = await this.fabFileModel
      .find(buildDataLakeMembershipFilter(scope), { _id: 1 })
      .setOptions({ includeDeleted: true });
    return docs.map(d => d.id);
  }

  async findTeardownIdsByDataLakeTag(
    scope: DataLakeMembershipScope,
    teardown: DataLakeTeardownScope
  ): Promise<string[]> {
    const docs = await this.fabFileModel
      .find({ ...buildDataLakeTeardownFilter(scope, teardown), deletedAt: { $ne: null } }, { _id: 1 })
      .setOptions({ includeDeleted: true });
    return docs.map(d => d.id);
  }

  async findLiveDataLakeMembersNotOwnedBy(scope: DataLakeMembershipScope, ownerUserId: string, limit: number) {
    const filter = buildDataLakeMembershipQuery(scope, { deletedAt: null, userId: { $ne: ownerUserId } });
    const [total, docs] = await Promise.all([
      this.fabFileModel.countDocuments(filter),
      this.fabFileModel.find(filter, { fileName: 1, userId: 1 }).sort({ _id: 1 }).limit(limit).lean(),
    ]);
    return {
      total,
      files: docs.map(d => ({ id: String(d._id), fileName: d.fileName ?? '', userId: String(d.userId) })),
    };
  }

  async stampDataLakeTagOnPrefixOnlyMembers(scope: DataLakeMembershipScope, strength: number): Promise<number> {
    const prefixOnly = buildDataLakePrefixOnlyMembershipFilter(scope);
    if (!prefixOnly) return 0;
    const result = await this.fabFileModel
      .updateMany(prefixOnly, { $addToSet: { tags: { name: scope.datalakeTag, strength } } })
      .setOptions({ includeDeleted: true, runValidators: true });
    return result.modifiedCount;
  }

  async findLiveMembersByDataLakeTag(scope: DataLakeMembershipScope): Promise<DataLakeLiveMember[]> {
    // `deletedAt: null` asserted explicitly rather than left to the soft-delete plugin's find hook,
    // matching softDeleteByDataLakeTag: a soft delete leaves the lake tags in place, so a tombstone
    // keeps matching the membership filter and would otherwise read as a current member.
    const docs = await this.fabFileModel.find(
      { ...buildDataLakeMembershipFilter(scope), deletedAt: null },
      { _id: 1, createdAt: 1 }
    );
    return docs.map(d => ({ id: d._id.toString(), createdAt: d.createdAt }));
  }

  async findStorageKeysByIds(fabFileIds: string[]) {
    if (fabFileIds.length === 0) return [];
    // includeDeleted is the whole point: every caller's ids are soft-deleted rows (see the interface).
    const docs = await this.fabFileModel
      .find(
        { _id: { $in: convertIds(fabFileIds) } },
        { filePath: 1, 'versions.filePath': 1, moderationStatus: 1, blockReason: 1 }
      )
      .setOptions({ includeDeleted: true })
      .lean();
    return docs.map(d => ({
      id: d._id.toString(),
      filePath: d.filePath ?? undefined,
      versions: (d.versions ?? []).map(v => ({ filePath: v.filePath })),
      moderationStatus: d.moderationStatus ?? undefined,
      blockReason: d.blockReason ?? undefined,
    }));
  }

  async updateTagsByUserId(userId: string, tag: string, newTag: string): Promise<number> {
    if (!tag || !newTag) return 0;
    assertTagRenameLength(newTag);
    // Anchored and escaped for the same reason as removeTagByUserId: unanchored, renaming `q1`
    // also rewrote `q1-draft`.
    const nameRegex = new RegExp(`^${escapeRegex(tag)}$`, 'i');
    // `$[elem]` and not `$`: the first-positional operator updates only the FIRST matching element
    // per document, so a file carrying the name twice kept one stale copy.
    // No deletedAt conjunct - see removeTagByUserId; an undelete must not revive the old name.
    const result = await this.fabFileModel
      .updateMany(
        {
          userId,
          'tags.name': nameRegex,
        },
        {
          $set: {
            'tags.$[elem].name': newTag,
          },
        },
        { arrayFilters: [{ 'elem.name': nameRegex }] }
      )
      .setOptions({ includeDeleted: true });
    // Renamed rather than cleared: unlike a delete, the tag still exists under its new name, so
    // the file's primary label should follow it.
    await this.fabFileModel
      .updateMany({ userId, primaryTag: nameRegex }, { $set: { primaryTag: newTag } })
      .setOptions({ includeDeleted: true });
    return result.modifiedCount;
  }

  async dedupeTagByUserId(userId: string, name: string): Promise<number> {
    if (!name) return 0;
    const folded = name.toLowerCase();
    // An aggregation-pipeline update, which is NOT the read-modify-write that pullTagsByFabFileId
    // rejects: the array is rebuilt from the document's own value server-side inside one atomic
    // per-document write, so there is no snapshot round trip for a concurrent writer to lose.
    // Same mechanism as StockPortfolioRepository.executeBuy.
    //
    // `$ifNull` guards throughout: `tags` is declared as [Object] with no sub-schema, and legacy
    // rows carry elements with a missing or non-string `name` - six other call sites defend the
    // same shape. Without the guard one bad element decides the whole user's dedupe.
    const isMatch = (expr: unknown) => ({ $eq: [{ $toLower: { $ifNull: [expr, ''] } }, folded] });
    const result = await this.fabFileModel
      .updateMany(
        {
          userId,
          // Index-eligible prefilter first, then the $expr narrows to documents that genuinely carry
          // the name more than once, so the write set stays small.
          'tags.name': new RegExp(`^${escapeRegex(name)}$`, 'i'),
          $expr: {
            $gt: [
              {
                $size: {
                  $filter: {
                    input: { $ifNull: ['$tags', []] },
                    as: 't',
                    cond: isMatch('$$t.name'),
                  },
                },
              },
              1,
            ],
          },
        },
        [
          {
            $set: {
              tags: {
                $reduce: {
                  input: { $ifNull: ['$tags', []] },
                  initialValue: [],
                  in: {
                    $cond: {
                      if: isMatch('$$this.name'),
                      // Keep the FIRST match, normalized to the passed casing, and drop later ones.
                      // $mergeObjects rather than a rebuilt {name, strength} so `strength` and any
                      // field this schema does not declare survive.
                      then: {
                        $cond: {
                          if: {
                            $anyElementTrue: {
                              $map: { input: '$$value', as: 'kept', in: isMatch('$$kept.name') },
                            },
                          },
                          then: '$$value',
                          else: { $concatArrays: ['$$value', [{ $mergeObjects: ['$$this', { name }] }]] },
                        },
                      },
                      else: { $concatArrays: ['$$value', ['$$this']] },
                    },
                  },
                },
              },
            },
          },
        ],
        { updatePipeline: true }
      )
      // Must reach the same tombstones updateTagsByUserId renamed, or they keep both copies.
      .setOptions({ includeDeleted: true });
    return result.modifiedCount;
  }

  async pushTagsByFabFileId(fabFileId: string, tagNames: string[], strength = 0): Promise<number> {
    // Skip the round trip: the batch caller hits this whenever a file has nothing to add.
    if (tagNames.length === 0) return 0;
    // Each filter below is evaluated against the STORED document, not against the other ops, so
    // a name repeated within one call would otherwise pass its filter twice and insert twice.
    const names = [...new Set(tagNames)];
    // One filtered $push per name, the atomic counterpart to the $pull above. Not $addToSet:
    // it dedupes on whole-element equality, so { name: 'x', strength: 1 } would land alongside
    // an existing { name: 'x', strength: 0 }. Not a single $each push either - that has no
    // per-element guard, so one already-present name either poisons the batch or duplicates.
    const result = await this.fabFileModel.bulkWrite(
      names.map(name => ({
        updateOne: {
          // Exact names, mirroring the $pull above and the read path, which matches a tag by
          // exact `$in`. A case-insensitive guard here would be actively wrong: a file carrying
          // some other casing of a data-lake meta-tag is NOT a member of that lake, so the
          // canonical tag has to be insertable alongside it.
          filter: { _id: fabFileId, 'tags.name': { $ne: name } },
          update: { $push: { tags: { name, strength } } },
        },
      }))
    );
    return result.modifiedCount;
  }

  async pushTagReturningPriorState(
    fabFileId: string,
    tagName: string,
    strength = 0
  ): Promise<Pick<IFabFileDocument, 'userId' | 'tags'> | null> {
    if (!tagName) return null;
    // Same filtered-push semantics and exact-name matching as pushTagsByFabFileId (read its note
    // on why case-insensitivity here would be wrong), but returning the PRE-IMAGE instead of a
    // count. The count only says the name was absent; a caller deciding whether the file was
    // already a data lake member through some OTHER signal needs the document the winning write
    // saw, and reading it separately would race with a concurrent writer.
    const prior = await this.fabFileModel.findOneAndUpdate(
      { _id: fabFileId, 'tags.name': { $ne: tagName } },
      { $push: { tags: { name: tagName, strength } } },
      { returnDocument: 'before', projection: 'userId tags' }
    );
    return prior ? prior.toJSON() : null;
  }

  async setOwnerOrganizationIfUnchanged(
    fabFileId: string,
    expected: Pick<IFabFileDocument, 'organizationId' | 'fileSize' | 'storageChargedAt' | 'status' | 'tags'>,
    nextOrganizationId: string | undefined
  ): Promise<boolean> {
    // `null` matches a missing field; status alone also accepts missing, since a hydrated read fills
    // in the schema's 'pending' default for a legacy row. Tombstones are excluded (already refunded).
    // The owner derives from the tags, so the stored tag-name set must still equal the read, or a
    // removal could unstamp a file a concurrent join just put in another lake of the same org.
    const tagNames = [
      ...new Set(
        (expected.tags ?? []).map(tag => tag?.name).filter((name): name is string => typeof name === 'string')
      ),
    ];
    const result = await this.fabFileModel.updateOne(
      {
        _id: fabFileId,
        ...(expected.organizationId ? { organizationId: expected.organizationId } : PERSONAL_STORAGE_FILTER),
        fileSize: expected.fileSize ?? null,
        storageChargedAt: expected.storageChargedAt ?? null,
        status: expected.status === 'pending' ? { $in: ['pending', null] } : (expected.status ?? null),
        // `$all: []` matches nothing, so an untagged read relies on the $not arm alone.
        ...(tagNames.length ? { 'tags.name': { $all: tagNames } } : {}),
        tags: { $not: { $elemMatch: { name: { $type: 'string', $nin: tagNames } } } },
      },
      nextOrganizationId ? { $set: { organizationId: nextOrganizationId } } : { $unset: { organizationId: '' } }
    );
    return result.modifiedCount > 0;
  }

  async pullTagsByFabFileId(fabFileId: string, tagNames: string[]): Promise<number> {
    // The schema has timestamps, so an empty $in would still rewrite updatedAt and report a
    // modification for a write that removes nothing.
    if (tagNames.length === 0) return 0;
    // Atomic $pull by exact tag names: removes only the matching elements, so concurrent
    // removals of different tags on the same file can't clobber each other. Idempotent -
    // absent names are a no-op. Exact names only, deliberately: a prefix pattern here would
    // mean building a regex from a user-chosen prefix, and an empty one matches every tag.
    //
    // The `tags.name` conjunct is what makes the returned count mean "a tag was removed": the
    // schema has timestamps, so without it an unmatched $pull still rewrites updatedAt and
    // reports modifiedCount 1. Callers that mint a durable fact from a removal (the lake
    // membership audit trail) read this count to tell a real removal from the losing half of
    // two concurrent removals, so an unmatched pull has to report 0.
    //
    // includeDeleted on both writes: pushTagsByFabFileId's bulkWrite reaches tombstones, so a removal
    // that skipped them would let an undelete bring back a tag the user removed.
    const result = await this.fabFileModel
      .updateOne({ _id: fabFileId, 'tags.name': { $in: tagNames } }, { $pull: { tags: { name: { $in: tagNames } } } })
      .setOptions({ includeDeleted: true });
    // A primaryTag naming a tag the file no longer carries later fails the data-lake write
    // gate on PUT /api/files/[id], which round-trips the stale value. Separate filtered write
    // because a plain update can't clear a field conditionally on its own value; it is a
    // no-op unless primaryTag actually went.
    // Deliberately NOT folded into the $pull above: an aggregation-pipeline update could do both
    // in one write, but only by rewriting the whole tags array, which loses the element-level
    // concurrency $pull buys. The cost of two writes is that a crash between them leaves a
    // primaryTag pointing at a removed tag, which the gate above then rejects until it is set
    // again. A stale label that blocks one edit beats a lost concurrent removal.
    //
    // Best-effort: the $pull above has already committed by this point, so letting this reject
    // propagate would throw out of a membership removal that in fact happened - every caller
    // (removeFileFromLake, the corpus-action merge door) has no compensating action for a
    // "removal partially failed" state, only for "removal did not happen." A stale primaryTag
    // is self-correcting the next time the file's tags are written through setDataLakeFileTags.
    try {
      await this.fabFileModel
        .updateOne({ _id: fabFileId, primaryTag: { $in: tagNames } }, { $unset: { primaryTag: '' } })
        .setOptions({ includeDeleted: true });
    } catch {
      // swallowed - see the best-effort note above.
    }
    return result.modifiedCount;
  }

  async setLakeSupersession(fabFileId: string, entry: LakeSupersession): Promise<boolean> {
    // UPDATE-then-INSERT, never pull-then-push. Both orderings need two writes - the array has no
    // upsert-an-element op - but they fail differently, and only one of them fails safe:
    //
    //   pull-then-push leaves the file UNRULED between the two, so a concurrent re-rule of the
    //   same lake can have its own push refused by the `$ne` guard and report failure for a file
    //   that exists, having already destroyed the ruling that was there.
    //
    //   this ordering never removes anything. The positional `$set` replaces an existing ruling
    //   in one atomic write; the `$push` only runs when there was none, and its `$ne` filter is
    //   what keeps two racing first-rulings from stacking two entries. A loser of that race
    //   simply re-reads on the second pass and takes the `$set` path.
    //
    // Both ops are filtered on the lake id, so a ruling in a DIFFERENT lake is never touched.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const replaced = await this.fabFileModel.updateOne(
        { _id: fabFileId, 'supersededInLakes.dataLakeId': entry.dataLakeId },
        { $set: { 'supersededInLakes.$': entry } }
      );
      if (replaced.matchedCount > 0) return true;

      const inserted = await this.fabFileModel.updateOne(
        { _id: fabFileId, 'supersededInLakes.dataLakeId': { $ne: entry.dataLakeId } },
        { $push: { supersededInLakes: entry } }
      );
      if (inserted.matchedCount > 0) return true;
      // Neither matched: either the file is gone, or a concurrent writer inserted this lake's
      // entry between the two filters. One more pass distinguishes them - the `$set` above now
      // matches if it was the race.
    }
    return false;
  }

  async clearLakeSupersession(fabFileId: string, dataLakeId: string): Promise<boolean> {
    // The lake term is in the FILTER, and `matchedCount` is what the answer reads - not
    // `modifiedCount`. The schema has timestamps, so a `$pull` that removes nothing still rewrites
    // `updatedAt` and reports a modification: keyed on `_id` alone this returned true for every
    // call, including "clear a ruling that was never made". Same trap as `pullTagsByFabFileId`'s
    // empty-`$in` guard next door.
    const result = await this.fabFileModel.updateOne(
      { _id: fabFileId, 'supersededInLakes.dataLakeId': dataLakeId },
      { $pull: { supersededInLakes: { dataLakeId } } }
    );
    return result.matchedCount > 0;
  }

  async getLakeSupersessionWinner(fabFileId: string, dataLakeId: string): Promise<string | null> {
    // supersededInLakes is select:false - a plain findById would no longer see it, and the
    // write-time cycle walk (applyCorpusAction.wouldCloseSupersessionCycle) is the one internal
    // caller that needs it outside the collapse's own search. `+supersededInLakes`, the same
    // explicit opt-in executeSearch uses, is what actually overrides the schema default here - an
    // object-style inclusion projection on a sub-path does not.
    const doc = await this.fabFileModel.findById(fabFileId).select('+supersededInLakes').lean();
    return doc?.supersededInLakes?.find(r => r.dataLakeId === dataLakeId)?.supersededByFabFileId ?? null;
  }

  async listLakeSupersededIds(fabFileIds: string[], dataLakeId: string): Promise<string[]> {
    if (fabFileIds.length === 0) return [];
    const docs = await this.fabFileModel
      .find({
        _id: { $in: usableObjectIds(fabFileIds, 'FabFileModel.listLakeSupersededIds') },
        'supersededInLakes.dataLakeId': dataLakeId,
      })
      .select('_id')
      .lean();
    return docs.map(doc => String(doc._id));
  }
}

// Non-destructive AI-edit history for binary Office documents. `_id: false` keeps entries
// as plain sub-objects (they are addressed by `version`, not ObjectId).
/** See IFabFile.supersededInLakes. `_id: false` - the lake id is the key and nothing references a row. */
const LakeSupersessionSchema = new Schema(
  {
    dataLakeId: { type: String, required: true },
    supersededByFabFileId: { type: String, required: true },
    decidedByUserId: { type: String, required: true },
    decidedAt: { type: Date, required: true },
  },
  { _id: false }
);

const FabFileVersionSchema = new Schema<IFabFileVersion>(
  {
    version: { type: Number, required: true },
    filePath: { type: String, required: true },
    fileSize: { type: Number },
    mimeType: { type: String },
    createdAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

// One entry per completion-notification channel that has claimed this file (#2027 introduced it
// for 'slack'). `_id: false` for the same reason as FabFileVersionSchema above - entries are
// addressed by `channel`, not by their own ObjectId.
const DispatchedNotificationSchema = new Schema<{ channel: string; at: Date }>(
  {
    channel: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false }
);

const FabFileSchema = new Schema<IFabFileDocument, IFabFileModel>(
  {
    userId: { type: String, required: true },
    // Owning org (see IFabFile.organizationId); absent = personal, owned by userId.
    organizationId: { type: String },
    fileName: { type: String, required: true },
    fileSize: { type: Number },
    // Extracted TEXT length, not bytes; see IFabFile. Absent until something extracts the file.
    extractedCharCount: { type: Number, required: false },
    filePath: { type: String },
    mimeType: { type: String },
    type: { type: String, enum: Object.values(KnowledgeType), required: true },

    chunkCount: { type: Number, default: 0 },
    vectorizedChunkCount: { type: Number, default: 0 },
    // Sum of the file's chunks' charLength; nulled on content rewrite. See IFabFile.chunkedCharCount.
    chunkedCharCount: { type: Number, required: false },
    // Lake-health (#1666) per-file rollups. Deliberately NOT `default: 0` - absent must read as
    // UNMEASURED (backfill has not reached this file), distinct from a measured 0. See IFabFile.
    maxChunkCharLength: { type: Number, required: false },
    embeddedChunkCount: { type: Number, required: false },
    embeddedCharCount: { type: Number, required: false },

    isChunking: { type: Boolean, default: false },
    // When isChunking was last set true - always worker pickup, the only writer. Lets the
    // rescue sweep recover a claim stranded by a hard worker crash (OOM/timeout/deploy) that never
    // ran the finally - see buildFabFileChunkScanFilter's stale-claim arm.
    chunkClaimedAt: { type: Date, default: null },
    // Written by confirmChunkClaim on every matched call - see IFabFileRepository.confirmChunkClaim
    // for why this field exists at all: it exists ONLY so that write is never a byte-for-byte
    // no-op. Purely diagnostic otherwise; nothing reads it.
    chunkClaimConfirmedAt: { type: Date, default: null },
    chunked: { type: Boolean, default: false },
    // Chunk policy at file-owner altitude (#1662). chunkedPassageTokenTarget: the effective target
    // (post model-window clamp) the current chunks were built with, so a later lake-membership
    // change can check a lake's requirement without re-chunking. chunkPolicyConflict: the cross-lake
    // conflict report (Mixed, like sourceMetadata; null when no conflict). A report, not a failure -
    // the file stays chunked at its owner-altitude policy.
    chunkedPassageTokenTarget: { type: Number, required: false },
    chunkPolicyConflict: { type: Schema.Types.Mixed, required: false, default: null },
    // Stamped by resetChunkStateByIds in the same write that clears the rollups, so the state a
    // rebuild creates is never unmarked (#1939). See IFabFile.chunkRebuildRequestedAt.
    chunkRebuildRequestedAt: { type: Date, default: null },
    isVectorizing: { type: Boolean, default: false },
    vectorized: { type: Boolean, default: false },
    embeddingModel: { type: String, required: false },
    chunkEmbeddingModelStampedAt: { type: Date, required: false },
    vectorizeEnqueueFailedAt: { type: Date, required: false, default: null },
    vectorsPendingSince: { type: Date, required: false, default: null },
    vectorizeRepairAttempts: { type: Number, required: false, default: 0 },
    vectorizeRepairAttemptedAt: { type: Date, required: false, default: null },
    vectorizeFailureCause: { type: String, enum: [...VECTORIZE_FAILURE_CAUSES, null], required: false, default: null },

    system: { type: Boolean, default: false },
    systemPriority: { type: Number, default: 999 },
    tags: { type: [Object], default: [] },
    primaryTag: { type: String, required: false },
    status: {
      type: String,
      enum: ['pending', 'complete'] as const,
      default: 'pending',
    },
    moderationStatus: {
      type: String,
      enum: ['pending', 'scanning', 'clean', 'blocked'] as const,
      default: 'pending',
    },
    // Set only when moderationStatus === 'blocked'. Distinguishes a
    // confirmed-explicit match from a format the scanner structurally couldn't process
    // (e.g. 'unsupported_format'), so ops can tell the two apart without CloudWatch.
    blockReason: { type: String, required: false },
    // Stamped when a moderation scan claim flips this row pending -> scanning, so the rescue sweep
    // can reclaim a crashed 'scanning' row by CLAIM age. updatedAt is unusable for that: timestamps
    // bumps it on any write, so an unrelated edit would reset the staleness clock. Only meaningful
    // while moderationStatus === 'scanning'.
    moderationClaimedAt: { type: Date, required: false },
    // ETag of the object version the moderation verdict covers - see IFabFile.moderationETag.
    moderationETag: { type: String, required: false },
    moderationRevision: { type: Number, required: false },
    // See IFabFile.clientUpload and packages/server-utils/src/s3/uploadSizeGate.ts.
    clientUpload: { type: Boolean, required: false },
    apiKeyId: { type: String, required: false },
    uploadRejectedAt: { type: Date, required: false },
    // Failed-attempt bookkeeping for the rescue sweep's fairness ordering and backoff - see
    // IFabFile.moderationAttempts / .moderationLastAttemptAt. Left unset (not defaulted to 0) so
    // "never failed" sorts ahead of any attempted row without a backfill.
    moderationAttempts: { type: Number, required: false },
    moderationLastAttemptAt: { type: Date, required: false },
    // See IFabFile.storageChargedAt and packages/server-utils/src/s3/storageCharge.ts.
    storageChargedAt: { type: Date, required: false },
    // Server-stamped only; claimStorageCharge never charges an exempt row (see IFabFile.storageExempt).
    storageExempt: { type: Boolean, required: false },
    error: { type: String, required: false },
    presignedUrl: { type: String },
    fileUrl: { type: String },
    fileUrlExpireAt: { type: Date },
    sessionId: { type: String, required: false },
    notes: { type: String, default: '' },
    // The owner's note and the two pipeline markers are separate fields on purpose (#2016) - see
    // IFabFile.notes. The enum is enforced on updates by rejectOutOfEnumStatusUpdate below, so a
    // typo cannot store a value `isChunkStalled` silently reads as "not stalled".
    chunkStallReason: { type: String, enum: [...CHUNK_STALL_REASONS, null], default: null },
    noExtractableTextAt: { type: Date, default: null },
    // Why the chunker declined to read the file, refining noExtractableTextAt (see IFabFile).
    extractionRefusalReason: { type: String, enum: [...EXTRACTION_REFUSAL_REASONS, null], default: null },
    contentHash: { type: String },
    // Server-verified SHA-256 over normalized extracted text, stamped by the admission contract at
    // chunk time (see IFabFile.serverTextHash). The trustworthy dedup input for #1671, distinct from
    // `contentHash` - which is NOT one consistent hash domain: the attachment door hashes the raw
    // uploaded buffer, while the URL door (#2027) hashes extracted text, and both write the same
    // field. A file added once as an attachment and once as a link is therefore not caught as a
    // duplicate by `contentHash` alone.
    serverTextHash: { type: String },
    batchId: { type: String },
    relativePath: { type: String },
    // Provenance. Declared because strict mode drops undeclared paths silently: `sourceType` was
    // already being written by the Slack file intake and discarded on every save, so anything
    // reading it back saw MANUAL_UPLOAD-shaped nothing. Free-form `sourceMetadata` carries the
    // per-source origin (for Slack: channel + message ts) that makes an ingested file auditable.
    sourceType: { type: String, enum: Object.values(FabFileSourceType), required: false },
    sourceMetadata: { type: Schema.Types.Mixed, required: false },
    // Generated-asset lineage, see IFabFile.derivedFrom. `default: undefined` so files without it store nothing.
    derivedFrom: {
      type: [
        new Schema(
          {
            fileId: { type: String, required: true },
            jobId: { type: String },
            role: { type: String, enum: GENERATED_ASSET_LINEAGE_ROLES, required: true },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    // The document's own vintage plus where it came from (#3048) - see IFabFile's field docs. Both
    // stay unset unless a source actually offered one; there is deliberately no createdAt fallback.
    documentDate: { type: Date },
    documentDateSource: { type: String, enum: Object.values(DocumentDateSource), required: false },
    // Google Drive ingest provenance (#1589). Populated when sourceType === GOOGLE_DRIVE.
    driveFileId: { type: String },
    driveModifiedTime: { type: Date },
    driveMd5Checksum: { type: String },
    sourceLakeId: { type: String },
    driveConnectionId: { type: String },
    // GitHub repository ingest provenance. Populated when sourceType === GITHUB.
    githubConnectionId: { type: String },
    githubPath: { type: String },
    githubBlobSha: { type: String },
    // Curator supersession rulings, one per lake - see IFabFile.supersededInLakes. `default:
    // undefined` so an unruled file stores no empty array, matching `versions` above.
    // `select: false`: this is control-plane data (who ruled, when, which lake), never something a
    // client renders, and toJSON is not a boundary (see the comment there) - a schema-level default
    // exclusion is what actually keeps every PLAIN read/update from round-tripping it, rather than
    // relying on every caller to remember to strip it. The two readers the curator-supersession
    // collapse depends on (FabFileRepository.executeSearch, via `search`) opt back in explicitly
    // with `includeSupersessionRulings` - see fabFileSearchQuery.ts.
    supersededInLakes: { type: [LakeSupersessionSchema], select: false, default: undefined },
    archivedAt: { type: Date },
    // Absent until the first AI edit of a docx/xlsx; each edit appends an entry.
    versions: { type: [FabFileVersionSchema], default: undefined },
    // Per-channel claim guard for a completion notification (#2027 introduced it for 'slack') -
    // see IFabFile's field doc.
    dispatchedNotifications: { type: [DispatchedNotificationSchema], default: undefined },

    ...ShareableDocumentSchema,
  },
  {
    timestamps: true,
    virtuals: true,
    toJSON: {
      virtuals: true,
      transform: function (doc, ret: any) {
        // If fileType is PDF, remove content from the response
        if (ret.mimeType === 'application/pdf') {
          delete ret.content;
        }
        // supersededInLakes is deliberately NOT stripped here. toJSON is not a client boundary -
        // BaseRepository.findById and FabFileRepository.executeSearch both return doc.toJSON(), and
        // executeSearch is one of the two reads the curator-supersession collapse
        // (partitionBySupersession) depends on. Stripping it here made every ruling invisible to
        // retrieval too. The real boundary is the schema's `select: false` on the field itself (see
        // its own comment): every plain read/update omits it by default, and only the collapse's own
        // `search` calls opt back in via `includeSupersessionRulings`.
      },
    },
    toObject: {
      virtuals: true,
    },
  }
);

FabFileSchema.plugin(softDeletePlugin);

// Mongoose runs schema enums on create/save only; update paths skip them unless the caller passes
// `runValidators`. Gating these paths here instead covers every writer, including the repository's
// generic update(). Not `runValidators` via this hook: that would also validate every other path
// in the same update. Pipeline updates are checked for literal values only; an expression (`$cond`,
// a `$field` reference) is computed server-side and cannot be checked before the write.
const ENUM_GATED_UPDATE_PATHS = ['status', 'moderationStatus', 'chunkStallReason', 'extractionRefusalReason'] as const;

function rejectOutOfEnumStatusUpdate(this: mongoose.Query<unknown, unknown>): void {
  const update = this.getUpdate();
  if (!update) return;
  const containers: unknown[] = Array.isArray(update)
    ? update.flatMap((stage: Record<string, unknown>) => [stage?.$set, stage?.$addFields])
    : [update, update.$set, update.$setOnInsert];
  const isPipeline = Array.isArray(update);
  for (const container of containers) {
    if (!container || typeof container !== 'object') continue;
    for (const path of ENUM_GATED_UPDATE_PATHS) {
      if (!Object.hasOwn(container, path)) continue;
      const value: unknown = (container as Record<string, unknown>)[path];
      if (value == null) continue;
      if (isPipeline && (typeof value === 'object' || (typeof value === 'string' && value.startsWith('$')))) continue;
      const allowed: readonly unknown[] = FabFileSchema.path(path).options.enum;
      if (typeof value === 'string' && allowed.includes(value)) continue;
      const error = new mongoose.Error.ValidationError();
      error.addError(
        path,
        new mongoose.Error.ValidatorError({
          path,
          value,
          type: 'enum',
          message: `\`${String(value)}\` is not a valid enum value for path \`${path}\`.`,
        })
      );
      throw error;
    }
  }
}

FabFileSchema.pre(
  ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace'],
  rejectOutOfEnumStatusUpdate
);

// Add critical FabFiles indexes for performance optimization
FabFileSchema.index({ isChunk: 1, userId: 1 });
FabFileSchema.index({ deletedAt: 1, userId: 1, sessionId: 1, createdAt: 1 });
FabFileSchema.index({ deletedAt: 1, sessionId: 1, createdAt: 1, userId: 1 });
FabFileSchema.index({ deletedAt: 1, userId: 1, sessionId: 1, createdAt: -1 });
FabFileSchema.index({ deletedAt: 1, userId: 1, createdAt: 1 });
FabFileSchema.index({ deletedAt: 1, userId: 1, createdAt: -1 });
FabFileSchema.index({ deletedAt: 1, createdAt: -1, userId: 1 });
FabFileSchema.index({ deletedAt: 1, filePath: 1 });
// Landing events also find rejected tombstones, without a deletedAt equality prefix. Pre-built by 20260921235981_ensure-fabfile-filepath-index.
FabFileSchema.index({ filePath: 1 });

// Optimize permission and sharing queries
FabFileSchema.index({ isChunk: 1, 'users.permissions': 1, 'users.userId': 1 });

// Optimize global access patterns
FabFileSchema.index({ isChunk: 1, isGlobalRead: 1 });

// Session revoke and delete find the rows a notebook minted by tag (sharingService/revoke.ts,
// sessionService/delete.ts), including on files no longer attached to it.
FabFileSchema.index({ 'users.sessionId': 1 }, { sparse: true });

// Group permission indexes
FabFileSchema.index({ deletedAt: 1, 'groups.groupId': 1, 'groups.permissions': 1 });

// Optimized index for searchCollections query - fabfiles collection
FabFileSchema.index({ userId: 1, deletedAt: 1, fileName: 'text', updatedAt: -1 });

// Data lake tag-based access + lifecycle queries (archive/delete/stat-recompute scoped by
// meta-tag). The leading `tags.name` prefix also serves the plain tag-access lookups, so no
// separate single-field `{ 'tags.name': 1 }` index is needed (dropped in a migration).
FabFileSchema.index({ 'tags.name': 1, archivedAt: 1, deletedAt: 1 });

// Serves findLakeMemberPage for meta-tag-only scopes: the exact `tags.name` match is already in
// `_id` order, so a page stops at its limit instead of sorting every live member. Scopes with a
// tag-prefix arm still use an OR plus an in-memory sort over every live member.
FabFileSchema.index({ 'tags.name': 1, _id: 1 });

// Bounds the prefix arm of buildDataLakeMembershipFilter (see computeDataLakeStats above): that
// query's userId conjunct is not covered by the index above, so without this one Mongo scans the
// tag-prefix range across every user before filtering userId in memory.
//
// `tags.name` leads over `archivedAt`/`deletedAt` (not strict equality-sort-range order) because
// some callers of buildDataLakeMembershipFilter - findIdsByDataLakeTag, hardDeleteByDataLakeTag -
// filter on nothing but this predicate, with no archivedAt/deletedAt condition at all; putting
// those two ahead of tags.name would leave this index unable to bound the tag range for those
// callers, only the userId equality.
FabFileSchema.index({ userId: 1, 'tags.name': 1, archivedAt: 1, deletedAt: 1 });

// Same-identity admission (#2238): findLakeMemberSiblingsByFileName, one name's members within one
// lake, run PER ADMITTED FILE on the ingestion hot path. `fileName` appears above only inside a
// compound TEXT index, which cannot serve an equality predicate, so without this one the best plan
// is the `{ 'tags.name', archivedAt, deletedAt }` tag range plus an in-memory name filter - fine at
// a few hundred members and not fine on a widely-shared tag, which is the connector-scale lake this
// check exists for.
//
// `tags.name` leads for the same reason it leads on the two lake indexes above: the meta-tag arm and
// the prefix arm both bound on it, and some callers filter on nothing else.
//
// Pre-built by 20260907000000_ensure-fabfile-tagname-filename-index rather than left to autoIndex:
// autoIndex builds are fire-and-forget (a failure is silent) and would start lazily on a cold boot
// of whichever Lambda touches this collection first.
FabFileSchema.index({ 'tags.name': 1, fileName: 1, deletedAt: 1 });

// Content hash deduplication lookups
FabFileSchema.index({ contentHash: 1, userId: 1 });

// Acquisition dedup (#1671): findByServerTextHashesInDataLake, an $in over the hash bounded by the
// lake's meta-tag. Deferred from #1679 until this reader existed - the field had no consumer then.
// Hash-first, not tag-first: the hash is by far the more selective of the two, and `tags.name` is a
// multikey path that the other lake indexes already lead on.
FabFileSchema.index({ serverTextHash: 1 });

// Google Drive ingest dedup (driveFileId is the stable re-sync key; contentHash changes on edit)
FabFileSchema.index({ driveFileId: 1 });

// Drive re-sync reconcile: findByDriveConnectionIdInDataLake runs on every poll. Compound rather
// than a bare { driveConnectionId: 1 }, which is an equality prefix only - that leaves the planner
// fetching every historical row for a connection and post-filtering the rest of the predicate. The
// three equality keys the query also carries bound it to the live rows in the index itself
// (archivedAt and tags.name stay post-filters; a multikey array key here would not help).
FabFileSchema.index({ driveConnectionId: 1, deletedAt: 1, status: 1 });

// GitHub re-sync reconcile (findByGitHubConnectionIdInDataLake), same shape and reason as the Drive one above.
FabFileSchema.index({ githubConnectionId: 1, deletedAt: 1, status: 1 });

// Un-chunked rescue sweep (buildFabFileChunkScanFilter: self-host worker scan + the hosted
// dataLakeBatchReconcile cron). Equality prefix, createdAt range last; without it the daily
// sweep is a collection scan, since almost every file has chunkCount > 0.
FabFileSchema.index({ status: 1, chunkCount: 1, deletedAt: 1, createdAt: 1 });

// Stranded-vectorize rescue sweep (buildStrandedVectorizeScanFilter). Partial, because the stamp
// is set only by a failed vectorize enqueue: the index then holds the handful of broken files
// rather than an entry per file, and the sweep never scans the collection to find nothing.
FabFileSchema.index(
  { vectorizeEnqueueFailedAt: 1 },
  { partialFilterExpression: { vectorizeEnqueueFailedAt: { $type: 'date' } } }
);

// Vector repair sweep (buildVectorRepairScanFilter). Partial: only files still short of vectors
// carry the date.
FabFileSchema.index(
  { vectorsPendingSince: 1 },
  { partialFilterExpression: { vectorsPendingSince: { $type: 'date' } } }
);

// Batch file queries
FabFileSchema.index({ batchId: 1 });

// findToolGeneratedBySessionId. Partial so only tool-generated rows carry an entry.
FabFileSchema.index(
  { 'sourceMetadata.sessionId': 1, deletedAt: 1 },
  { partialFilterExpression: { sourceType: FabFileSourceType.TOOL_GENERATED } }
);

// Reverse lineage lookup ("what was made from this file"). Partial like the sessionId index above.
// Pre-built by 20260921235976_ensure-fabfile-derived-from-index.
FabFileSchema.index(
  { 'derivedFrom.fileId': 1, deletedAt: 1 },
  { partialFilterExpression: { sourceType: FabFileSourceType.TOOL_GENERATED } }
);

// Moderation queue / audit lookups
FabFileSchema.index({ userId: 1, moderationStatus: 1 });

// Org storage truth (sumFileSizeByOrganizationId). Partial so personal files, the large majority,
// carry no entry. Pre-built by 20260921235970_ensure-fabfile-owner-organization-index.
FabFileSchema.index(
  { organizationId: 1, deletedAt: 1 },
  { partialFilterExpression: { organizationId: { $type: 'string' } } }
);
FabFileSchema.index(
  { organizationId: 1, deletedAt: 1, createdAt: 1, _id: 1 },
  { name: 'retention_files_present', partialFilterExpression: { organizationId: { $exists: true } } }
);
FabFileSchema.index(
  { 'sourceMetadata.retentionOrganizationId': 1, deletedAt: 1, createdAt: 1, _id: 1 },
  {
    name: 'retention_generated_files_present',
    partialFilterExpression: { 'sourceMetadata.retentionOrganizationId': { $exists: true } },
  }
);

// An org pool's recent client uploads (apps/client/server/files/pendingUploads.ts), including
// completed rows whose charge transaction has not committed. Pre-built by
// 20260921239800_ensure-fabfile-pending-upload-index.
FabFileSchema.index(
  { organizationId: 1, createdAt: 1 },
  {
    name: 'organizationId_1_createdAt_1_clientUpload',
    partialFilterExpression: { organizationId: { $type: 'string' }, clientUpload: true },
  }
);

// Public v1 file list (listOwnedBeforeId): equality on the owned/live/unarchived filter, then the
// `_id` keyset (scanned in reverse for newest first), so each page streams in order instead of sorting the user's whole file set.
// Pre-built by 20260921235994_ensure-fabfile-owned-keyset-index rather than left to autoIndex: the
// build is fire-and-forget and would start on a cold Lambda boot, on a user request.
FabFileSchema.index({ userId: 1, deletedAt: 1, archivedAt: 1, _id: 1 });

// Serves both moderation rescue sweep queries (moderationRescueSweep.ts): the stale-'pending'
// selection and the stale-'scanning' reclaim. The status + deletedAt equality prefix is what keeps
// either off a collection scan - load-bearing on self-host, where the worker runs both every 60s.
// moderationAttempts sits third so it also SUPPLIES the selection's fairness sort, letting the
// planner stream in sort order and stop at `limit` instead of a blocking top-K over every pending
// row; createdAt trails as the tiebreaker. The sweep's remaining predicates (the createdAt age
// floor, the two $ors) ride along as residual filters. Pinned by fabFileModerationSweep.test.ts.
FabFileSchema.index({ moderationStatus: 1, deletedAt: 1, moderationAttempts: 1, createdAt: 1 });

// Generated-media purges (purgeDeletedNotebookMedia) ask whether a library file still holds a
// generated key. Sparse: only files copied from generated media carry it.
FabFileSchema.index({ 'sourceMetadata.generatedCopyKey': 1 }, { sparse: true });

// No index currently serves the `fileName` sort's `_id` tiebreaker (buildFabFileSearchQuery).
// Any future `fileName` sort index would need `collation: {locale: 'en'}` to be usable at all -
// buildFabFileSearchQuery sets that collation on every query, and a simple-collation index cannot
// bound or sort a string key under a different collation (same reason as email_ci/username_ci in
// UserModel.ts).
FabFileSchema.plugin(addLowercaseField, { fields: ['fileName'] });

export const FabFile =
  (mongoose.models.FabFile as unknown as IFabFileModel) ??
  mongoose.model<IFabFileDocument, IFabFileModel>('FabFile', FabFileSchema);
export default FabFile;

export const fabFileRepository = new FabFileRepository(FabFile, {
  shareable: new ShareableDocumentRepository(FabFile),
});

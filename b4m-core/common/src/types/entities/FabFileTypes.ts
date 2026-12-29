import type { GeneratedAssetLineageEntry } from '../../generatedAsset';
import { type ChunkStallReason, type ExtractionRefusalReason } from '../../constants/chunking';
import type { MembershipArm } from '../../constants/lakeMembershipHealth';
import { IBaseRepository, type IMongoDocument } from '.';
import { IShareableStaticMethods, type IShareableDocument } from './ShareableDocumentTypes';
import type { StorageUsageGroup } from '../../storageBreakdown';
import type { OrganizationStorageUploaderGroup } from '../../organizationStorage';

// Define a type for the MIME types
export type MimeType =
  'text/plain' | 'application/pdf' | 'text/csv' | 'application/json' | 'text/markdown' | 'text/html';

export const MimeTypes: MimeType[] = ['text/plain', 'text/markdown', 'application/pdf', 'application/json'];

// Per-request cap on /api/files/tags/toggle. The route runs the whole batch in one transaction, one file
// at a time, so an unbounded selection can outlive Mongo's 60s transaction lifetime; clients chunk.
export const MAX_TOGGLE_TAGS_FILE_IDS = 100;

// The Files type filter. getMimeTypeFilter (packages/database/src/queries/fabFileSearchQuery.ts) maps every value
// to a query and FILE_TYPE_OPTIONS (apps/client/app/components/Files/Browser/constants.ts) labels every value.
export const FAB_FILE_TYPE_FILTERS = [
  'text',
  'pdf',
  'url',
  'image',
  'excel',
  'word',
  'json',
  'csv',
  'markdown',
  'code',
  'audio',
  'video',
] as const;
export type FabFileTypeFilter = (typeof FAB_FILE_TYPE_FILTERS)[number];

export const isFabFileTypeFilter = (value: unknown): value is FabFileTypeFilter =>
  typeof value === 'string' && (FAB_FILE_TYPE_FILTERS as readonly string[]).includes(value);

export enum KnowledgeType {
  /**
   * A knowledge that is from a URL.
   */
  URL = 'URL',
  /**
   * A knowledge that is a file uploaded by the user.
   */
  FILE = 'FILE',
  /**
   * This is a user-created knowledge through the Bike4Mind knowledge editor.
   */
  TEXT = 'TEXT',
  /**
   * Generated audio (TTS / sound effects). Storable and browsable, but never
   * ingestable: no model accepts audio as input, so audio is deliberately
   * excluded from every LLM-attachment and vectorization path.
   */
  AUDIO = 'AUDIO',
  /** Generated video. Media-only like AUDIO: storable and browsable, never ingested. */
  VIDEO = 'VIDEO',
}

// Data Lake source types
export enum FabFileSourceType {
  MANUAL_UPLOAD = 'manual_upload',
  SALESFORCE = 'salesforce',
  GOOGLE_DRIVE = 'google_drive',
  SLACK = 'slack',
  /** Admitted from an acquisition proposal, by a person approving it or by a trusted-site rule. */
  PROPOSAL_APPROVAL = 'proposal_approval',
  GITHUB = 'github',
  /**
   * Produced by a generator: an in-chat tool, a generation route or a generation job. Media saved
   * through saveGeneratedAsset carries `sourceMetadata.generation` (GeneratedAssetMetadata).
   * `sourceMetadata.sessionId`, when set, links it to the notebook it was made in - see
   * persistGeneratedFileAsFabFile for why that link is not the top-level `sessionId`.
   * `sourceMetadata.generatedCopyKey` names a second, generated-bucket copy that deletes also
   * remove (see generatedCopyKeyOf). `sourceMetadata.generatedOutputKey` names the chat image the
   * file holds, with no delete cascade, so copy-generated-image can find the generation behind it.
   */
  TOOL_GENERATED = 'tool_generated',
  /**
   * A markdown file converted from a legacy QuestMaster plan or graph. `sourceMetadata` is
   * `{ sourceKind: 'quest-plan' | 'quest-graph', sourceId, sourceUpdatedAt }`; (userId, sourceId)
   * keys the conversion's idempotency. Rows carry `storageExempt`.
   */
  QUESTMASTER_ARCHIVE = 'questmaster_archive',
}

/**
 * Where a FabFile's `documentDate` came from. Stored alongside the date because the sources differ
 * in how much they are worth: an embedded metadata slot is the document's own claim about itself,
 * while a container timestamp is only the container's. Without this, a date that turns out to be
 * wrong is unattributable - and the last time a wrong date reached a passage header (#3047) that is
 * exactly what made it hard to see.
 */
export enum DocumentDateSource {
  /** `CreationDate` from the PDF info dictionary. */
  PDF_METADATA = 'pdf_metadata',
  /**
   * The container's own document-properties record: `dcterms:created` in an OOXML
   * `docProps/core.xml` (docx/pptx/xlsx), or the equivalent summary stream in a legacy `.xls`.
   */
  DOCUMENT_PROPERTIES = 'document_properties',
  /** A date key in a leading YAML frontmatter block. */
  FRONTMATTER = 'frontmatter',
  /**
   * Drive's `createdTime`, and ONLY for a Google Editors document, where the file WAS authored in
   * Drive at that moment. Never taken for a binary uploaded to Drive: there `createdTime` is the
   * upload time, which is the same ingestion-time-as-document-date mistake #3047 removed.
   *
   * This value is pinned once set - see the precedence rule in `resolveDocumentDate`. An Editors
   * file has no bytes of its own, so what the chunker reads is a rendition Drive generated at
   * fetch time, and that rendition's embedded metadata dates the export rather than the document.
   */
  DRIVE_CREATED = 'drive_created',
}

// Data Lake metadata interface
export interface IDataLakeMetadata {
  /** The type of entity this represents (e.g., 'Account', 'Contact', 'Report') */
  entityType: string;
  /** When this file was last synced from the source system */
  lastSyncDate: Date;
  /** The unique identifier in the source system */
  sourceId: string;
  /** Whether this file was processed by the data lake system */
  processedByDataLake: boolean;
  /** Original relative path from folder upload */
  relativePath?: string;
  /** Additional metadata specific to the source type */
  sourceMetadata?: Record<string, unknown>;
}

export interface IFabFileChunk {
  fabFileId: string;
  text: string;
  tokenCount: number;
  /**
   * Length of `text` in Unicode CODE POINTS (countCodePoints on the write path, $strLenCP in the
   * backfill - the two must agree, which is why this is NOT UTF-16 `text.length`). Written at
   * chunk time; absent on chunks that predate the field until
   * packages/scripts/datalake/backfill-chunk-char-length.ts runs. Unit basis for the lake
   * health predicates (#1666), which are stated in characters because the serve cap is.
   */
  charLength?: number;
  vector?: number[];
  /**
   * Embedding model this chunk's vector was generated with. Chunks can outlive their file's
   * current `embeddingModel` (re-embedding, backfill), so this is the per-chunk source of truth
   * an Atlas `$vectorSearch` index lookup keys on - not FabFile.embeddingModel.
   */
  embeddingModel?: string;
  /**
   * Which per-model retrieval index this chunk's document was written to, for a retrieval store
   * that lives OUTSIDE Mongo (self-host OpenSearch; undefined on Atlas, whose vector index is on
   * this collection itself and so is removed with the row).
   *
   * Deliberately NOT `embeddingModel`. That field is a READINESS stamp: fabFileVectorize writes it
   * only once the whole file finishes, so the Atlas cutover read path can never treat a
   * still-vectorizing file as ready. But OpenSearch documents are written per vectorize MESSAGE,
   * long before that - so a file whose vectorize never finishes (spend-gate denial, exhausted SQS
   * retries, a purge landing mid-flight) has live documents and no stamp, and every removal path
   * resolves its index from the stamp. Recording index residency separately is what lets a removal
   * find those documents.
   *
   * Written just BEFORE the OpenSearch write, not after: the write is fail-open, and a removal for
   * an index that holds nothing is a harmless no-op, whereas a missed one orphans documents.
   *
   * Because it is written before, it OVER-claims: set on a chunk whose index write then threw.
   * Retrieval needs the opposite bias, which is what `retrievalIndexConfirmedModel` below is for.
   */
  retrievalIndexModel?: string;
  /**
   * The retrieval index this chunk's document is CONFIRMED to be resident in, written only after
   * the index write for it came back successful (and survived indexChunks' per-batch rollback).
   *
   * The read-side counterpart to `retrievalIndexModel`, and necessarily a separate field: removal
   * needs an over-approximation (miss one and documents are orphaned forever), retrieval needs an
   * under-approximation (claim one that is not there and the file silently contributes nothing).
   * One field cannot be written both before and after the same call.
   *
   * Absent on every chunk whose file predates self-host OpenSearch being enabled - there is no
   * backfill (see SELF_HOST.md), so those files are ANN-ineligible and stay on the scan path.
   */
  retrievalIndexConfirmedModel?: string;
}

/**
 * One entry in a FabFile's non-destructive AI-edit history. Each version's bytes live at a
 * distinct S3 key so a prior version is never overwritten. The document's own `filePath`
 * always points at the latest version's bytes.
 */
export interface IFabFileVersion {
  /** 1-based version number, incremented per AI edit. */
  version: number;
  /** S3 key holding this version's bytes. */
  filePath: string;
  fileSize: number;
  mimeType: string;
  createdAt: Date;
}

export interface IFabFileChunkDocument extends IFabFileChunk, IMongoDocument {}

/** One member lake whose required chunk policy a file's current chunks do not satisfy (#1662). */
export interface FabFileChunkPolicyConflictLake {
  /** DB lake id when known; absent for a static-registry lake (which carries no requirement). */
  lakeId?: string;
  /** The lake's meta-tag ("datalake:<slug>"), always present for attribution. */
  datalakeTag: string;
  name: string;
  /** The raw target the lake requires (operator-set), for display. */
  requiredTarget: number;
  /** That required target after the model-window clamp - what the conflict is actually decided on. */
  effectiveRequiredTarget: number;
}

/**
 * Records that a file belongs to one or more data lakes whose REQUIRED chunk policy its current
 * chunks do not satisfy (#1662). Chunk policy is resolved at file-OWNER altitude; a lake is a
 * CONSTRAINT, not an override, so a mismatch is reported here (and logged/pushed) rather than
 * silently re-chunking - which would rewrite chunks for non-members and oscillate for a file tagged
 * into two lakes whose requirements disagree.
 */
export interface FabFileChunkPolicyConflict {
  /** The file's effective chunk target (TOKENS, post model-window clamp) its chunks were built with. */
  effectiveTarget: number;
  /** The embedding model both effective targets were computed against. */
  embeddingModel: string;
  /** Member lakes whose required policy this file's chunks do not satisfy. */
  lakes: FabFileChunkPolicyConflictLake[];
  detectedAt: Date;
}

/**
 * One curator ruling that a lake member has been superseded by a sibling in the same lake.
 *
 * Carries who and when because it is the audit trail's anchor on the FILE: the corpus-action
 * event names the ruling as it was made, this names the ruling as it now stands, and a reader
 * comparing them can tell a stale event from the live state.
 */
export interface LakeSupersession {
  dataLakeId: string;
  /** The sibling that displaces this file in ranking. Must be a member of the same lake. */
  supersededByFabFileId: string;
  decidedByUserId: string;
  decidedAt: Date;
}

export interface IFabFile {
  userId: string;
  fileName: string;
  /** Lowercased fileName, kept by the addLowercaseField schema plugin */
  fileNameLower?: string;

  fileSize: number;
  /**
   * Characters of TEXT this file extracts to, as opposed to its byte size. Absent until something has
   * actually extracted it.
   *
   * The two are only comparable for text/csv/md; a PDF or DOCX of a given byte size can extract to
   * almost any length, which is why a caller wanting to know whether a file fits a model's context
   * cannot infer it from `fileSize`. Written through by the context dry-run route the composer calls,
   * so the second question about the same file is free.
   *
   * Explicitly nullable: an in-place content update sets it to null to invalidate the measurement, and
   * null rather than undefined because the repository's `$set` strips undefined and would leave the
   * stale number in place. Readers must treat null as "not measured", not as zero characters.
   */
  extractedCharCount?: number | null;

  /** This is the path to the file in the storage bucket. Eg: `fab-files/1234.json` */
  filePath?: string;
  mimeType: string;

  /**
   * The organization that OWNS this file for storage accounting and file-owner scoped settings
   * (scopeForFileOwner); absent means the uploading user owns it. Stamped at creation from the
   * org-owned lakes the file is created into (pickOwnerOrganizationId) - never from a
   * caller-supplied or "currently selected" org, which is a display preference, not ownership.
   * Later lake membership changes do not re-stamp it.
   */
  organizationId?: string;

  /**
   * The OWNER's own note on the file, and nothing else. No pipeline path writes or clears it (#2016):
   * the chunk/vector stall markers that used to share this string live in `chunkStallReason` and
   * `noExtractableTextAt`, because every writer of a single prose field clobbers the others - a
   * "Rebuild passages" wave silently deleted whatever the owner had typed.
   */
  notes?: string;

  /**
   * A FabFile can be a URL, a file uploaded by the user, or a user-created knowledge through the Bike4Mind knowledge editor.
   * @see KnowledgeType
   */
  type: KnowledgeType;

  /** Whether this file should be publicly accessible */
  public?: boolean;

  /** Number of chunks that have been created. */
  chunkCount?: number;
  /** Number of chunks that have been vectorized. */
  vectorizedChunkCount?: number;
  /**
   * Sum of this file's chunks' `charLength` (Unicode code points), stamped by chunkFabfile in
   * the same update as `chunkCount`. The chunk-derived counterpart of `extractedCharCount`,
   * which a DIFFERENT extractor writes lazily on the composer dry-run path - the two
   * legitimately drift and must not be conflated. Nullable for the same reason as
   * extractedCharCount: a content rewrite nulls it via FAB_FILE_CONTENT_REWRITE_PATCH (Mongoose
   * strips undefined from $set) and the re-chunk that follows re-stamps it.
   */
  chunkedCharCount?: number | null;
  /**
   * Largest single chunk's `charLength` (Unicode code points), stamped by chunkFabfile beside
   * `chunkedCharCount`. Feeds lake-health predicate P1 (#1666: no chunk exceeds the policy size)
   * as a per-file rollup, so health never rescans the chunk collection - the read that #1665
   * measured as ruinous on a connector-fed lake. `null`/absent = UNMEASURED (predates the field or
   * a content rewrite cleared it), distinct from `0`; nulled with `chunkedCharCount` on rewrite.
   */
  maxChunkCharLength?: number | null;
  /**
   * Count of this file's chunk rows that carry a VECTOR, recomputed from source at vectorize
   * completion. Feeds lake-health predicate P3 (#1666: vector-bearing rows >= chunkCount).
   * Deliberately NOT `vectorizedChunkCount`, which counts a chunk terminal if it has a vector OR is
   * too large to embed - so an un-embeddable oversized chunk reads as "done" there and would hide
   * exactly the gap P3 exists to catch. Measurable from vector presence alone (no char data), so P3
   * grades before the char-length backfill runs. Absent = not yet computed (distinct from `0`).
   */
  embeddedChunkCount?: number | null;
  /**
   * Sum of `charLength` over this file's VECTOR-bearing chunks, recomputed at vectorize completion.
   * The reachable-content numerator for lake health (#1666): a chunk's characters count toward what
   * can reach the model only if the chunk is retrievable (has a vector). Nullable/absent =
   * unmeasured; nulled with `chunkedCharCount` on a content rewrite.
   */
  embeddedCharCount?: number | null;

  /** Whether this FabFile is currently being chunked. */
  isChunking?: boolean;
  /** When `isChunking` was last set true - the rescue sweep uses this to reclaim a claim stranded
   *  by a hard worker crash that never cleared it (see buildFabFileChunkScanFilter). */
  chunkClaimedAt?: Date | null;
  /** Written by confirmChunkClaim on every matched call - purely so that write is never a
   *  byte-for-byte no-op MongoDB could elide. Not read anywhere; see confirmChunkClaim's doc. */
  chunkClaimConfirmedAt?: Date | null;
  /** Whether this FabFile has been chunked */
  chunked?: boolean;
  /**
   * The effective chunk passage target (TOKENS, post model-window clamp) this file's CURRENT chunks
   * were produced with (#1662). Recorded by the chunk handler so a later lake-membership change can
   * check a lake's required policy against the file WITHOUT re-chunking. Absent on files chunked
   * before this landed.
   */
  chunkedPassageTokenTarget?: number;
  /**
   * When a passage REBUILD was requested for this file, stamped by `resetChunkStateByIds` in the
   * same write that clears the chunk rollups (#1939). `null`/absent means no rebuild is outstanding.
   *
   * The reset and the queue send are two operations, so without this the gap between them carries no
   * marker at all: `chunkCount: 0`, `error: null` and no stall reason is the shape of an image or a
   * still-uploading row, and the file drops out of health, convergence and the retrieval withhold at
   * once. Cleared by `commitFabFileChunks` when the rebuild lands, and UPGRADED to
   * `chunkStallReason: 'rechunkPaused'` by the chunk handler when the kill switch halts it instead -
   * see `isChunkRebuildPending` for why a pending rebuild must not simply pre-write that marker.
   *
   * `null` rather than undefined for the same reason as `extractedCharCount`: the repository's `$set`
   * strips undefined, which would leave a stale stamp in place.
   */
  chunkRebuildRequestedAt?: Date | null;

  /**
   * Why this file's chunk/vector pipeline is STALLED, or `null`/absent when it is not (#2016). Both
   * arms of the convergence kill switch stamp it; `commitFabFileChunks` clears it when the repair
   * lands. See `ChunkStallReason` for the values, `isChunkStalled` for the predicate every reader
   * uses, and `CHUNK_STALL_NOTICES` for the owner-facing prose.
   *
   * `null` rather than undefined for the same reason as `chunkRebuildRequestedAt`: the repository's
   * `$set` strips undefined, which would leave a stale marker in place.
   */
  chunkStallReason?: ChunkStallReason | null;

  /**
   * When chunking last produced ZERO chunks for this file (#2016) - usually a failed or partial
   * extraction (image-only, a parser-unfriendly .docx), occasionally a genuinely empty document.
   * `null`/absent means text was extracted.
   *
   * TERMINAL for the chunk rescue sweep (`buildFabFileChunkScanFilter`), which is why it is a stored
   * fact rather than a re-derivation: re-enqueueing such a file would fail identically every cycle.
   * `resetChunkStateByIds` clears it, so the explicit reprocess path is the way back in.
   */
  noExtractableTextAt?: Date | null;

  /**
   * Why the last chunk pass declined to read this file at all (an over-budget or unopenable
   * DOCX/XLSX container), or `null` when it read the file. Written on every chunk pass alongside
   * `noExtractableTextAt`, which still carries the zero-chunk fact the rescue sweep keys on; this
   * only says why, so readers can tell "too large" from "no text" (`describePipelineStall`).
   */
  extractionRefusalReason?: ExtractionRefusalReason | null;

  /**
   * Set when this file belongs to data lakes whose required chunk policy its current chunks do not
   * satisfy (#1662); `null`/absent means no conflict. A report, not a failure: the file stays
   * chunked at its owner-altitude policy. Cleared when a re-chunk or membership change resolves it.
   */
  chunkPolicyConflict?: FabFileChunkPolicyConflict | null;

  /** Whether this FabFile is currently being vectorized. */
  isVectorizing?: boolean;
  /**
   * True only when every chunk has a vector or is oversized past the embedding model's window
   * (computeChunkVectorRollup's terminal count). To ask "does this file have searchable chunks",
   * use hasChunkContent: a partly vectorized file reads false here.
   */
  vectorized?: boolean;
  /**
   * The embedding model used to generate the vectors, as a FILE-level claim about the whole corpus.
   * Explicitly nullable: `stampChunkEmbeddingModel` clears it when a file's chunks turn out to span
   * more than one embedding space, because any single value would then be a lie about half the
   * vectors and this label is exclusion authority (isForeignEmbeddingModel drops a labeled file from
   * every search wholesale, but never excludes a blank one). Absent, null and '' are all "unknown",
   * and every reader must treat them the same way.
   */
  embeddingModel?: string | null;
  /**
   * When this file's chunks were last fully re-stamped with their per-chunk `embeddingModel`
   * (see IFabFileChunk.embeddingModel). Atlas $vectorSearch cutover treats a stamp younger than
   * ~60s as not-yet-queryable (mongot indexing lag), so this is read-time readiness, not a cache.
   */
  chunkEmbeddingModelStampedAt?: Date | null;
  /**
   * Set when this file's chunks were committed but handing them off to the vectorize queue
   * failed (see fabFileChunk.ts). The chunks exist and `chunked` is true, so the un-chunked
   * rescue sweep (chunkCount: 0) cannot see the file at all - this stamp is what makes the
   * state findable, and buildStrandedVectorizeScanFilter selects on it. Cleared once the
   * fan-out is resumed successfully.
   */
  vectorizeEnqueueFailedAt?: Date | null;
  /** Set when chunks are committed, cleared when all are vectorized. The repair sweep selects on it. */
  vectorsPendingSince?: Date | null;
  /** Automatic repair tries used; the sweep stops at MAX_VECTORIZE_REPAIR_ATTEMPTS. */
  vectorizeRepairAttempts?: number;
  vectorizeRepairAttemptedAt?: Date | null;
  /** Category of the last vectorize failure, so grouping never reads raw error text. */
  vectorizeFailureCause?: VectorizeFailureCause | null;

  system?: boolean;

  /**
   * The priority of the system FabFile.
   * This is used to determine the order of the system FabFiles.
   * 0 is the highest priority.
   * 999 is the lowest priority.
   * If the system priority is not set, it will be set to 999.
   * If the system priority is set, it will be used to determine the order of the system FabFiles.
   * The system FabFiles will be sorted by system priority, from highest to lowest.
   * Global System Files have a priority in the range of 0-100.
   * Group and Company System Files have a priority in the range of 101-300.
   * Project System Files have a priority in the range of 301-500.
   * User System Files have a priority in the range of 501-999.
   */
  systemPriority?: number;
  tags?: { name: string; strength: number }[];

  /** Primary tag name used for highlighting in UI */
  primaryTag?: string | null;

  /** Upload status */
  status?: 'pending' | 'complete';

  /**
   * Content-moderation state for an uploaded file. Gates serving via
   * `isImageServeable` for ALL mime types, not just images - see that function's doc
   * comment. 'scanning' is the atomic-claim interim state: a single invocation
   * has claimed the right to scan this file and no other invocation may also scan it.
   */
  moderationStatus?: 'pending' | 'scanning' | 'clean' | 'blocked';

  /**
   * Set only when `moderationStatus === 'blocked'`. Distinguishes a confirmed
   * explicit-content match from a format the scanner structurally couldn't process (e.g.
   * `'unsupported_format'`), so ops can tell the two apart without digging through
   * CloudWatch logs.
   */
  blockReason?: string;

  /**
   * Stamped when a moderation scan claim flips this row `pending` -> `scanning`, so the rescue
   * sweep can reclaim a crashed `scanning` row by CLAIM age rather than `updatedAt` (which any
   * write bumps). Only meaningful while `moderationStatus === 'scanning'`.
   */
  moderationClaimedAt?: Date;

  /**
   * ETag of the stored object version the moderation verdict covers, recorded before the bytes are
   * read, so a verdict always covers that version or a newer one. A landing with a different ETag
   * (the object was overwritten) resets the verdict to `pending` for a rescan. Opaque: a multipart
   * upload's ETag has a `-N` suffix and is never compared as a hash.
   */
  moderationETag?: string;

  /** Monotonic identity of moderation-version writes; distinguishes A -> B -> A from unchanged A. */
  moderationRevision?: number;

  /**
   * Set by the doors that hand a client a URL to PUT this row's bytes to (a presign, or the self-host
   * proxy). Only such a row's landing is judged by the measured-size gate (packages/server-utils/src/s3/uploadSizeGate.ts):
   * a server-side door writes bytes it already holds, and judging those would discard its file.
   */
  clientUpload?: boolean;

  /**
   * The UserApiKey that requested the upload (pages/api/v1/files). Its indexing charge is billed later
   * in apps/workers/src/queueHandlers/fabFileVectorize.ts, which stamps this on the ledger row.
   */
  apiKeyId?: string;

  /** Keeps rejected upload tombstones discoverable for object cleanup on event redelivery. */
  uploadRejectedAt?: Date;

  /**
   * Compare-only watermark for charging `currentStorageSize`: an S3 event is charged only if its
   * time is newer. Advanced by compare-and-set, so an upload is charged once whether the ObjectCreated
   * handler or a notebook import charges it (packages/server-utils/src/s3/storageCharge.ts). Imported rows
   * store the import's stamp time, not the upload time, so do not read it as one. Absent on rows that
   * predate it or were never charged - whether a row counts as charged is `isStorageCharged`
   * (common/src/storageCharge.ts), which also covers the pre-stamp legacy rows.
   */
  storageChargedAt?: Date;

  /**
   * The S3 upload claim (`claimStorageCharge`) never charges this row, so the bytes the server wrote
   * stay uncharged. A later user rewrite (`commitContentRewrite`) still charges normally. Server-stamped
   * only, via the `storageExempt` adapter of createFabFile; it is not a field of any request schema.
   */
  storageExempt?: boolean;

  /**
   * How many moderation scan attempts have been made on this row and failed without reaching a
   * terminal verdict - incremented by the rescue sweep's stale-claim reclaim and by a transient
   * release. The rescue sweep orders its selection by this ascending, so a never-attempted
   * stranded row always wins a bounded window over a cluster of repeatedly-failing siblings
   * (see server/s3/moderationRescueSweep.ts). Absent on a row that has never failed.
   */
  moderationAttempts?: number;

  /**
   * When the last failed moderation attempt released this row back to `pending`. The rescue sweep
   * backs off on it, so a row whose scan just failed transiently (AccessDenied, a Rekognition
   * 5xx/throttle, a storage 503) is not re-selected at full cap on the very next run. Absent until
   * an attempt fails, and a missing value is always eligible.
   */
  moderationLastAttemptAt?: Date;

  /**
   * Error message for the file.
   * This is set when the file is not processed successfully, such as when the file is corrupted or unsupported.
   */
  error?: string | null;

  /**
   * Response-only: signed on read and never stored. Legacy rows may still carry them until the
   * unset migration has run, so readers must not trust a stored value.
   */
  fileUrl?: string;
  presignedUrl?: string;
  fileUrlExpireAt?: Date;

  // Data Lake fields
  /** The source where this file originated from */
  sourceType?: FabFileSourceType;
  /**
   * Origin details for the `sourceType`, shaped by that source (for SLACK: the channel id and
   * the message ts the file was posted in). Server-supplied only - never accepted from a request
   * body, or a caller could forge the audit trail this exists to provide.
   */
  sourceMetadata?: Record<string, unknown>;
  /**
   * For generated files: the FabFiles this one was made from, typed by role. Server-supplied only -
   * never accepted from a request body - and only real FabFile ids.
   */
  derivedFrom?: GeneratedAssetLineageEntry[];
  /** Whether this file was automatically processed (vs manual upload) */
  automaticallyProcessed?: boolean;
  /** Metadata for data lake files */
  dataLakeMetadata?: IDataLakeMetadata;

  /** SHA-256 hash of file content for deduplication */
  contentHash?: string;

  /**
   * SHA-256 (hex) over the file's normalized server-extracted text, computed at chunk time by the
   * admission contract (`computeServerTextHash`). Hashed over the CANONICAL EXTRACTED TEXT, not the
   * chunk output, so it is stable across chunk-policy/embedding-model changes - the trustworthy dedup
   * input for #1671, distinct from `contentHash` (unverified, and NOT universal: only a
   * `createFabFileByUrl` caller that opts into ingest-time dedup by supplying `checkDuplicate`
   * stamps it - the Slack link door, as of #2027 - so it stays coupled to the dedup behavior rather
   * than reaching doors that never asked for it; the web URL door, proposal admission, and the
   * Google Drive connector, which calls `createFabFile` directly, do not stamp it). Tri-state:
   * absent = never chunked (treat as UNKNOWN, never "no text"); null =
   * chunked with no extractable text; hex = fingerprint. Nulled by FAB_FILE_CONTENT_REWRITE_PATCH on
   * a byte rewrite and by the chunk pass on a text-less re-chunk, so it never outlives its text.
   */
  serverTextHash?: string | null;

  /** Batch ID linking this file to a data lake upload batch */
  batchId?: string;
  /** Original relative path from folder upload (preserves directory structure) */
  relativePath?: string;

  /**
   * The document's own vintage - when it was authored, not when we ingested it (#3048).
   *
   * Set only from a real signal (embedded metadata, or Drive's createdTime for a Drive-authored
   * doc) and left undefined otherwise, which is the common case: there is no fallback to
   * `createdAt`/`updatedAt`, because ingestion time presented as a document date is the bug #3047
   * removed. Absent therefore means "no source offered one", never "the document is undated".
   *
   * Nullable, like `serverTextHash` and for the same reason: the chunk commit writes the pair on
   * every pass, so an explicit null is how a re-chunk records "this document no longer carries a
   * vintage" rather than leaving the previous one to outlive the content it described.
   */
  documentDate?: Date | null;
  /** Provenance for `documentDate`. Always set when `documentDate` is, and never on its own. */
  documentDateSource?: DocumentDateSource | null;

  // Google Drive ingest provenance (#1589). Populated when sourceType === GOOGLE_DRIVE.
  /** Drive file id this FabFile was ingested from - the stable dedup key within a lake. */
  driveFileId?: string;
  /** Drive modifiedTime captured at ingest, for change detection on re-sync. */
  driveModifiedTime?: Date;
  /** Drive md5Checksum captured at ingest (native binaries only), for change detection. */
  driveMd5Checksum?: string;
  /** The data lake this file was ingested into (provenance). */
  sourceLakeId?: string;
  /** The OrgGoogleDriveConnection that ingested this file (provenance). */
  driveConnectionId?: string;

  // GitHub repository ingest provenance. Populated when sourceType === GITHUB.
  /** The OrgGitHubLakeConnection that ingested this file; the purge-by-source key. */
  githubConnectionId?: string;
  /** Repository-relative path at ingest: the re-sync identity key. */
  githubPath?: string;
  /** Git blob SHA at ingest: exact change detection on re-sync. */
  githubBlobSha?: string;

  /**
   * Curator rulings that this file is an older generation of some sibling, one per lake.
   *
   * The explicit half of the retrieval-time supersession collapse (see
   * `dataLakeService/supersession.ts`). That collapse derives supersession from a tiered PATH
   * identity key plus recency, which can only ever relate two files that already look like the
   * same source document - a curator looking at two documents that flatly contradict each other
   * has no way to say so, because they share no key. This is where that judgement lands, and
   * `partitionBySupersession` reads it as a tier above every derived one.
   *
   * Lake-scoped, because membership is: a file can belong to two lakes and a ruling made by one
   * lake's curator must not suppress it in the other. Keyed on `dataLakeId` - a later ruling in
   * the same lake replaces the earlier one rather than stacking.
   *
   * SUPPRESSION, NOT DELETION, exactly like the derived collapse: the member leaves ranking, not
   * the corpus, and `retrieve_knowledge_content` still reaches it by id or name. That is what
   * makes the ruling recoverable when a curator gets it wrong.
   */
  supersededInLakes?: LakeSupersession[];

  sessionId?: string; // For session summaries

  /** Soft-archive marker set when the file's data lake is archived (reversible). */
  archivedAt?: Date;

  /**
   * One entry per completion-notification channel that has claimed this file (#2027) - e.g.
   * `{ channel: 'slack', at }` once the "finished indexing" Slack reply is claimed. An atomic
   * per-channel claim guard, not just a record of when a post happened, so a redelivered or
   * concurrent vectorize-completion message never posts the same reply twice on the same channel.
   * Generalized (not `slackIndexNotifiedAt: Date`) so a future channel (Teams, email, webhook)
   * reuses this array instead of accreting its own per-channel timestamp field. See
   * `fabFileRepository.claimIndexNotification` and `notifySlackIndexingComplete.ts`.
   */
  dispatchedNotifications?: Array<{ channel: string; at: Date }>;

  /**
   * Non-destructive AI-edit history for binary Office documents (docx/xlsx). Absent for
   * files never AI-edited. Each edit appends an entry and repoints `filePath` at the new
   * version's bytes without deleting the prior key.
   */
  versions?: IFabFileVersion[];

  deletedAt?: Date;
}

export interface IFabFileDocument extends IFabFile, IShareableDocument {}

export const VECTORIZE_FAILURE_CAUSES = ['database', 'provider', 'stopped', 'credits', 'access', 'other'] as const;
export type VectorizeFailureCause = (typeof VECTORIZE_FAILURE_CAUSES)[number];

/** Causes only the owner can clear, which automatic repair therefore never retries. */
export const OWNER_ACTION_VECTORIZE_CAUSES: VectorizeFailureCause[] = ['credits', 'access'];

export const MAX_VECTORIZE_REPAIR_ATTEMPTS = 3;

export type VectorRepairGroupCount = {
  /** A stuck file with no stored cause counts as 'stopped'. */
  cause: VectorizeFailureCause;
  /** A repair is running right now. */
  running: boolean;
  /** No automatic try is left, or only the owner can act. */
  gaveUp: boolean;
  count: number;
  oldestAt: Date;
};

/** Age before a file still short of vectors counts as stuck rather than in flight. */
export const VECTOR_REPAIR_MIN_AGE_MS = 6 * 60 * 60_000;

/** The fields an owner Retry overwrites, as they were before it. */
export type VectorizeRetrySnapshot = Pick<
  IFabFile,
  | 'chunked'
  | 'chunkStallReason'
  | 'vectorizeFailureCause'
  | 'vectorizeRepairAttempts'
  | 'vectorizeRepairAttemptedAt'
  | 'vectorsPendingSince'
>;

/** A rescue is free unless the file was also refused for a reason only its owner can clear. */
export const isFreeRescue = (cause?: VectorizeFailureCause | null) =>
  !cause || !OWNER_ACTION_VECTORIZE_CAUSES.includes(cause);

export const hasChunkContent = (file: { vectorized?: boolean; chunkCount?: number | null }): boolean =>
  Boolean(file.vectorized) || (file.chunkCount ?? 0) > 0;

/**
 * Spread into the `$set` of EVERY update that rewrites a FabFile's bytes in place.
 *
 * A cached `extractedCharCount` describes the previous content, and a stale one makes the pre-send
 * attachment warning silent about a file that no longer fits - the failure that warning exists to
 * prevent. An AI edit growing a 4k file to 44k is the live case: the doc would still say 4,000 and the
 * dry-run would short-circuit to "fits".
 *
 * A shared fragment rather than a literal at each site, because the sites are the problem: the first
 * version of this fix covered only fabFileService/update and missed three live edit routes. A guard
 * test enumerates the rewrite sites and fails if one does not reference this.
 *
 * null, NOT undefined - Mongoose strips undefined from a `$set`, so the undefined form of this leaves
 * the stale number in place and only looks correct.
 *
 * Also clears the chunk-derived rollups (`chunkedCharCount`, `maxChunkCharLength`, `embeddedChunkCount`,
 * `embeddedCharCount`) and `serverTextHash`, the admission contract's fingerprint of the extracted text
 * (#1679): each is derived from the file's content, so a byte rewrite invalidates them. This patch
 * itself re-chunks nothing: the user edit paths queue a rebuild after it commits
 * (apps/client/server/files/rebuildPassagesAfterRewrite.ts), and any other rewrite site is re-stamped
 * only by the next Reprocess / Rebuild / converge pass. Leaving the rollups would grade lake health
 * (#1666) against the PREVIOUS content's chunks - reporting a reachability the current bytes do not
 * have; leaving the hash would let a stale fingerprint claim text the file no longer holds.
 *
 * `documentDate` / `documentDateSource` are deliberately NOT cleared: they describe the chunks still
 * being served, which a rewrite leaves in place, and the re-chunk that replaces those chunks
 * re-derives the pair (prepareFabFileChunks). Clearing them here would only render the old, still
 * accurately-dated passages undated. Pinned in fabFileExtractedCountInvalidation.test.ts.
 */
export const FAB_FILE_CONTENT_REWRITE_PATCH = {
  extractedCharCount: null,
  chunkedCharCount: null,
  maxChunkCharLength: null,
  embeddedChunkCount: null,
  embeddedCharCount: null,
  serverTextHash: null,
  // Content-derived like the rest: the stamp asserts "no text in this file" about bytes the rewrite
  // replaced. Leaving it would keep the rescue sweep's terminal guard closed against the new content.
  noExtractableTextAt: null,
  extractionRefusalReason: null,
} as const;

export interface IFabFileListItem {
  userId: string;
  fileName: string;
  mimeType?: string;
  parentId?: string;
  chunks?: string[];
  chunked?: boolean;
  vectorized?: boolean;
  system?: boolean;
}

export interface IFabFileListItemDocument extends IFabFileListItem, IShareableDocument {}

export interface IFabFileExtended extends IFabFileListItemDocument {
  enabled: boolean;
}

/** Minimal vector-bearing chunk shape returned for semantic search (no full doc hydration). */
export interface FabFileChunkVector {
  id: string;
  fabFileId: string;
  text: string;
  vector: number[];
  /**
   * The chunk's OWN model label, written beside its vector rather than summarized from the file.
   * The two data-lake cosine scans prefer it over `FabFile.embeddingModel` because the file label
   * is blank for a file whose chunks span two spaces, and no retrieval reader excludes a chunk on a
   * blank FILE label. Blank is not free at the file level though - lake-memory reachability and the
   * attachment scan's query-vector lookup both key on it (see stampChunkEmbeddingModel). The
   * attachment scan (`cosineSearch`) does not read this field and guards on vector width alone.
   */
  embeddingModel?: string | null;
}

export interface IFabFileChunkRepository extends IBaseRepository<IFabFileChunkDocument> {
  deleteManyByFabFileId(fabFileId: string): Promise<void>;
  /**
   * Every DISTINCT per-model retrieval index the given files' chunks can have documents in - the
   * union of `IFabFileChunk.retrievalIndexModel` (index residency, recorded per vectorize message)
   * and `IFabFileChunk.embeddingModel` (the file-complete readiness stamp). Both are needed:
   * residency alone misses chunks indexed before that field existed, and the stamp alone misses
   * every file whose vectorize never finished. Neither is FabFile.embeddingModel, which is only the
   * file's current/latest model and misses an index left by an earlier embed.
   */
  distinctRetrievalIndexModelsByFabFileIds(fabFileIds: string[]): Promise<string[]>;
  /**
   * The same fact as above, but resolved PER FILE: `{ [fabFileId]: models }`, omitting any file with
   * no model-bearing chunks. A per-model retrieval index needs the pairing, not the union - pairing
   * every file with every model seen across the batch issues one request per (file, model) cell, so
   * a two-model lake doubles its removal traffic and most of it matches nothing.
   */
  retrievalIndexModelsByFabFileIds(fabFileIds: string[]): Promise<Record<string, string[]>>;
  /** Record `retrievalIndexConfirmedModel` on chunks whose index write has come back successful. */
  confirmRetrievalIndexed(chunkIds: string[], model: string): Promise<void>;
  /**
   * Clear a stale `retrievalIndexConfirmedModel` for the given chunks under `model`. Needed
   * because a redelivered vectorize message can hit `indexChunks`' own per-batch rollback, which
   * deletes an OpenSearch document a PRIOR delivery already confirmed - without this, that chunk
   * would keep claiming residency for a document that no longer exists. Called with exactly the
   * chunks a delivery dispatched but did NOT get back as indexed.
   */
  clearRetrievalIndexConfirmed(chunkIds: string[], model: string): Promise<void>;
  /**
   * Clear `retrievalIndexConfirmedModel` for every chunk of the given files, under ANY model.
   * Called after a best-effort or strict index removal (archive, delete) actually drops the
   * files' documents from the external index - without this, a file's confirmed-resident stamp
   * survives the removal and `annResidentFabFileIds` keeps reporting it resident for documents
   * that are gone. Unlike `clearRetrievalIndexConfirmed`, this is keyed on the FILE, not on the
   * chunks a specific vectorize delivery dispatched, and clears every model at once because index
   * removal drops the file's documents wherever they were ever indexed.
   */
  clearRetrievalIndexConfirmedByFabFileIds(fabFileIds: string[]): Promise<void>;
  /**
   * The subset of `fabFileIds` whose chunks are confirmed RESIDENT in `model`'s external retrieval
   * index: every chunk EMBEDDED under that model carries a matching `retrievalIndexConfirmedModel`.
   *
   * All-or-nothing per file, and deliberately so - a file half of whose chunks are missing from
   * the index would serve half its content with no error anywhere, which is the failure this
   * answers. Files with no chunk embedded under `model` at all (they predate the feature, or were
   * never embedded with it) are simply absent.
   *
   * Denominator is `embeddingModel`, NOT `retrievalIndexModel`, despite the latter being the
   * smaller indexable field: `retrievalIndexModel` is only written when the self-host flag was
   * ALREADY on at write time, so a file straddling a rolling enable has chunks with neither field -
   * invisible to that count, and falsely reported fully resident. `embeddingModel` is stamped
   * unconditionally in the same transaction for every embeddable chunk (fabFileVectorize.ts), so it
   * cannot be skipped by the flag and is the true set this model was asked to cover.
   */
  annResidentFabFileIds(fabFileIds: string[], model: string): Promise<string[]>;
  bulkInsert(chunks: Omit<IFabFileChunkDocument, 'id'>[]): Promise<IFabFileChunkDocument[]>;
  findByFabFileId(fabFileId: string): Promise<IFabFileChunkDocument[]>;
  /**
   * The first `limit` chunks of one file as text only, ascending by insertion order.
   *
   * A separate read from `findByFabFileId`, which is unbounded and carries `vector` - the bulk of a
   * chunk row. Callers that want prose over a bounded sample must not pay for embeddings.
   */
  findChunkTextSample(fabFileId: string, limit: number): Promise<string[]>;

  /**
   * Ids of this file's chunks that still hold no vector - the resume set for a vectorize
   * fan-out that never happened or only half happened (see fabFileChunk.ts).
   */
  findVectorlessChunkIds(fabFileId: string): Promise<string[]>;
  /**
   * The file's vectorize rollup in ONE pass over its chunks (the `vector` fetch is unavoidable and
   * must not be paid twice per batch):
   *  - `terminalChunkCount`: chunks that have a vector OR are oversized past the context window
   *    (permanently unembeddable) - i.e. `vectorizedChunkCount`, recomputed from source (not `+=`) so
   *    an SQS redelivery of a partial-batch vectorize message is idempotent.
   *  - `embeddedChunkCount`/`embeddedCharCount`: only chunks that TRULY carry a vector (lake-health
   *    P3, #1666), because P3 asks whether content is FINDABLE; an oversized-unembeddable chunk counts
   *    toward terminal but not here. `embeddedCharCount` reflects only chunks whose `charLength` is present.
   */
  computeChunkVectorRollup(
    fabFileId: string,
    contextWindow: number
  ): Promise<{ terminalChunkCount: number; embeddedChunkCount: number; embeddedCharCount: number }>;
  /**
   * All four lake-health (#1666) file rollups in one pass over a file's chunks - the metadata
   * backfill's per-file input. `chunkedCharCount`/`maxChunkCharLength` cover all chunks;
   * `embeddedChunkCount`/`embeddedCharCount` cover only vector-bearing ones.
   */
  computeFileChunkRollups(fabFileId: string): Promise<{
    chunkedCharCount: number;
    maxChunkCharLength: number;
    embeddedChunkCount: number;
    embeddedCharCount: number;
  }>;
  /**
   * Label a file's still-UNLABELED, VECTOR-BEARING chunks with the model their vectors were
   * generated under. Never overwrites a label already written beside a vector, and never labels a
   * chunk that has no vector to attribute - see the implementation's notes on the mid-ingest model
   * split a blanket update used to hide, and on the oversized chunks an unscoped one mislabeled.
   */
  updateEmbeddingModel(fabFileId: string, embeddingModel: string): Promise<void>;
  /**
   * Distinct non-blank `embeddingModel` values across a file's VECTOR-BEARING chunks; >1 means its
   * vectors span two spaces, and EMPTY means nothing in the file has been embedded at all.
   */
  distinctEmbeddingModelsByFabFileId(fabFileId: string): Promise<string[]>;
  /**
   * How many VECTOR-BEARING chunks of this file still carry no `embeddingModel` - the rows
   * `updateEmbeddingModel` will fill. Read with `distinctEmbeddingModelsByFabFileId` to tell a
   * file with no vectors at all (label unknown) from one whose vectors are merely unlabeled yet
   * (label = the model about to stamp them); the distinct set is empty for both.
   */
  countUnlabeledVectorChunksByFabFileId(fabFileId: string): Promise<number>;
  /** One page of vector-bearing chunks missing `embeddingModel`, ascending by `_id` - backfill's keyset cursor. */
  findChunksMissingEmbeddingModel(options?: {
    limit?: number;
    afterChunkId?: string;
  }): Promise<Array<{ id: string; fabFileId: string; vectorLength: number }>>;
  /**
   * Atlas `$vectorSearch` over a bounded, already-eligibility-checked file subset for one embedding model.
   * `includeText: false` skips the chunk body (returned as '') for callers that only rank by score.
   */
  vectorSearch(
    fileIds: string[],
    queryVector: number[],
    model: string,
    options?: { limit?: number; includeText?: boolean }
  ): Promise<Array<{ id: string; fabFileId: string; text: string; score: number }>>;
  /** Whether `model`'s Atlas vector index exists and is queryable (cached; see atlasSearchIndex.ts). */
  getAtlasIndexStatus(model: string): Promise<{ queryable: boolean; status: string } | null>;
  /**
   * One page of vector-bearing chunks (id, fabFileId, text, vector, embeddingModel) for the given
   * files, ascending by `_id`. Skips chunks without a vector at the DB layer. Powers semantic
   * search (query embed -> cosine).
   *
   * Contract callers rely on: `_id` is unique, so the ordering is total and `afterChunkId` is
   * an exact cursor - paging a corpus never skips or duplicates a chunk, and the same inputs
   * always yield the same page. An implementation that returns an arbitrary `limit` rows
   * silently changes retrieval results, so ordering is part of the interface, not an optimization.
   */
  findVectorsByFabFileIds(
    fabFileIds: string[],
    options?: { limit?: number; afterChunkId?: string }
  ): Promise<FabFileChunkVector[]>;
  /**
   * One page of chunk fields for the given files, `vector` excluded, ascending by `_id` - same
   * exact-cursor contract as `findVectorsByFabFileIds`, and vectorless chunks included.
   *
   * The batched, vector-free counterpart of `findByFabFileId`, which is per-file and carries the
   * embedding - the overwhelming bulk of a chunk row. A consumer that plans over a whole lake
   * (token counts, text lengths, which model each chunk was embedded under) reads every chunk and
   * needs none of the vectors, so pulling them costs a lake's worth of embeddings over the wire to
   * compute a sum. Pair it with `findVectorsByFabFileIds` and join on `id` when the vectors are
   * actually wanted.
   */
  findChunkFieldsByFabFileIds(
    fabFileIds: string[],
    options?: { limit?: number; afterChunkId?: string }
  ): Promise<{ id: string; fabFileId: string; text: string; tokenCount?: number; embeddingModel?: string }[]>;
  /**
   * One page of chunk TEXT for a single file, ascending by `_id`, same exact-cursor contract as
   * `findVectorsByFabFileIds`. Returns vectorless chunks too - a text consumer that inherited the
   * vector filter would silently drop content.
   */
  findTextsByFabFileId(
    fabFileId: string,
    options?: { limit?: number; afterChunkId?: string }
  ): Promise<{ id: string; text: string }[]>;
  /** Every chunk of a file, vectorless included - lets a paging caller tell a whole file from a slice. */
  countByFabFileId(fabFileId: string): Promise<number>;
  /** One page of chunk ids still missing `charLength`, ascending by `_id` - backfill's keyset cursor. */
  findChunkIdsMissingCharLength(options?: { limit?: number; afterChunkId?: string }): Promise<string[]>;
  /** Server-side $strLenCP stamp of `charLength` on the given chunks; chunk text never leaves the DB. */
  backfillCharLengthByIds(chunkIds: string[]): Promise<number>;
  /** Sum of a file's chunks' charLength, unstamped chunks counted as 0. */
  sumChunkCharLengthByFabFileId(fabFileId: string): Promise<number>;
  /**
   * Of the given files, those with at least one chunk larger than `tokenThreshold` - i.e. files
   * whose passages predate the passage-target fix (a whole-document blob, not a ~512-token
   * passage). Returned worst-first (largest oversized chunk first) so a bounded rebuild wave
   * repairs the least-retrievable files first. Powers the lake "Rebuild passages" detection.
   */
  findUnderChunkedFabFileIds(fabFileIds: string[], tokenThreshold: number): Promise<string[]>;
  /**
   * Of the given ids, which have at least one row in fabfilechunks - one aggregate over the
   * `{fabFileId:1,_id:1}` index (mirrors `findUnderChunkedFabFileIds`), so a caller checking a
   * batch of candidates does not pay a per-id round trip. Built for the #2583 detection sweep: a
   * file whose id is NOT in the returned set, despite `vectorizedChunkCount > 0`, declares chunks
   * it does not have.
   */
  findFabFileIdsWithChunks(fabFileIds: string[]): Promise<Set<string>>;
}

/**
 * One lake's live file counts under the membership predicate.
 *
 * They ship together because a browse surface showing `total` is committing to LIST that many
 * files, and a prefix-keyed tag tree cannot list the `uncategorized` slice: those files carry the
 * lake's meta-tag but no tag under its `fileTagPrefix`, so no branch of the tree contains them.
 * Serving one without the other is what let a picker advertise 13 files above a tree totalling 12
 * (#2031). `uncategorized` is always <= `total`; the difference is what the tree's branches cover.
 */
export type DataLakeMembershipFileCounts = {
  /** Every member: the meta-tag arm OR the prefix arm. */
  total: number;
  /** Members with no tag under the lake's `fileTagPrefix`. 0 when the lake has no usable prefix. */
  uncategorized: number;
};

/**
 * One currently-live member of a lake. `createdAt` rides along because the membership change log
 * does not cover every join - the file-create doors record none - so a reader reconstructing
 * membership over time needs the file's birth to tell a member that sat through a window from one
 * that was uploaded into it.
 */
export type DataLakeLiveMember = {
  id: string;
  createdAt: Date;
};

/**
 * Identifies a data lake for file-membership matching. The predicate itself is
 * `buildDataLakeMembershipFilter` in `@bike4mind/database`; this type lives here so
 * `IFabFileRepository` can name it without the packages depending on each other.
 *
 * TWO membership models, both legitimate, discriminated so a consumer cannot silently get the
 * wrong one:
 *
 * - `owned` (DB lake): meta-tag OR (`fileTagPrefix` match AND the file is owned by the lake's
 *   CREATOR). The prefix is user-chosen and unique only per creator, so the ownership conjunct is
 *   what stops one lake's prefix from reaching another tenant's files.
 * - `registry` (hardcoded DATA_LAKES lake): meta-tag OR `fileTagPrefix`, with NO ownership arm.
 *   Such a lake is a shared knowledge base with many contributors and no creator to anchor to.
 *   Safe ONLY because the prefix is compile-time config - see the ownership-bypass note on
 *   `dataLakeTagPrefixes` in fabFileSearchQuery, which this replaces FOR PER-LAKE MEMBERSHIP only.
 *   That mechanism is still live and must not be removed: the multi-lake retrieval surfaces
 *   (semantic-search, the knowledge-base tools, ChatCompletionFeatures, and the tag-count prefix
 *   arms) pass it for a whole SET of lakes at once, which a single-lake scope cannot express.
 *
 * A discriminated union rather than an optional `creatorUserId` because the previous shape could
 * not express the registry model at all: the filter DEGRADED a creator-less scope to meta-tag-only,
 * which under-counted registry lakes and forced the browse path to hand-roll the correct predicate
 * at its own call site. The two then disagreed, violating the invariant stated on
 * `countDataLakeFilesByMembership` below.
 *
 * Always build these from the lake DOCUMENT (`owned`) or the hardcoded registry entry
 * (`registry`), never from request input: the prefix arm widens what the filter selects, and on
 * the lifecycle paths that means destroying files.
 */
export type DataLakeMembershipScope =
  | {
      kind: 'owned';
      datalakeTag: string;
      fileTagPrefix?: string | null;
      /** The lake's `createdByUserId` - the identity the prefix arm is anchored to. */
      creatorUserId?: string | null;
    }
  | {
      kind: 'registry';
      datalakeTag: string;
      /** From the hardcoded DATA_LAKES registry ONLY - never a user-supplied prefix. */
      fileTagPrefix?: string | null;
    };

/** Which members a whole-lake teardown may destroy; see `softDeleteByDataLakeTag`. */
export interface DataLakeTeardownScope {
  /** The lake's effective owners: only their files are destroyed. */
  ownerUserIds: readonly string[];
  /** Every other lake whose membership rule could hold an owner's file. A file any of them holds is kept. */
  otherLakes: readonly DataLakeMembershipScope[];
}

/**
 * A file a delete/restore lifecycle sweep flipped in or out of the counted set, carrying just
 * enough to attribute the storage-quota delta to its own owner: lake membership has no ownership
 * conjunct on the meta-tag arm (a contributor's file is a full member of someone else's lake), so
 * a sweep spanning several owners' files cannot be billed to one user.
 */
/** A row's owner and charge fields: what findChargeState and commitContentRewrite's pre-image return. */
export type FabFileChargeState = {
  userId: string;
  organizationId?: string;
  fileSize?: number;
  storageChargedAt?: Date;
  status?: string;
  createdAt?: Date;
};

export interface DataLakeSweptFile {
  id: string;
  userId: string;
  /** The owning org (FabFile.organizationId); absent = personal. Routes the delta via storageOwnerOf. */
  organizationId?: string;
  /** Charged bytes (`chargedBytes`), not the raw `fileSize`: 0 for a row that was never charged. */
  fileSize: number;
}

/**
 * The lake arms an attachment resolution may add to its CASL scope. Server-supplied only - a
 * `creatorUserId` inside a membership scope widens what the query matches, so a value reaching this
 * from request input would let a caller name any user and read their files. Same contract as
 * `IFabFileRepository.search`'s `lakeMemberships` (fabFileSearchQuery.ts).
 *
 * All three fields optional and an absent object means "no lake arms": the fail-safe direction for
 * every door that cannot resolve its buckets is to omit them, never to widen.
 */
export interface AttachmentLakeAccess {
  lakeMemberships?: DataLakeMembershipScope[];
  dataLakeTags?: string[];
  dataLakeTagPrefixes?: string[];
  /**
   * Set by a door whose lake resolution FAILED, to separate "this caller has no lake arms" from
   * "we could not work out what they have". Both produce the same empty buckets, and a consumer
   * that cannot tell them apart reports an outage as a clean deny - which, on a path that picks
   * an input and then bills for the result, means quietly using a different file than the caller
   * named. Mirrors the omitted-not-zero treatment of `excludedByAccessCount` (#3055).
   *
   * Never widens anything: consumers must fail closed on it, never fall back to a wider read.
   */
  resolutionFailed?: boolean;
}

/**
 * One lake member as the MEMBERSHIP dimension reads it (#2245): who is in the lake, by which arm,
 * what identifies the document, and how confidently two copies can be called identical.
 *
 * Structurally satisfies `LakeMembershipMemberInput`, which is the point - every consumer feeds
 * these rows straight into `buildDuplicateGroups` / `summarizeLakeMembership`. Declared once so the
 * lake-wide scan and the per-name sibling lookup cannot drift on what they project; a field added to
 * one aggregation and not the other is what silently sends the refinement down a weaker tier.
 */
export interface LakeMembershipMemberRow {
  fabFileId: string;
  fileName?: string;
  // Tri-state is preserved deliberately: `null` ("chunked, no extractable text") must not be
  // confused with an absent hash, and NEITHER proves identity. See isFingerprint.
  serverTextHash: string | null;
  fileSize: number | null;
  createdAt: Date | null;
  /**
   * The uploader. Neither membership arm carries an ownership conjunct, so a same-name group can
   * span contributors and the repair arm gates removal on that - see DuplicateGroupMember.userId.
   */
  userId: string | null;
  arm: MembershipArm;
  /**
   * The two stronger source-identity signals, read only to split a same-name group (#2238).
   *
   * Neither is a "has a folder" / "is from Drive" flag. `relativePath` in particular is populated on
   * ordinary single-file uploads too - the lake wizard's flat picker sets it to
   * `webkitRelativePath || file.name` - so only the folder it RESOLVES to counts, which is
   * `sourceIdentityKeyFor`'s call to make and no reader of this row's. A row where neither signal
   * denotes anything falls to the file-name tier this report used before they existed.
   */
  relativePath: string | null;
  driveFileId: string | null;
}

/**
 * The model interface for the FabFile model.
 *
 * Defines the database methods that are available on the FabFile model.
 */
/**
 * The FabFile fields the lake-memory read projects, and nothing else. Exists so the read can be
 * projected: these are a handful of scalars, while a FabFile document carries a `tags` array of
 * arbitrary objects, a `versions` subdocument array and a Mixed `sourceMetadata` of no fixed size -
 * all of it hydrated per id by the unprojected reader this replaces.
 *
 * `createdAt` is the one field the citability predicate does NOT read: lake memory dates a recalled
 * belief by the document it came from, so the model can weigh two sources that disagree (#1501). It
 * is optional here because a projected row is not a hydrated document - a caller building one of
 * these to test the predicate owes nothing about a field the predicate ignores, and the dating
 * resolver already treats a missing date as unknown.
 */
export type CitableFabFileFields = Pick<
  IFabFileDocument,
  | 'id'
  | 'deletedAt'
  | 'archivedAt'
  | 'chunkCount'
  | 'vectorizedChunkCount'
  | 'embeddingModel'
  | 'fileName'
  | 'vectorized'
> &
  Partial<Pick<IFabFileDocument, 'createdAt'>>;

/**
 * The citability projection plus `tags`, for a reader that must decide reachability AND identify
 * which lake document a file is - the embedding-comparison capture joins its corpus to ground truth
 * by a tag on the file, so it cannot answer with the scalars alone.
 *
 * Deliberately NOT folded into `CitableFabFileFields`. `tags` is the array of arbitrary objects that
 * projection exists to leave behind, and its caller is the lake-memory recall path, which reads a row
 * per cited source on every chat turn that touches a lake. Widening it to serve a script that runs
 * once per capture would move that cost onto the hot path.
 */
export type CitableFabFileFieldsWithTags = CitableFabFileFields & Pick<IFabFileDocument, 'tags'>;

export interface IFabFileRepository extends IBaseRepository<IFabFileDocument> {
  shareable: IShareableStaticMethods<IFabFileDocument>;
  getAccessibleFiles: (
    fabFileIds: string[],
    scope: Record<string, unknown>,
    lakeAccess?: AttachmentLakeAccess
  ) => Promise<IFabFileDocument[]>;

  /**
   * Persist the chunk-policy outcome for a file (#1662): the effective target its current chunks
   * were built with, plus the cross-lake conflict report (`null` clears a now-resolved conflict).
   * One atomic $set so the recorded target and the conflict decided from it can never disagree.
   */
  setChunkPolicyConflict(
    fabFileId: string,
    chunkedPassageTokenTarget: number,
    conflict: FabFileChunkPolicyConflict | null
  ): Promise<void>;

  /**
   * Guarded-write ownership check for `chunkFabfile` (#1802 Phase 2): matches on BOTH `_id` and
   * `chunkClaimedAt` so a stale-claim takeover mid-run is caught via MongoDB's write-conflict
   * detection rather than a transaction-isolation READ (`withTransaction` configures no read
   * concern, and the competing CAS commits outside any transaction). `chunkClaimedAt` itself is
   * written back unchanged - the release CAS later matches on this run's exact original stamp - but
   * the write ALSO stamps `chunkClaimConfirmedAt` so it is never a byte-for-byte no-op: verified
   * against a real replica set that an update matching-and-writing only the SAME value can be
   * silently elided (no conflict raised, stale match succeeds), so a genuinely-changing field is
   * required for the write-conflict detection this depends on to actually fire. Returns `false`
   * when `chunkClaimedAt` no longer matches: a successor already reassigned this file's claim, and
   * the caller must abort before any further write.
   */
  confirmChunkClaim(fabFileId: string, chunkClaimedAt: Date): Promise<boolean>;

  /**
   * Find all files for a user.
   * @param userId - The ID of the user.
   * @returns A promise that resolves to an array of files.
   */
  findByUserId(userId: string): Promise<IFabFileDocument[]>;

  /** One newest-first page of the user's own live, unarchived files; see FabFileRepository. */
  listOwnedBeforeId(
    userId: string,
    options: { beforeId?: string; limit: number; search?: string }
  ): Promise<{ data: IFabFileDocument[]; hasMore: boolean }>;

  /**
   * Sum the charged `fileSize` of a user's non-deleted PERSONAL files (no `organizationId`; org-owned
   * rows count toward the org, see storageOwner.ts), via an aggregate so no documents are hydrated.
   * A missing or null `fileSize` counts as 0.
   * @param userId - The ID of the user.
   * @returns A promise that resolves to the total size in bytes.
   */
  sumFileSizeByUserId(userId: string): Promise<number>;

  /** The org counter's truth: charged `fileSize` of the non-deleted rows stamped with `organizationId`. */
  sumFileSizeByOrganizationId(organizationId: string): Promise<number>;

  /**
   * The same charged rows `sumFileSizeByUserId` sums, grouped by provenance (see StorageUsageGroup).
   * `maxTimeMS` bounds the aggregate for users with very large file counts.
   */
  summarizeChargedStorageByUserId(userId: string, options?: { maxTimeMS?: number }): Promise<StorageUsageGroup[]>;

  /**
   * The rows `sumFileSizeByOrganizationId` sums, grouped by uploader (`userId`), largest first and
   * capped at `limit` groups. `maxTimeMS` bounds the aggregate for orgs with very large file counts.
   */
  summarizeChargedStorageByOrganizationId(
    organizationId: string,
    options: { limit: number; maxTimeMS?: number }
  ): Promise<OrganizationStorageUploaderGroup[]>;

  /**
   * The live row's stored charge fields (see isStorageCharged in storageCharge.ts). Null when gone.
   */
  findChargeState(id: string): Promise<FabFileChargeState | null>;

  /**
   * The atomic write of a content rewrite: `$set`s `set` plus `storageChargedAt = now` on the live
   * row matching `{ _id: id, ...filter }`, and returns the PRE-image's charge fields, or null when
   * the filter missed. Accounting lives in fabFileService/rewriteStorage.ts; call it, not this.
   */
  commitContentRewrite(
    id: string,
    set: Record<string, unknown>,
    filter?: Record<string, unknown>
  ): Promise<FabFileChargeState | null>;

  /**
   * Find a file by its ID and the user's ID.
   * @param id - The ID of the file.
   * @param userId - The ID of the user.
   * @returns A promise that resolves to the file.
   */
  findByIdAndUserId(id: string, userId: string): Promise<IFabFileDocument | null>;

  /**
   * Find all files in the given IDs.
   * @param ids - The IDs of the files.
   * @returns A promise that resolves to an array of files.
   */
  findAllInIds(ids: string[]): Promise<IFabFileDocument[]>;

  /**
   * Like findAllInIds, but returns only the files the given user may access - owner,
   * user-share, group-share, or global-read. For engine callers (@bike4mind/services)
   * that hold only a userId and have no req.ability, so a caller-supplied FabFile id
   * for a file they cannot see is never presigned or fed to a provider. The predicate
   * must stay in sync with the CASL FabFile read rule (packages/database/src/utils/
   * ability.ts) and buildOwnershipConditions.
   * @param ids - The IDs of the files.
   * @param access - The caller's userId and (optional) group ids.
   */
  findAccessibleInIds(
    ids: string[],
    access: { userId: string; userGroups?: string[] },
    lakeAccess?: AttachmentLakeAccess
  ): Promise<IFabFileDocument[]>;

  /**
   * Find files by ID with the heavy and URL-bearing fields projected out, for
   * callers that need to know what a file IS without loading or linking to it.
   * Includes soft-deleted files, so a still-referenced deleted attachment stays
   * visible as such. Capped; `hasMore` reports truncation rather than hiding it.
   * @param ids - The IDs of the files.
   * @param cap - Maximum rows to return.
   */
  findMetadataByIds(ids: string[], cap?: number): Promise<{ data: IFabFileDocument[]; hasMore: boolean }>;

  /**
   * As `findMetadataByIds`, for the files a session currently holds (excludes
   * soft-deleted). Capped; `hasMore` reports truncation rather than hiding it.
   * @param sessionId - The session whose files to list.
   * @param cap - Maximum rows to return.
   */
  findMetadataBySessionId(sessionId: string, cap?: number): Promise<{ data: IFabFileDocument[]; hasMore: boolean }>;

  /**
   * Delete many files in the given IDs.
   * @param ids - The IDs of the files.
   * @returns A promise that resolves to void.
   */
  deleteManyInIds(ids: string[]): Promise<void>;
  /**
   * Soft-delete the given ids, scoped to BOTH an owner and an upload batch, in one write. Exists for
   * the upload-complete cleanup of browser-failed presign orphans: the scope is the security
   * property (a stale or retried client sending stray ids must not be able to delete the caller's
   * other files), and doing it as one `updateMany` rather than two queries per id keeps a large
   * failure list from timing the request out before the batch is finalized. Returns how many rows
   * were actually deleted.
   */
  softDeleteByIdsForUserBatch(ids: string[], userId: string, batchId: string): Promise<number>;

  /**
   * Find all files in the given IDs.
   * @param ids - The IDs of the files.
   * @returns A promise that resolves to an array of files.
   */
  findAllByIds(ids: string[], options?: { includeDeleted?: boolean }): Promise<IFabFileDocument[]>;
  /** Grant cleanup includes tombstones and files detached from the source notebook. */
  findSharingGrantFilesBySession(sessionId: string, userId?: string): Promise<IFabFileDocument[]>;
  /**
   * One ascending-by-`_id` page of these ids (live rows only, summary fields only), resuming strictly
   * after `afterId`. `hasMore` is true when a row exists past the page.
   */
  findPageByIds(
    ids: string[],
    options: { afterId?: string; limit: number }
  ): Promise<{ data: IFabFileDocument[]; hasMore: boolean }>;
  /**
   * One ascending-by-`_id` page of a lake's live members (not deleted, not archived), resuming
   * strictly after `afterId`. Same membership, liveness and session-summary exclusion as the Data
   * Lake viewer's browse, so pending uploads are listed. Projects the summary fields plus the per-file index state
   * `classifyIngestionStatus` reads. A malformed `afterId` returns an empty page.
   */
  findLakeMemberPage(
    scope: DataLakeMembershipScope,
    options: { afterId?: string; limit: number }
  ): Promise<{ data: IFabFileDocument[]; hasMore: boolean }>;
  /**
   * Existence only: which of these ids still resolve to a file. Projects `_id` and nothing else -
   * the alternative, `findAllByIds`, hydrates a full mongoose document per id (`tags`, `versions`,
   * Mixed `sourceMetadata` included) to answer a question about existence.
   */
  findExistingIdsByIds(ids: string[]): Promise<string[]>;
  /**
   * As `findExistingIdsByIds`, but a soft-deleted row counts as existing. The two answer different
   * questions and a caller must pick deliberately: this one is "is there a row at all", which is the
   * only safe basis for destroying a reference to it, because a soft delete is recoverable (a lake
   * teardown soft-deletes its files and `restoreDeletedDataLake` revives them). Use the filtered
   * sibling when the question is reachability - whether the document can be read right now.
   */
  findExistingIdsIncludingDeletedByIds(ids: string[]): Promise<string[]>;
  /** Just the projected lake-memory fields - the citability predicate's, plus the date - see `CitableFabFileFields`. */
  findCitableFieldsByIds(ids: string[]): Promise<CitableFabFileFields[]>;
  /** The same projection plus `tags`, for a caller that also needs lake identity - see `CitableFabFileFieldsWithTags`. */
  findCitableFieldsWithTagsByIds(ids: string[]): Promise<CitableFabFileFieldsWithTags[]>;

  /** Find every non-deleted file belonging to a data-lake ingest batch (source for the post-upload taxonomy analysis job). */
  findByBatchId(batchId: string): Promise<IFabFileDocument[]>;

  /** Every non-deleted file an in-chat tool generated in the given session (`FabFileSourceType.TOOL_GENERATED`). */
  findToolGeneratedBySessionId(sessionId: string): Promise<IFabFileDocument[]>;

  /**
   * Atomic per-channel claim: appends a `dispatchedNotifications` entry for `channel` only if one
   * does not already exist, succeeding only for the FIRST caller. The redelivery-safety primitive
   * for a completion notification (#2027 introduced it for `'slack'`) - a redelivered or
   * concurrent vectorize-completion message for the same file must post that channel's reply at
   * most once. Mirrors `dataLakeBatchRepository.claimFileStatus`'s shape.
   */
  claimIndexNotification(fabFileId: string, channel: string): Promise<boolean>;

  /**
   * Search for files.
   * @param userId - The ID of the user.
   * @param search - The search term.
   * @param filters - The filters to apply.
   * @param pagination - The pagination options.
   * @param order - The order to apply.
   * @returns A promise that resolves to an array of files.
   */
  search: (
    userId: string,
    search: string,
    filters: {
      tags?: string[];
      type?: FabFileTypeFilter;
      shared?: boolean;
      curated?: boolean;
      /** Only files saved by a generation tool (tagged GENERATED_ASSET_TAG); ANDed with `tags`. */
      generated?: boolean;
      /** Only files NOT saved by a generation tool; the complement of `generated`. */
      uploaded?: boolean;
      /** Only generated files whose `sourceMetadata.generation.modelId` is exactly this. */
      generationModelId?: string;
      fileIds?: string[]; // EXCLUDE these ids ($nin)
      restrictToFileIds?: string[]; // ALLOW-list ($in); present (incl. []) = hard restriction, [] matches nothing
    },
    pagination: { page: number; limit: number },
    order: { by: 'createdAt' | 'fileName' | 'fileSize'; direction: 'asc' | 'desc' },
    options?: {
      textSearch?: boolean;
      includeShared?: boolean;
      userGroups?: string[]; // Required when includeShared is true - user's group IDs for org-level sharing
      dataLakeTags?: string[]; // Include files tagged with these datalake: meta-tags
      dataLakeTagPrefixes?: string[]; // OPEN static-registry prefixes (e.g. 'opti:') — ownership-bypass by design
      restrictToDataLake?: boolean; // Single-lake view: return ONLY this lake's files, not all owned files
      admitFileIds?: string[]; // With restrictToDataLake: attached files admitted beside the lake arms, still access-checked
      /**
       * One arm per lake's membership scope, matching the whole-lake writes exactly. Server-
       * supplied only: each scope names the creator whose OWNED files its prefix arm matches, so
       * it must never be read from request input.
       */
      lakeMemberships?: DataLakeMembershipScope[];
      skipOwnership?: boolean; // Allow-list-as-authority: skip the ownership predicate; ignored unless restrictToFileIds is present
      excludeContent?: boolean; // Exclude heavy fields (content, chunks, vector) for list queries
      excludeFilenameMarkers?: string[]; // Generic retrieval exclusion: leading word-boundary marker match (see @bike4mind/utils/retrievalExclusion)
      vectorizedOnly?: boolean; // Restrict to files with chunk content (hasChunkContent)
      /**
       * NARROW to the files carrying no tag under ANY of these lake prefixes - an
       * "Uncategorized" bucket. Never widens, so it means nothing without `restrictToDataLake`.
       * See buildFabFileSearchQuery.options.lacksContentPrefixTags.
       */
      lacksContentPrefixTags?: string[];
      /**
       * Opts back into `supersededInLakes`, `select: false` on the schema by default. Only the
       * curator-supersession collapse's own callers should pass this - see
       * buildFabFileSearchQuery.options.includeSupersessionRulings.
       */
      includeSupersessionRulings?: boolean;
    }
  ) => Promise<{ data: IFabFileDocument[]; hasMore: boolean; total: number }>;

  /**
   * Execute a pre-built search query (thin executor - no business logic).
   * @param query - Pre-built MongoDB query from buildFabFileSearchQuery().
   *                The builder inflates query.limit by +1 over the page size to
   *                detect hasMore; executeSearch trims the result back to pageSize.
   * @param pageSize - The caller's requested page size (number of items returned to user).
   */
  executeSearch: (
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
  ) => Promise<{ data: IFabFileDocument[]; hasMore: boolean; total: number }>;

  /**
   * Count a user's live files carrying one tag. Matches the WHOLE name, case-insensitively - a
   * `test` tag does not count files tagged `testing`. Excludes soft-deleted files, unlike the
   * write paths that keep tag names in step.
   */
  countByUserIdAndTag(userId: string, tag: string): Promise<number>;

  /**
   * Count the number of files by tag for a user. Widens to shared/group/data-lake files when
   * options are supplied. `excludePersonalShares` additionally drops a file merely shared 1:1
   * with the user - see buildOwnershipConditions (packages/database) for the full why and which
   * kind of caller should or should not opt in.
   * @param userId - The ID of the user.
   * @returns A promise that resolves to the number of files.
   */
  countFilesByTagForUser(
    userId: string,
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      excludePersonalShares?: boolean;
    }
  ): Promise<{ tag: string; count: number }[]>;

  /**
   * Count tags matching specific prefixes across data-lake-accessible files.
   * Used by the Data Lake Explorer to build the tag tree without fetching all articles.
   */
  countDataLakeTagsByPrefix(
    userId: string,
    tagPrefixes: string[],
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      restrictToDataLake?: boolean;
    }
  ): Promise<{ tag: string; count: number; fileCount: number }[]>;

  /**
   * Count unique data-lake FILES (not tag occurrences) under the same scoping as
   * countDataLakeTagsByPrefix. Returns the combined unique total plus a per-prefix
   * breakdown. Used to render truthful KB-article counts on the /opti surfaces.
   */
  countDataLakeUniqueFilesByPrefix(
    userId: string,
    tagPrefixes: string[],
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
    }
  ): Promise<{ total: number; byPrefix: Record<string, number> }>;

  /**
   * Count unique files per root tag namespace for a user. GET /api/files/tags/counts calls
   * countFilesByTagForUser twice with two different scopes; this must move in lockstep with
   * that route's NARROWED (excludePersonalShares:true) call specifically, or a namespace's size
   * disagrees with its tag count. Omitting the scope counts owned files only.
   */
  countUniqueFilesByNamespaceForUser(
    userId: string,
    options?: {
      userGroups?: string[];
      dataLakeTags?: string[];
      dataLakeTagPrefixes?: string[];
      excludePersonalShares?: boolean;
    }
  ): Promise<{ namespace: string; fileCount: number }[]>;

  /**
   * Claim ONE live file a user owns that still carries `tag`, rewrite that tag on it (renamed to
   * `newTag`, or stripped when `newTag` is null), and return the file as it looked BEFORE the
   * rewrite. Null when no unclaimed file is left.
   *
   * The claim shape the bulk tag doors need to keep their membership audit honest. `removeTagByUserId`
   * and `updateTagsByUserId` report one aggregate count for the whole user, so two concurrent
   * rename/delete requests reading the same snapshot would each mint the same per-file membership
   * events even though only one of them moved anything. Here the write itself picks the file, so a
   * returned pre-image is a transition this caller actually caused.
   *
   * Matches the WHOLE name case-insensitively, by the SAME anchored/escaped regex those two writes
   * use, so a claim loop and the bulk mop-up behind it cannot act on different file sets. Excludes
   * soft-deleted files, unlike those writes: one is already outside every lake read, so an event for
   * it would double-report against the delete door's own.
   *
   * `excludeIds` is what bounds the caller's loop - a case-only rename (`foo:` -> `Foo:`) still
   * matches the case-insensitive filter after the rewrite, so the caller must exclude what it has
   * already claimed. Projected to the fields the membership predicate reads.
   */
  claimTagRewriteByUserId(
    userId: string,
    tag: string,
    newTag: string | null,
    excludeIds?: readonly string[]
  ): Promise<Pick<IFabFileDocument, 'id' | 'userId' | 'tags'> | null>;

  /**
   * Strip one tag name off every file a user owns, so deleting a tag document cannot leave the
   * name orphaned on the files that carried it. Matches the WHOLE name, case-insensitively, and
   * removes every occurrence - including a name a file carries twice.
   *
   * Includes SOFT-DELETED files, unlike most reads here: a soft-deleted file that kept the name
   * would resurrect a tag that no longer exists the moment it is undeleted. Also clears
   * `primaryTag` where it named the removed tag.
   *
   * Scoped to files the user OWNS. A file shared to them but owned by someone else keeps the
   * name, which is correct - one user's tag edit must not rewrite another user's file.
   *
   * @returns files modified by the tag removal (not tags removed, and not counting the
   * `primaryTag` sweep).
   */
  removeTagByUserId(userId: string, tag: string): Promise<number>;

  /**
   * Rename one tag on every file a user owns, so renaming a tag document cannot leave the old name
   * orphaned on the files that carried it. Matches the WHOLE name, case-insensitively, and renames
   * EVERY occurrence in a file's tags array rather than only the first. Includes soft-deleted files
   * and carries `primaryTag` across, for the same reasons as `removeTagByUserId`.
   *
   * May leave a file carrying `newTag` twice - once from the rename and once because it already
   * had that tag. The caller resolves it with `dedupeTagByUserId`; doing both in one write would
   * mean rewriting the whole array and losing the element-level concurrency this buys.
   *
   * @returns files modified by the rename (not the `primaryTag` sweep).
   */
  updateTagsByUserId(userId: string, tag: string, newTag: string): Promise<number>;

  /**
   * Collapse a repeated tag name to a single entry on every file of a user's that carries it more
   * than once, normalizing the survivor to `name`'s casing. Keeps the FIRST occurrence and its
   * other fields (`strength`, and anything this schemaless array happens to hold).
   *
   * The companion to `updateTagsByUserId`: renaming in place is what creates the duplicate, when a
   * file already carried the target name.
   *
   * @returns the number of files that actually had a duplicate to collapse.
   */
  dedupeTagByUserId(userId: string, name: string): Promise<number>;

  /**
   * Atomically remove every tag matching one of `tagNames` (exact names) from one file's
   * tags array, and clear `primaryTag` if it named one of them. Uses `$pull`, so concurrent
   * removals of DIFFERENT tags on the same file don't clobber each other the way a
   * read-filter-write `$set: { tags }` would. Absent names are a no-op (idempotent).
   *
   * Matching is case-SENSITIVE, unlike its `pushTagsByFabFileId` counterpart: names must be
   * given exactly as stored, resolved from the loaded document rather than from user input.
   * Passing a user's `foo` against a stored `Foo` removes nothing and reports no error.
   * @param fabFileId - The ID of the file.
   * @param tagNames - The exact tag names to remove. Empty is a no-op.
   * @returns 1 when a named tag was actually present and removed, 0 otherwise - the write is
   * filtered on the tag being there, so an unmatched pull neither reports a modification nor
   * moves `updatedAt`. Callers may read this as "a tag was removed"; the lake membership audit
   * trail does, to tell a real removal from the losing half of two concurrent ones.
   */
  pullTagsByFabFileId(fabFileId: string, tagNames: string[]): Promise<number>;

  /**
   * Restamps a live file's owning org (unset when `nextOrganizationId` is undefined, so the file
   * bills its uploader again), but only while the stamp, the fields `chargedBytes` reads, and the set
   * of stored tag names the owner was derived from still equal `expected`. Returns false when a
   * concurrent write moved any of them, so the caller can re-read instead of moving a stale byte
   * count between counters or stamping an owner a concurrent tag write already changed. See
   * reassignStorageOwner in b4m-core/services/src/fabFileService/reassignStorageOwner.ts.
   */
  setOwnerOrganizationIfUnchanged(
    fabFileId: string,
    expected: Pick<IFabFileDocument, 'organizationId' | 'fileSize' | 'storageChargedAt' | 'status' | 'tags'>,
    nextOrganizationId: string | undefined
  ): Promise<boolean>;

  /**
   * Atomically add each of `tagNames` to one file's tags array, skipping any already present.
   * The add counterpart to `pullTagsByFabFileId`: one filtered `$push` per name, so concurrent
   * adds of DIFFERENT tags on the same file don't clobber each other and a re-add is a no-op
   * rather than a duplicate.
   *
   * Presence is compared by EXACT name, matching the pull half and the read path (which admits
   * a tag by exact `$in`), and a new name is stored with the caller's casing, never lowercased.
   * Case-insensitive matching here would be wrong, not merely stricter: a file carrying some
   * other casing of a lake's meta-tag is not a member of that lake, so the canonical tag has to
   * be insertable alongside it. Callers that want case-insensitive semantics resolve the stored
   * spelling from the document first, as the tag-toggle path does. A filter is not a unique
   * index, so two SIMULTANEOUS adds of one name can both pass; `pullTagsByFabFileId` removes both.
   * @param fabFileId - The ID of the file.
   * @param tagNames - Tag names to add, deduplicated. Empty is a no-op.
   * @param strength - Relevance weight stored on each new tag. Defaults to 0; the data-lake
   * membership meta-tag is written at 1.
   * @returns The number of tags actually inserted. Unlike the pull half this IS meaningful: a
   * name already present fails its filter, so it neither counts nor bumps updatedAt.
   */
  pushTagsByFabFileId(fabFileId: string, tagNames: string[], strength?: number): Promise<number>;

  /**
   * Record, or replace, one lake's curator ruling that `fabFileId` is superseded by a sibling.
   *
   * Keyed on `(fabFileId, dataLakeId)` and idempotent on it: re-ruling in the same lake overwrites
   * in place, so the array holds at most one entry per lake and a double-click cannot mint two.
   * Returns false when no file matched.
   *
   * Nothing here validates that the winner is a member of the lake, or that it even exists - the
   * door (`applyCorpusAction`) does, and `partitionBySupersession` independently declines to honor
   * a ruling whose winner is not in the scoped set. Both matter: the door refuses a bad ruling at
   * write time, the collapse refuses to act on one that went bad afterwards.
   */
  // Optional, unlike the rest of this interface's mutation methods: IFabFileRepository is
  // exported, and an external implementer written before #3046 has no reason to have these two.
  // Marking them optional keeps that implementer source-compatible - every internal caller that
  // actually needs them (applyCorpusAction) requires them locally via `Required<Pick<...>>`
  // instead of leaning on this interface being universally implemented.
  setLakeSupersession?(fabFileId: string, entry: LakeSupersession): Promise<boolean>;
  /** Drop one lake's ruling, restoring the file to ranking. Returns whether a ruling was removed. */
  clearLakeSupersession?(fabFileId: string, dataLakeId: string): Promise<boolean>;
  /**
   * The id `fabFileId` is ruled superseded-by, for `dataLakeId` only, or null when there is no such
   * file or no such ruling. `supersededInLakes` is `select: false` on the schema, so this is the
   * write-time cycle-detection walk's own explicit opt-in - `findById` alone no longer surfaces it.
   */
  getLakeSupersessionWinner?(fabFileId: string, dataLakeId: string): Promise<string | null>;
  /**
   * Which of `fabFileIds` carry a curator supersede ruling for `dataLakeId`, as a subset of the
   * input. The batched read behind the findings list's "Return to ranking"; `supersededInLakes` is
   * `select: false`, so this opts in explicitly rather than leaning on a plain find.
   */
  listLakeSupersededIds?(fabFileIds: string[], dataLakeId: string): Promise<string[]>;

  /**
   * The single-name variant of `pushTagsByFabFileId` that returns the PRE-IMAGE of the file the
   * push landed on, or null when the name was already present (the filtered push matched nothing).
   *
   * Exists because a count cannot answer the question the lake membership audit asks. `1` says the
   * lake's meta-tag was absent and is now there; it does NOT say the file joined the lake, because
   * a creator-owned file carrying a tag under the lake's `fileTagPrefix` is already a member
   * through that arm. Only the document the winning write saw settles that, and reading it in a
   * separate query would race a concurrent writer.
   *
   * Same exact-name, case-SENSITIVE presence test and the same non-lowercasing store as the
   * multi-name half - read its note on why case-insensitivity here would be wrong.
   */
  pushTagReturningPriorState(
    fabFileId: string,
    tagName: string,
    strength?: number
  ): Promise<Pick<IFabFileDocument, 'userId' | 'tags'> | null>;

  /**
   * Bulk-writes each file's full tags array in a single round trip via bulkWrite, instead of
   * one findOneAndUpdate per file. Used by applyTaxonomySuggestions, where a batch can hold
   * thousands of files and one write per file risks exceeding the caller's request timeout.
   *
   * Optimistic concurrency: each op is additionally filtered on `expectedTags`, the exact
   * array the caller read before computing `tags`. If another writer (a direct tag edit, a
   * lake-membership tag pull, a concurrent apply) changed the file's tags since that read, the
   * filter no longer matches and this op is a silent no-op instead of clobbering the
   * concurrent change - the caller's merge logic ran against stale data, so writing it would
   * be wrong regardless of what it computed.
   * @param updates - Each file's id, its complete resolved tags array, and the tags snapshot
   * the resolution was computed from.
   * @returns Number of documents modified (may be less than `updates.length` - see above).
   */
  bulkUpdateTags(
    updates: {
      id: string;
      tags: { name: string; strength: number }[];
      expectedTags: { name: string; strength: number }[];
    }[]
  ): Promise<number>;

  /**
   * Find files by content hashes for a given user (deduplication).
   * @param userId - The ID of the user.
   * @param hashes - Array of SHA-256 content hashes to look up.
   * @returns Files matching any of the provided hashes.
   */
  findByContentHashes(userId: string, hashes: string[]): Promise<IFabFileDocument[]>;
  /**
   * Files in a lake matching any hash, by META-TAG ONLY - deliberately narrower than the
   * `DataLakeMembershipScope` the rest of the lifecycle family takes. Its callers act on the
   * answer destructively (the unarchive dedup soft-deletes, recoverably, the losing copy) or by
   * skipping a caller's upload, and every re-upload path that matters writes the meta-tag, so
   * admitting a prefix match here would risk the wrong file for no gain.
   */
  findByContentHashesInDataLake(hashes: string[], datalakeTag: string): Promise<IFabFileDocument[]>;
  /**
   * Files in a lake whose SERVER-VERIFIED extracted-text hash matches (META-TAG ONLY, mirroring
   * findByContentHashesInDataLake). The acquisition queue's "the lake already holds this text"
   * check (#1671): `serverTextHash` is stamped by the admission contract for every door, where
   * `contentHash` is written by only the two presigned-URL uploads and never verified. Files that
   * have not chunked yet carry no hash and so cannot match - a miss here means "not known to be
   * present", never "known absent".
   */
  findByServerTextHashesInDataLake(hashes: string[], datalakeTag: string): Promise<IFabFileDocument[]>;
  /**
   * Whether ONE named file is still a member of a lake: same META-TAG scope as
   * findByServerTextHashesInDataLake, not deleted and not archived - but NOT filtered on `status`,
   * unlike every hash-keyed sibling. The acquisition queue asks this about the file a prior approval
   * admitted (#1671), where a stored `approved` status alone would keep answering "the lake already
   * holds this" long after ordinary file management removed the file, leaving the source permanently
   * unproposable with no human ever seeing it again.
   *
   * The `status` divergence is deliberate: the caller already knows a human approved THIS file, so a
   * file still mid-ingest ('pending', before the S3 ObjectCreated handler completes it) is held, not
   * absent. Excluding it would re-open the source for the whole approval->ingest window and let a
   * reviewer be handed a second card for content already on its way in.
   */
  isLiveDataLakeMember(fabFileId: string, datalakeTag: string): Promise<boolean>;
  /**
   * Files in a lake ingested from any of the given Google Drive file ids (META-TAG ONLY,
   * mirroring findByContentHashesInDataLake). driveFileId is the Drive re-sync dedup key:
   * it is stable across edits where contentHash is not, so it decides create-vs-skip-vs-update.
   */
  findByDriveFileIdsInDataLake(driveFileIds: string[], datalakeTag: string): Promise<IFabFileDocument[]>;
  /**
   * Every file a given Drive connection has ingested into a lake (META-TAG ONLY, mirroring
   * findByDriveFileIdsInDataLake). This is the basis re-sync diffs the fresh folder walk against:
   * a stored file whose driveFileId is absent from the walk was DELETED from the folder, and one
   * whose driveMd5Checksum/driveModifiedTime moved was EDITED - neither detectable from the walk
   * alone. Scoped to the connection so a re-sync only reconciles the files it owns.
   *
   * `includeDeleted` drops the archivedAt/deletedAt filters for the disconnect purge, which must
   * reach an archived lake's members (every member is archivedAt-stamped when its lake archives)
   * and soft-deleted rows, mirroring `hardDeleteByDataLakeTag`. `status: 'pending'` rows are
   * excluded either way. `limit` caps the rows returned, so the queued disconnect purge can work
   * through a large connection one bounded slice per invocation.
   */
  findByDriveConnectionIdInDataLake(
    driveConnectionId: string,
    datalakeTag: string,
    options?: { includeDeleted?: boolean; limit?: number }
  ): Promise<IFabFileDocument[]>;
  /**
   * Lightweight count of the `includeDeleted` set `findByDriveConnectionIdInDataLake` resolves -
   * the disconnect-confirmation dialog needs a number, not every file's body, to warn how many
   * documents a disconnect will actually delete, and that number must stay honest for an
   * archived lake too.
   */
  countByDriveConnectionIdInDataLake(driveConnectionId: string, datalakeTag: string): Promise<number>;
  /**
   * Every live, non-member FabFile still carrying this connection's provenance - the disconnect
   * backstop for a file the connector UNPICKED but never deleted. A file removed from the connected
   * folder (or left behind by the edit path before this existed) keeps its `driveConnectionId`, its
   * chunks and its stored object while losing the lake meta-tag, so it is invisible to
   * `findByDriveConnectionIdInDataLake` (whose conjunct is the tag the unpick pulled) and would
   * otherwise survive every disconnect, staying searchable and billed forever. The meta-tag check
   * is deliberately `$ne` on the tag name: no element of `tags` may match. The default soft-delete
   * filter stays ON (a soft-deleted row was already
   * reaped by `deleteFabFile`) and `status: 'pending'` is excluded (an unconfirmed in-flight upload
   * was never durable content). `archivedAt: null` is safe because archiving stamps members only
   * (`archiveByDataLakeTag`), and a non-member is by definition not one.
   */
  findLiveNonMembersByDriveConnectionId(driveConnectionId: string, datalakeTag: string): Promise<IFabFileDocument[]>;
  /**
   * Every live, uploaded file a GitHub connection has ingested into a lake (META-TAG ONLY, same filter as
   * findByDriveConnectionIdInDataLake). The set a re-sync diffs the repository tree against.
   *
   * `includeDeleted` mirrors findByDriveConnectionIdInDataLake's own option - the disconnect purge's
   * finder, reaching an archived lake's members and soft-deleted rows.
   */
  findByGitHubConnectionIdInDataLake(
    githubConnectionId: string,
    datalakeTag: string,
    options?: { includeDeleted?: boolean }
  ): Promise<IFabFileDocument[]>;
  /** countByDriveConnectionIdInDataLake's GitHub twin: the number a GitHub disconnect will purge. */
  countByGitHubConnectionIdInDataLake(githubConnectionId: string, datalakeTag: string): Promise<number>;
  /**
   * The Drive file ids a given ingest batch has already UPLOADED a FabFile for. This is what a
   * resumed ingest slice subtracts from its fresh walk, so it must exclude a row whose bytes never
   * actually landed - `status: 'pending'` alone does not prove that (every fresh row is minted
   * pending and stays that way until an S3 objectCreated event, or the ingester's own markUploaded
   * call, confirms the upload; see the model comment). Without the exclusion, a throw between
   * minting the FabFile and finishing `storage.upload` would strand that driveFileId as
   * permanently "already ingested" - invisible to every future slice's walk - with no bytes ever
   * uploaded for it. A brand-new file's superseded copy is excluded the same way a vectorized one
   * is included: both signal the SAME thing, that this driveFileId's current attempt is durable.
   */
  findDriveFileIdsByBatchId(batchId: string): Promise<string[]>;
  /**
   * Confirm a FabFile's bytes have landed, synchronously from the uploader itself - the same
   * `pending` -> `complete` transition the S3 objectCreated handler makes asynchronously off the
   * bucket event, done here instead so a resumed ingest slice's findDriveFileIdsByBatchId does not
   * have to race that event to tell "uploaded" apart from "row minted, never uploaded". Idempotent
   * with objectCreated's own transition (both guard on `status !== 'complete'`), so it is harmless
   * if the S3 event flips it first or flips it again after.
   */
  markUploaded(fabFileId: string): Promise<void>;
  markFailedIfNotAlready(fabFileId: string, errorMessage: string): Promise<boolean>;
  /** Claims a retry. Group retries must still match the listed cause and owner at the time of the write. */
  claimVectorizeRetry(
    fabFileId: string,
    attemptedAt: Date,
    group?: { cause: VectorizeFailureCause; userId: string }
  ): Promise<VectorizeRetrySnapshot | null>;
  /** Puts the failure state back when a claimed Retry could not be queued. */
  restoreVectorizeRetry(fabFileId: string, attemptedAt: Date, previous: VectorizeRetrySnapshot): Promise<void>;
  /** Counts of files short of vectors, grouped for the admin File repair page. Carries no file identity. */
  countVectorRepairGroups(cutoff: Date): Promise<VectorRepairGroupCount[]>;
  /** Ids of the oldest files of one cause that an admin can retry now. */
  findVectorRepairRetryCandidates(
    cause: VectorizeFailureCause,
    cutoff: Date,
    limit: number
  ): Promise<{ id: string; userId: string }[]>;
  /** How many retryable files have used every automatic try; drives the sidebar badge. */
  countGaveUpVectorRepairs(cutoff: Date, options: { limit: number }): Promise<number>;
  /** Records a failure for the current chunk set and returns whether it wrote the first error. */
  recordVectorizeFailure(
    fabFileId: string,
    cause: VectorizeFailureCause,
    error: string,
    vectorsPendingSince: Date | null
  ): Promise<boolean>;
  /**
   * Unconditional counterpart to markFailedIfNotAlready, for a PERMANENT verdict that outranks
   * whatever error the file already carries. Returns the error it replaced (null if there was
   * none) so the caller can log the text this write destroys.
   */
  supersedeFailureError(fabFileId: string, errorMessage: string): Promise<string | null>;
  /**
   * Guarded partial-progress write for the multi-message vectorize fan-out: applies only if the
   * stored count is not already higher and the file has not been stamped terminal, so a stale
   * rollup can never regress a count or reopen `isVectorizing` on a settled file. Returns true
   * if this call advanced the file.
   */
  advanceVectorizeProgress(
    fabFileId: string,
    vectorizedChunkCount: number,
    rollup?: { embeddedChunkCount: number; embeddedCharCount: number }
  ): Promise<boolean>;

  // ── Data lake lifecycle. Scoped by DataLakeMembershipScope - the lake's meta-tag OR a
  // fileTagPrefix match on a file the lake's creator OWNS. See buildDataLakeMembershipFilter
  // in @bike4mind/database for the rule and why the prefix arm needs the ownership conjunct. ──

  /**
   * Authoritative lake stats recomputed from source records via an aggregate (NOT
   * find().length). Counts only live files (not archived, not deleted).
   */
  computeDataLakeStats(
    scope: DataLakeMembershipScope
  ): Promise<{ fileCount: number; totalSizeBytes: number; totalChunkedChars: number }>;
  /**
   * Top content tags for a lake by document count (#1292) - the tag tree read as a topic map.
   * Same membership + liveness filter as computeDataLakeStats. Excludes the datalake: meta-tag
   * namespace and, for a prefix-arm lake, both the bare fileTagPrefix and `<prefix>uncategorized`
   * - all three are membership signals, not topics.
   */
  countDataLakeTopicTags(scope: DataLakeMembershipScope, limit?: number): Promise<{ tag: string; count: number }[]>;
  /**
   * Whole-lake indexing health as scalars (#1292), on the same membership + liveness predicate as
   * computeDataLakeStats - so a member whose extraction failed BEFORE chunking is counted, which
   * findDataLakeHealthMembers' chunk-bearing $match structurally cannot see. Bucket definitions
   * track evaluateMemberHealth (`embeddedChunkCount` for vectorized, non-empty-string `error` for
   * failed).
   *
   * `inFlightFiles` and `unmeasuredFiles` are disjoint and must stay that way (#2737): in-flight is
   * measured and short, unmeasured has no `embeddedChunkCount` at all. Only the first may be
   * rendered as work in progress - the second is the evaluator's `unknown`, and `totalEmbeddedChunks`
   * is a FLOOR while it is non-zero. `retrievalOnlyFiles` is not a bucket but the size of the gap
   * between this report's corpus and retrieval's (see LAKE_REPORTING_EXCLUDED_STATUS).
   */
  summarizeDataLakeIndexingHealth(scope: DataLakeMembershipScope): Promise<{
    chunkedFiles: number;
    fullyVectorizedFiles: number;
    failedFiles: number;
    inFlightFiles: number;
    unmeasuredFiles: number;
    retrievalOnlyFiles: number;
    totalChunks: number;
    totalEmbeddedChunks: number;
  }>;
  /**
   * Per-member health rollups (#1666) for a lake, read from FabFile documents only (never the chunk
   * collection). Raw numbers the pure evaluator grades; char fields stay `null` when unmeasured.
   * Members with no chunks are excluded. `limit` fetches one extra row so the caller can detect and
   * report overflow instead of silently truncating.
   */
  findDataLakeHealthMembers(
    scope: DataLakeMembershipScope,
    limit?: number
  ): Promise<
    Array<{
      fabFileId: string;
      fileName?: string;
      // Byte size, for the duplicate-members check: a same-fileName pair with differing size is
      // confirmed to differ in content (a same-length substitution can still hide behind equal
      // size, so equality is evidence, not proof).
      fileSize: number | null;
      // Server-verified content hash, for the same check: a same-fileName pair with matching hashes
      // is confirmed IDENTICAL, and with differing hashes is confirmed to differ - proof `fileSize`
      // alone cannot offer either direction of.
      serverTextHash: string | null;
      chunkCount: number;
      // vectorizedChunkCount + error drive the in-flight vs settled decision in the pure evaluator;
      // omitting them here would silently disable that gate (rows arrive without them -> treated as
      // settled), re-arming the mid-ingest "0% reachable" bug at the type level. Keep in sync.
      vectorizedChunkCount: number | null;
      error: string | null;
      // Third terminal-stall input, same keep-in-sync rule as the two above: the convergence kill
      // switch stalls a file via `chunkStallReason` without ever setting `error`.
      chunkStallReason: ChunkStallReason | null;
      // Fourth in-flight input, same keep-in-sync rule: a file whose passages a wave just reset is
      // chunkless with no error and no stall reason, so this stamp is the only thing that tells
      // "rebuilding" from "never had passages" (#1939).
      chunkRebuildRequestedAt: Date | null;
      chunkedCharCount: number | null;
      maxChunkCharLength: number | null;
      embeddedChunkCount: number | null;
      embeddedCharCount: number | null;
    }>
  >;
  /**
   * Per-member MEMBERSHIP facts (#2245): who is in this lake, by which arm, and what identifies them.
   *
   * A third read rather than an extension of `findDataLakeHealthMembers`, for the same reason
   * convergence has its own: it asks a different question and so admits a different population.
   * Health excludes chunkless members because they carry no retrievable content; membership must
   * KEEP them - a chunkless copy of a document is exactly the duplicate an owner wants removed, and
   * excluding it would report the lake as clean.
   *
   * `arm` is computed in the pipeline rather than by shipping the whole `tags` array, which on a
   * large lake is the bulk of the payload and is not otherwise needed.
   *
   * `limit` fetches one extra row so the caller can detect overflow instead of silently truncating.
   */
  findDataLakeMembershipMembers(
    scope: DataLakeMembershipScope,
    limit?: number
  ): Promise<Array<LakeMembershipMemberRow>>;
  /**
   * The same per-member facts, narrowed to ONE file name within one lake - the same-identity lookup
   * the admission checkpoint runs per admitted file (#2238), where scanning the lake would put a
   * tag-range fetch on the ingestion hot path.
   *
   * Returns the whole same-name set, NOT only the rows sharing the caller's identity tier. The
   * refinement is `buildDuplicateGroups`' to make, and a decision is recorded against the group that
   * function builds, so a repository that pre-filtered would hand back a set `groupIdentity` was
   * never computed over.
   *
   * `excludeFabFileId` drops the candidate itself, which is normally already a member by the time
   * the admission check runs (the checkpoint is POST-chunk). `detectSameIdentityAdmission` requires
   * the candidate to be absent from its sibling list, so leaving it in reports a member as its own
   * duplicate. OMIT it to read the WHOLE same-name group - what the decision door needs, since a
   * ruling is stamped over every member the group holds. Omitting it does NOT omit `limit`.
   *
   * `limit` bounds one name's set rather than the lake's, newest-first, and it truncates silently
   * rather than reporting partiality. The default suits the report-only admission read; a caller
   * that stamps or re-derives a `groupIdentity` must pass `DECIDABLE_GROUP_MEMBERS`, since a ruling
   * computed over a narrower set can never equal the one the repair-plan read recomputes.
   */
  findLakeMemberSiblingsByFileName(
    scope: DataLakeMembershipScope,
    fileName: string,
    excludeFabFileId?: string | null,
    limit?: number
  ): Promise<Array<LakeMembershipMemberRow>>;
  /**
   * Per-member facts owner-triggered convergence (#1681) decides on. Deliberately NOT
   * `findDataLakeHealthMembers`: convergence asks a different question and needs three fields health
   * does not (the owner `userId` to re-enqueue under, the #1662 stamped chunk target, and the file's
   * lake meta-tags for the cross-lake oscillation check), while needing none of health's char sums.
   * Same membership + liveness filter, and the same `isChunking: {$ne: true}` exclusion
   * `findChunkedFilesByScope` uses so a wave cannot select a file a worker is already mid-run on.
   *
   * `limit` fetches one extra row so the caller can report the scan as partial rather than silently
   * planning against a truncated lake - a truncated denominator would understate `changeShare` and
   * could slip a mass rewrite past the bulk-change guard.
   */
  findLakeConvergenceMembers(
    scope: DataLakeMembershipScope,
    limit?: number
  ): Promise<
    Array<{
      fabFileId: string;
      userId: string;
      fileName?: string;
      tags: { name: string }[];
      chunkCount: number;
      // Same keep-in-sync rule as findDataLakeHealthMembers: vectorizedChunkCount, error and
      // chunkStallReason together decide settled vs in-flight, and a row arriving without one
      // silently disables that arm of the decision rather than failing.
      vectorizedChunkCount: number | null;
      error: string | null;
      chunkStallReason: ChunkStallReason | null;
      /** See findDataLakeHealthMembers - the pending-rebuild stamp is an in-flight input here too. */
      chunkRebuildRequestedAt: Date | null;
      maxChunkCharLength: number | null;
      chunkedPassageTokenTarget: number | null;
    }>
  >;
  /**
   * One page of a lake's LIVE members for the lake-memory extraction producer, ascending by `_id`,
   * projecting only lightweight identity and readiness fields. Live-only and bounded in the database, unlike
   * `findIdsByDataLakeTag` above, which reports every member the lake ever had.
   *
   * `after` is a keyset boundary, and an unparseable one is ignored rather than throwing. Ask for one
   * row past the cap to tell "the lake continues" from "the slice filled exactly" without a count
   * query. See the implementation for why each of those is load-bearing.
   */
  findLakeMemoryExtractionMembers(
    scope: DataLakeMembershipScope,
    options: { after?: string | null; limit: number }
  ): Promise<
    Array<{ fabFileId: string; fileName?: string; tags: { name: string }[]; chunkCount?: number; isChunking?: boolean }>
  >;
  /**
   * One page of file ids that have chunks but no `chunkedCharCount` (missing or nulled by a
   * content rewrite), ascending by `_id` - the char-length backfill's phase-2 cursor.
   */
  findFileIdsMissingChunkedCharCount(options?: { limit?: number; afterFileId?: string }): Promise<string[]>;
  /** Stamp a file's recomputed `chunkedCharCount` - the char-length backfill's phase-2 write. */
  setChunkedCharCount(id: string, chunkedCharCount: number): Promise<void>;
  /**
   * One page of file ids with chunks but missing the lake-health (#1666) rollups (keyed by absent
   * `maxChunkCharLength`), ascending by `_id` - the health backfill's phase-2 cursor.
   */
  findFileIdsMissingChunkRollups(options?: { limit?: number; afterFileId?: string }): Promise<string[]>;
  /**
   * One page of file ids that DECLARE vectorized chunks (`vectorizedChunkCount > 0`), ascending by
   * `_id` - candidates for the #2583 detection sweep to check against `findFabFileIdsWithChunks`.
   * A candidate absent from that result has zero chunk rows behind a positive count.
   */
  findFileIdsWithPositiveVectorizedCount(options?: {
    limit?: number;
    afterFileId?: string;
  }): Promise<{ id: string; fileName?: string }[]>;
  /** Stamp all four recomputed chunk-derived rollups together - the health backfill's phase-2 write. */
  setChunkRollups(
    id: string,
    rollups: {
      chunkedCharCount: number;
      maxChunkCharLength: number;
      embeddedChunkCount: number;
      embeddedCharCount: number;
    }
  ): Promise<void>;
  /**
   * Live, already-chunked files in the lake, as {id, userId} - the input set for under-chunked
   * detection. userId is the file OWNER, needed to re-enqueue the chunk job under the same
   * identity the original ingest used. Excludes deleted/archived/still-pending files, and files
   * already claimed and in-flight (isChunking) so a concurrent wave can't re-select them.
   */
  findChunkedFilesByScope(scope: DataLakeMembershipScope): Promise<{ id: string; userId: string }[]>;
  /**
   * The lake's members PROVEN to sit in a foreign embedding space: file label present, non-empty,
   * and different from `embeddingModel`. Same {id, userId} shape and same in-flight exclusion as
   * `findChunkedFilesByScope`, so the two feed the same rebuild wave.
   *
   * Keys on the FILE label because that is what the retrieval majority vote withholds on, so this
   * returns exactly the population being withheld. The label is DERIVED from the chunks
   * (stampChunkEmbeddingModel), which makes it a summary rather than an independent fact - a
   * re-embed is therefore verified against the passages, never against this.
   *
   * A BLANK label is deliberately NOT selected. Blank is unattributable, not foreign: the vectors
   * may already be current, and `null` is written ON PURPOSE for a file whose chunks span two
   * spaces. Re-deriving those belongs to a label-repair pass; selecting them here would
   * re-embed files that need none while still hiding the ones that do.
   *
   * Bounded to files that HAVE vectors, which has a second effect worth relying on: a file drops
   * out of this set the moment a wave resets it, so a falling count is progress - and a zero means
   * "none still labelled foreign", NOT "the re-embed finished".
   */
  findFilesOutsideEmbeddingSpaceByScope(
    scope: DataLakeMembershipScope,
    embeddingModel: string
  ): Promise<{ id: string; userId: string }[]>;
  /** Whether any live file on the deployment carries vectors labelled with `embeddingModel`. */
  hasVectorizedFileInEmbeddingSpace(embeddingModel: string): Promise<boolean>;
  /**
   * The lake's files whose passages a HALTED convergence wave deleted, as {id, userId}. Chunkless
   * with no error, so they match neither `findChunkedFilesByScope` (needs chunked:true) nor
   * `countFailedFilesByScope` (needs a non-empty error) - which is how they stayed invisible to
   * "Rebuild passages", the one affordance an owner would actually reach for to repair them. They
   * are identified by `chunkStallReason`, the same marker health, convergence and the
   * retrieval withhold key on, OR by a `chunkRebuildRequestedAt` stamp older than
   * REBUILD_PENDING_STALE_MS - a rebuild nothing ever committed, which is what a producer killed
   * between the reset and the sends leaves behind (#1939). Same in-flight exclusion as
   * `findChunkedFilesByScope`.
   */
  findConvergencePausedFilesByScope(scope: DataLakeMembershipScope): Promise<{ id: string; userId: string }[]>;
  /**
   * Reset the chunk/vector flags on a set of files so a re-enqueued chunk job actually re-chunks
   * instead of hitting the "already chunked" guard. Clears `error` too - a file that chunked then
   * failed vectorization would otherwise be stranded (chunked:false + stale error is invisible to
   * both re-detection and the rescue sweep). Shared by the bulk rebuild wave and the per-file
   * reprocess route so the two cannot drift. Returns the number modified.
   *
   * By default preconditioned on `isChunking: {$ne: true}`: the reset WRITES isChunking:false, so
   * without it a reset would release a live worker's lease and let a second worker into chunkFabfile's
   * delete-then-insert. Returns the ids actually reset, so the caller enqueues exactly what changed.
   *
   * `supersedeRunning` is for a content rewrite, where a running worker holds the old text: it resets
   * mid-run files too and voids the worker's claim, so that run can no longer commit. It matches only
   * live files that have passages or are getting them; a never-chunked file is left alone.
   *
   * Stamps `chunkRebuildRequestedAt` in the SAME write (#1939), so the state this creates is never
   * unmarked: the send that follows can fail, and the producer can die before it, without leaving a
   * chunkless file that no reader can tell from an image.
   *
   * Does NOT touch `notes` (#2016) - that is the owner's own text, and this reset used to blank it on
   * every rebuild wave and every per-file reprocess. It does clear the two machine-written markers
   * (`chunkStallReason`, `noExtractableTextAt`), which is what makes reprocess the documented way
   * back in for a file the rescue sweep has written off.
   */
  resetChunkStateByIds(
    ids: string[],
    options?: { concurrency?: number; supersedeRunning?: boolean }
  ): Promise<string[]>;
  /**
   * Mark a file as halted by the convergence kill switch's CHUNK arm, choosing between the two
   * chunkless reasons by whether a producer actually removed its passages, and clearing the
   * pending-rebuild stamp in the SAME write so the file is never both paused and pending.
   *
   * A dedicated method rather than an `update` from the caller because the reason to write depends on
   * a field the same statement clears - see the implementation for why that has to be one statement
   * and why it has to be idempotent.
   */
  markConvergencePaused(id: string): Promise<void>;
  /**
   * Count the lake's files whose re-chunk failed (error set, no chunks) - invisible to both the
   * under-chunked detection and the rescue sweep, so surfaced separately so a manager can tell
   * "rebuild done" from "some files gave up".
   */
  countFailedFilesByScope(scope: DataLakeMembershipScope): Promise<number>;
  /**
   * Count the lake's files whose passages were reset for a rebuild that has not committed yet and
   * is still inside REBUILD_PENDING_STALE_MS. They have no passages and no error, so without this
   * a lake mid-rebuild reports nothing to rebuild and nothing failed.
   */
  countRebuildingFilesByScope(scope: DataLakeMembershipScope): Promise<number>;
  /**
   * Distinct live file counts per lake, keyed by `datalakeTag`. Same predicate as
   * computeDataLakeStats, so what a browse surface displays cannot disagree with a lake's
   * stored stats. Prefer this over counting `<prefix>:` tag matches, which misses files that
   * carry only the membership tag and over-counts multi-tagged ones - and see
   * `DataLakeMembershipFileCounts` for why the uncategorized slice ships alongside the total.
   */
  countDataLakeFilesByMembership(
    scopes: DataLakeMembershipScope[]
  ): Promise<Record<string, DataLakeMembershipFileCounts>>;
  /**
   * The same live-member count as `countDataLakeFilesByMembership`, split into the two DISJOINT
   * arms that make up membership: `metaCount` (carries the `datalake:*` tag) and
   * `prefixOnlyCount` (a member solely via a `fileTagPrefix` tag, with no meta-tag). The creator
   * conjunct on the prefix arm applies only for an `owned`-scope lake; a `registry` scope omits
   * it, so a registry lake's `prefixOnlyCount` can include files it does not own - see
   * `buildDataLakePrefixOnlyMembershipFilter`. `metaCount + prefixOnlyCount` always equals the
   * combined count. Powers the lake-manager's per-arm visibility.
   */
  countDataLakeFilesByMembershipArm(
    scopes: DataLakeMembershipScope[]
  ): Promise<Record<string, { metaCount: number; prefixOnlyCount: number }>>;
  /**
   * DISTINCT live files across every scope. The per-lake counts above deliberately count a file
   * once per lake it belongs to, so they can sum HIGHER than this; use this wherever an
   * "all lakes" figure sits above those per-lake rows, so the two describe one population.
   */
  countDistinctDataLakeFilesByMembership(scopes: DataLakeMembershipScope[]): Promise<number>;
  // The delete/restore pair is STAMP-KEYED. Phase-1 delete takes `at` and writes that one value
  // to every row it flips; it records the stamp on the lake and restore passes it back as
  // `stampedAt` to reverse exactly that batch. `stampedAt` matches by EQUALITY - deliberately not a
  // lower bound, which would also match a file the creator deleted during the deleted window (the
  // per-file delete routes stamp `deletedAt` too) and revive it on restore. Omitting `stampedAt`
  // matches every stamped row: the pre-mark behavior, and the fallback for a lake torn down before
  // the mark existed. The archive axis is stamped the same way (`at`, `filesArchivedAt`) so restore
  // can also clear `archivedAt` for exactly the batch this lake's own archive wrote, without
  // freeing a prefix-sharing sibling's independently-archived files. `unarchiveByDataLakeTag` and
  // `findArchivedByDataLakeTag` use this same equality bound over the WHOLE membership filter, not
  // just the prefix arm - a meta-tag match is not exempt, because `addFileToLake` lets one file
  // carry more than one lake's meta-tag with no exclusivity check, so a meta-tagged row can belong
  // to a co-owning lake's own archive just as a prefix-tagged row can belong to a sibling's.

  /**
   * Soft-archive (reversible) all live member files, stamped `at`. Returns affected count.
   * Omitting `at` still writes a real per-row timestamp - it is orphaned (no lake names it), not
   * absent. See archiveDataLake's `hasUnstampedArchive` guard for when that's intentional.
   */
  archiveByDataLakeTag(scope: DataLakeMembershipScope, at?: Date): Promise<number>;
  /**
   * Reverse archive for member files stamped `stampedAt`, by equality - a sibling or a co-owning
   * lake's own differently-stamped member is never freed. `stampedAt` omitted unarchives
   * unbounded, for a lake archived before `filesArchivedAt` existed.
   */
  unarchiveByDataLakeTag(scope: DataLakeMembershipScope, stampedAt?: Date): Promise<number>;
  /**
   * Archived member files stamped `stampedAt` - used by the unarchive dedup pass. Omitting
   * `stampedAt` matches every archived row, same as before this parameter existed.
   */
  findArchivedByDataLakeTag(scope: DataLakeMembershipScope, stampedAt?: Date): Promise<IFabFileDocument[]>;
  /**
   * Existence-only probe, unbounded by any stamp (unlike findArchivedByDataLakeTag) - a caller
   * deciding whether to claim a fresh stamp needs to know if ANY member is already archived,
   * stamped or not.
   *
   * EXCLUSIVE means the row carries no OTHER lake's membership meta-tag: a co-tagged row is
   * whichever co-owning lake's stamp is on it, not this lake's un-restorable orphan, so counting
   * it here would leave this lake permanently unstamped and its own later unarchive unbounded.
   * Says nothing about a prefix-ARM collision, which carries no lake attribution at all (#1729).
   */
  hasArchivedMemberExclusiveToDataLakeTag(scope: DataLakeMembershipScope): Promise<boolean>;
  /** Soft-deleted member files stamped `stampedAt` - used by the deleted->active restore dedup pass. */
  findDeletedByDataLakeTag(scope: DataLakeMembershipScope, stampedAt?: Date): Promise<IFabFileDocument[]>;
  /**
   * Reverse soft-delete for member files stamped `stampedAt`, minus `excludeIds` (discarded
   * duplicates). When `archiveStampToClear` is given, also clears `archivedAt` on the subset of
   * the restored batch whose archivedAt equals it (the batch this lake's own archive wrote) -
   * everything else keeps its archive marker untouched.
   *
   * Returns the files it actually flipped, not a count: each row moves under its own conditional
   * write, so the restore door can record one membership `added` per file it genuinely revived
   * rather than per file it hoped to. Two restores re-entering the transitional 'restoring' state
   * concurrently therefore split the batch between them instead of both claiming all of it.
   * Carries `userId`/`fileSize` alongside `id` so the caller can credit each file's OWN owner's
   * storage quota - lake membership carries no ownership conjunct (a contributor's file is a
   * member of someone else's lake), so this cannot be collapsed to one owner per call.
   */
  undeleteByDataLakeTag(
    scope: DataLakeMembershipScope,
    excludeIds?: string[],
    stampedAt?: Date,
    archiveStampToClear?: Date
  ): Promise<DataLakeSweptFile[]>;
  /**
   * Soft-delete (phase 1) the member files a whole-lake teardown may destroy, stamped `at`: those
   * owned by one of `teardown.ownerUserIds` (the lake's effective owners) that carry no other
   * lake's meta-tag and match none of `teardown.otherLakes`. Every other member is left live and
   * keeps its tags, so a restore finds the lake whole.
   *
   * Returns the files this call itself stamped, matched back by stamp equality - not the ids it
   * selected. A row another delete door claimed in between carries a different stamp and is left
   * out, so the teardown records one membership departure per file it genuinely took out of the
   * lake rather than one per file it hoped to. Carries `userId`/`fileSize` alongside `id` for the
   * same reason as `undeleteByDataLakeTag` above - see its note.
   */
  softDeleteByDataLakeTag(
    scope: DataLakeMembershipScope,
    teardown: DataLakeTeardownScope,
    at?: Date
  ): Promise<DataLakeSweptFile[]>;
  /**
   * Hard-delete (phase 2) all member files, including soft-deleted. Returns purged ids. Idempotent.
   *
   * Resolves membership at call time, so it can destroy a file that became a member after the
   * caller last looked. A caller that has already acted on a resolved id set - deleted its chunks,
   * told a retrieval index - must purge that same set via `hardDeleteByIds` instead, or it
   * destroys rows it never accounted for.
   */
  hardDeleteByDataLakeTag(scope: DataLakeMembershipScope): Promise<string[]>;
  /**
   * Hard-delete exactly these files, including soft-deleted ones. Idempotent.
   *
   * Echoes back the ids it was GIVEN, not the rows it actually removed - a second call with the
   * same ids returns them again. Do not read the result as "what this call deleted"; if you need
   * that, count before and after.
   *
   * Ids must come from a prior repository read. They go straight into an `_id` query, so a
   * malformed one throws a CastError partway through the delete.
   */
  hardDeleteByIds(fabFileIds: string[]): Promise<string[]>;
  /**
   * Hard-delete ONE file, atomically, answering whether THIS call is the one that removed it.
   *
   * The single-document sibling of `hardDeleteByIds`, and the difference is the whole point: a
   * `deleteMany` cannot say which of two concurrent callers actually removed the row, so a caller
   * that owes a side effect per destruction (returning the owner's storage quota, say) would pay
   * it twice. `false` means the row was already gone.
   */
  hardDeleteOneById(fabFileId: string): Promise<boolean>;
  /**
   * Live members of the lake (either arm) whose `userId` is not `ownerUserId`: the total, and up to
   * `limit` of them by name. The transfer-to-platform eligibility check reads this.
   */
  findLiveDataLakeMembersNotOwnedBy(
    scope: DataLakeMembershipScope,
    ownerUserId: string,
    limit: number
  ): Promise<{ total: number; files: Array<{ id: string; fileName: string; userId: string }> }>;
  /**
   * Add the lake's meta-tag to every member that is in only through the `fileTagPrefix` arm
   * (tombstones included). Idempotent: a member that already carries it is not matched. Returns the
   * number of files stamped.
   */
  stampDataLakeTagOnPrefixOnlyMembers(scope: DataLakeMembershipScope, strength: number): Promise<number>;
  /** All member file ids (including soft-deleted), for chunk/index cleanup. */
  findIdsByDataLakeTag(scope: DataLakeMembershipScope): Promise<string[]>;
  /**
   * Soft-deleted member ids under the same rule as `softDeleteByDataLakeTag`: the only files a
   * whole-lake teardown removes from the retrieval index or purges. Live rows are never named, so a
   * file phase 1 kept live cannot be destroyed by a purge whose rule has since changed.
   */
  findTeardownIdsByDataLakeTag(scope: DataLakeMembershipScope, teardown: DataLakeTeardownScope): Promise<string[]>;
  /**
   * Members that are CURRENTLY live - the lake's membership as of now, which is what a reader
   * reconstructing membership over time has to start from. Distinct from `findIdsByDataLakeTag`
   * above because a soft delete leaves the lake tags in place, so that one keeps naming files the
   * lake no longer holds.
   */
  findLiveMembersByDataLakeTag(scope: DataLakeMembershipScope): Promise<DataLakeLiveMember[]>;
  /**
   * Every stored object key of each row - the current `filePath` and each prior version's - with
   * soft-deleted rows INCLUDED. The phase-2 lake purge needs this because every id it sweeps was
   * already soft-deleted, and `findById` hides those rows behind the soft-delete plugin.
   *
   * Optional for the same source-compatibility reason as `setLakeSupersession` above; the purge
   * requires it locally. Moderation state rides along so the purge can keep an evidence-held
   * file's bytes (see isModerationEvidenceHold).
   */
  findStorageKeysByIds?(fabFileIds: string[]): Promise<
    Array<
      {
        id: string;
        filePath?: string;
        versions?: Array<Pick<IFabFileVersion, 'filePath'>>;
      } & Pick<IFabFile, 'moderationStatus' | 'blockReason'>
    >
  >;
}

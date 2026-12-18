import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';

// -- Lake Access Event ----------------------------------------------------------------------
//
// The audit trail a lake never had: one row per retrieval call, answering "who read this lake,
// and when". Types live here rather than inline in the model (unlike MemoryLedgerEventModel)
// because the callers that record events live in b4m-core/services, which cannot import
// @bike4mind/database - the same split DataLakeAccessGrantModel uses.
//
// SCOPE: this module is the event shape and vocabulary. The write path lives on
// LakeAccessEventModel.record(); the retrieval surfaces call it via recordLakeAccessEvent.
//
// PRODUCT DECISION, amended: most surfaces still record nothing for a query that returns zero lake
// content - they skip the write on an empty/unattributable result (see each call site's own
// guard), so for them this trail answers "what was read", not "what was asked".
//
// FORCED RETRIEVAL is the one exception, and it is narrow on purpose: it writes a ZERO ROW on
// exactly one exit, the turn that searched its resolved lake scope WHOLE and had no chunk clear
// the similarity floor. "Whole" is a gate, not a description: a session that narrows the lake with
// a content tag of its own searched a slice, and a starve against a slice is not evidence about
// the lake, so it records nothing. Without that row "how often did this lake serve nothing" is unanswerable here,
// because a starved turn and a turn that never ran are both equally absent - and the starve is the
// outcome a lake owner most needs counted, being the one their own corpus can fix. Every other
// empty forced-retrieval exit (no reachable lake, no readable document, nothing vectorized, an
// outage) still records nothing: those are access/config/health states rather than evidence about
// the lake's coverage, and `promptMeta.retrieval` already separates them per turn.
//
// A ZERO ROW IS NOT THE SAME CLAIM AS EVERY OTHER ROW HERE. It records an ATTEMPT AGAINST A SCOPE,
// not a read: its `resolvedLakeIds` is the scope that was searched, since there are no returned
// files to reverse into lakes. It carries `servedNothing: true` - read that flag, never a
// zero-count test - and any consumer that counts rows as reads must exclude or label it (see
// `assembleLakeAccessView`, which does).
// The per-TURN rollups are the deliberate exception: `candidateCapPressure` and
// `supersessionPressure` DO count zero rows, because a turn that hit the cap and then served
// nothing is the most diagnostic row of the lot. They are named and documented as turns, not
// reads, and they reconcile against `readCount + noResultCount` - never against `readCount`.
// One consequence to be deliberate about: a probing query that matches nothing now DOES leave a
// row, and on a lake that opted into query-text logging it leaves the query text too. That is the
// point (an unanswered question is the most actionable thing a lake owner can see), but it is a
// widening of what this collection holds, not just of how many rows it holds.

/** Who performed the retrieval. Flat fields (not a nested object), mirroring
 * MemoryLedgerEventModel's principalKind/principalId shape. */
export const LAKE_ACCESS_PRINCIPAL_KINDS = ['user', 'agent', 'apiKey', 'system'] as const;
export type LakeAccessPrincipalKind = (typeof LAKE_ACCESS_PRINCIPAL_KINDS)[number];

/**
 * Which code path produced the retrieval. `rlm-answer` is reserved for the RLM answer endpoint's
 * own in-process retrieval - its loopback tool call to the semantic-search route is recorded
 * under `data-lake-semantic-search` instead, or one user-visible retrieval double-counts as two
 * events.
 */
export const LAKE_ACCESS_SURFACES = [
  'data-lake-semantic-search',
  // The public v1 search contract (POST /api/v1/data-lakes/{id}/search), sharing
  // `runLakeSemanticSearch` with the SPA route above but recorded under its own value so an
  // integrator's traffic can be told apart from the product UI's in the access history.
  'data-lake-api-v1-search',
  // The public v1 proposals list; the SPA reads the same rows under 'data-lake-proposals'.
  'data-lake-api-v1-proposals',
  // The public v1 member-file list (GET /api/v1/data-lakes/{id}/files).
  'data-lake-api-v1-files',
  // The public v1 feed (GET /api/v1/data-lakes/{id}/feed); the SPA reads it under 'data-lake-feed'.
  'data-lake-api-v1-feed',
  // The public v1 signed-URL door (GET /api/v1/data-lakes/{id}/files/{file_id}/download).
  'data-lake-api-v1-file-download',
  'data-lake-articles',
  'data-lake-public-browse',
  'data-lake-sync-delta',
  // The GET /api/files/:id lake-accessible fallback (files/[id]/index.ts) - same single-file
  // metadata + URL read as the articles `?id=` deep link, reached through a different door, so it
  // gets its own value rather than reusing data-lake-articles and conflating the two entry points.
  'data-lake-file-fallback',
  // Lake management reads: one value per route under /api/data-lakes/:id.
  'data-lake-health',
  'data-lake-proposals',
  'data-lake-findings',
  'data-lake-inconsistencies',
  'data-lake-skipped-files',
  'data-lake-membership-duplicates',
  'data-lake-feed',
  'chat-kb-search',
  'chat-kb-search-scoped',
  'chat-kb-retrieve',
  'forced-retrieval',
  'rlm-answer',
] as const;
export type LakeAccessSurface = (typeof LAKE_ACCESS_SURFACES)[number];

/** Cap on persisted identifiers per event; a retrieval returning more is reported truncated
 * rather than growing the document unbounded. Realistic volumes are far below this (semantic
 * search caps top_k at 100; forced retrieval is char-budgeted), so this is headroom, not a limit
 * anyone is expected to hit. */
export const LAKE_ACCESS_EVENT_MAX_IDS = 500;

/** Per-element cap on a chunk/file identifier, enforced at the schema layer - not just by field
 * naming - so a future caller that mistakenly hands this model a passage/snippet instead of an
 * id cannot silently turn the audit trail into a copy of the corpus. Real ids are short; this is
 * generous headroom, not a realistic limit. */
export const LAKE_ACCESS_IDENTIFIER_MAX_CHARS = 256;

export interface ILakeAccessEvent {
  principalKind: LakeAccessPrincipalKind;
  principalId: string;
  /** Set when a system/agent principal acted for a human, so the human is still findable in "who
   * read this" without conflating the two identities in `principalId`. */
  onBehalfOfUserId?: string;
  /**
   * The READER's organization - whoever performed the retrieval, not necessarily the lake
   * owner's. A caller answering "who read *my org's* lake" (the question an org-manageable-lake
   * admin actually asks) must filter/join on the lake's own org, not this field; an outside
   * grant-holder's read is a real row here under their own org, and `listByLake` returns nothing
   * for that admin if they filter on this field instead.
   */
  organizationId?: string;
  /**
   * Best-effort attribution: lakes whose `datalake:<slug>` meta-tag appears on a returned
   * result, OR (for a static-registry lake only) whose open content-tag prefix appears - a
   * registry lake's files structurally cannot carry its meta-tag (no write path stamps one for a
   * fallback lake), so without this second arm every retrieval of registry content would be
   * unattributable, which is the NORMAL shape of a read there, not an edge case. Narrowed from the
   * full authorized scope where either is recoverable. One retrieval call commonly spans several
   * lakes.
   *
   * When nothing in the result set carries a recoverable tag, `attributeAccessedLakeIds`'s
   * `allowFullScopeFallback` option decides what happens: `true` (the default) falls back to the
   * FULL authorized/searched scope, so a lake is never dropped from its own audit trail just
   * because attribution was inconclusive - sound ONLY where every possible result is guaranteed
   * lake content. Every other retrieval surface searches a corpus mixed with owned/shared
   * content, where an inconclusive match may be the caller's own private file; those pass `false`
   * and skip the row entirely rather than fabricate a lake read that never happened. As of this
   * writing every non-scoped call site is mixed-corpus and passes `false` - the `true` default
   * exists for a genuinely lake-only search, not because one is wired to it today. A single
   * already-authorized file (the `?id=` deep link, the `/api/files/:id` lake fallback) does not
   * go through this fallback at all; it is attributed via `grantingLakes`, which names the
   * specific granting lake(s) directly rather than falling back to the full scope.
   */
  resolvedLakeIds: string[];
  /** Identifiers only - chunk TEXT must never reach this model. */
  returnedChunkIds: string[];
  /** Some surfaces (whole-document retrieval) are file-granular and never see a chunk id. */
  returnedFileIds: string[];
  /**
   * Per-chunk similarity score, index-aligned with `returnedChunkIds` (`scores[i]` corresponds to
   * `returnedChunkIds[i]`) - never independent, or a length mismatch would misattribute a score to
   * the wrong chunk. `record()` re-derives and enforces this alignment itself rather than trusting
   * the caller (see its own docblock on why nothing here is caller-trusted).
   *
   * Absent, not an empty array, on any surface with no similarity-search concept (a direct
   * file_id/tag lookup, a keyword/text-match arm) - distinguishes "no score concept for this
   * surface" from "ran, found nothing."
   *
   * NOT COMPARABLE ACROSS ROWS, and not necessarily within one row: these are raw cosine
   * similarities, and `semanticDataLakeSearch` merges an alternate-embedding-model ANN arm into
   * the same top-K (see its own "Cross-model caveat" block), so one array can hold scores computed
   * in two different vector spaces. Alignment to `returnedChunkIds` still holds - each score
   * belongs to its own chunk - but a consumer must not average, threshold, or rank ACROSS rows,
   * and should not present a bare "top match 0.71" as if the number were absolute.
   *
   * DIAGNOSTIC JOIN KEY ONLY, same caution as `questId` below: must never be projected into the
   * manager-gated, cross-tenant-visible `LakeAccessView` (see `assembleLakeAccessView.ts` /
   * `LakeAccessHistoryEntry`) - it rides this event's own 450-day retention, not the shorter,
   * opt-in query-text retention, as a deliberate choice (a bare float reveals little on its own,
   * and `returnedChunkIds` already persists rank order).
   */
  scores?: number[];
  /** Pre-truncation counts, so volume stays measurable even when identifiersTruncated is true -
   * tracked separately because a file-granular surface (see returnedFileIds) contributes only to
   * the file count, and a chunk-granular one only to the chunk count. */
  returnedChunkCount: number;
  returnedFileCount: number;
  identifiersTruncated: boolean;
  /**
   * Whether the surface's CANDIDATE listing was truncated by its own cap before scoring - not
   * whether the returned set was trimmed. `returnedChunkCount`/`returnedFileCount` describe what
   * was injected after scoring and carry no information about the candidate stage, which is why
   * this cannot be derived from them.
   *
   * Tri-state, and the third state carries meaning:
   * - `true`  - part of the readable corpus was never scored at all, cut by file name: either the
   *   listing hit its cap, or (forced retrieval) more servable files remained than the candidate
   *   cap and no relevance pick ran, so they were trimmed alphabetically. The row does not say which;
   * - `false` - the surface considered its whole candidate set. For forced retrieval that includes
   *   a turn whose ANN pick ranked the whole listing down to the cap: every listed file was scored
   *   by the index, even though only the top ones had their chunks re-scored exactly;
   * - ABSENT  - the surface does not report this (every surface but forced retrieval today), or
   *   the row predates the field. NEVER read absent as `false`; that would claim full candidate
   *   coverage for a surface that never measured it. Consumers count presence separately from
   *   truth (see `LakeCandidateCapPressure.turnsWithSignal`).
   *
   * ATTRIBUTION IS APPROXIMATE. The cap applies to the turn's whole mixed candidate listing
   * (owned + shared + org + every accessible lake), while the row attributes it to the lakes the
   * turn actually grounded on. The honest reading is "a turn that read this lake hit the cap",
   * never "this lake caused the cap".
   */
  candidateCapReached?: boolean;
  /**
   * How many older document generations the supersession collapse suppressed before ranking (see
   * `dataLakeService/supersession.ts`) - content that was in scope and servable, withheld from the
   * ranking only because the same lake holds a newer generation of it.
   *
   * Tri-state, with the same trap as `candidateCapReached` above:
   * - `N > 0` - N candidate files left the ranking;
   * - `0`     - the collapse RAN over this turn's candidates and suppressed nothing;
   * - ABSENT  - the collapse did not run (it is admin-gated and ships default-off), the surface
   *   does not report it (every surface but forced retrieval today), or the row predates the
   *   field. NEVER read absent as `0`; that claims the corpus was checked for superseded
   *   generations when it never was.
   *
   * A COUNT, never a set. The only other live instrument for this collapse is the semantic-search
   * envelope's `superseded`, whose `collapsed[]` is a SAMPLE capped at that module's `SAMPLE_CAP` -
   * cross-check this against its `collapsed_files` count, never against that array's length.
   *
   * ATTRIBUTION IS APPROXIMATE, exactly as `candidateCapReached`'s is: the collapse runs over the
   * turn's whole candidate set across every lake in scope, while the row attributes it to the
   * lakes the turn actually grounded on. The honest reading is "a turn that read this lake
   * suppressed N", never "this lake suppressed N".
   */
  filesSupersededCollapsed?: number;
  /**
   * TRUE on a ZERO ROW: this event records a retrieval that ran against the lake scope and returned
   * nothing at all, rather than a read of content. See the PRODUCT DECISION block above for which
   * surface writes one and why.
   *
   * ABSENT on every ordinary row, and unlike `candidateCapReached` above, absent here IS safely
   * read as `false`: the flag says how the row was written, not what a surface did or did not
   * measure, and no zero row predates the field. Do not copy that leniency to the tri-state fields
   * around it.
   *
   * `servedNothing` rather than the better-reading `servedNoContent`: this model's corpus-leak guard
   * rejects any schema path matching /text|content|body|snippet|passage/, and the guard is worth
   * more than the nicer name. It holds exactly one exception today; keep it that way.
   *
   * WHY A STORED FLAG AND NOT `returnedChunkCount === 0 && returnedFileCount === 0`: that pair is
   * already produced by real, non-empty rows. `data-lake-public-browse` records a catalog-metadata
   * read - lake names and descriptions - which returns lakes rather than files and so carries
   * neither a chunk nor a file id. Deriving "served nothing" from the counts would silently
   * reclassify every browse row ever written.
   */
  servedNothing?: boolean;
  /** Subset of `resolvedLakeIds` the caller reached ONLY through the platform-admin bypass (not as
   * a member of that lake). Absent on ordinary rows; non-empty makes the audit write strict. */
  adminBypassLakeIds?: string[];
  surface: LakeAccessSurface;
  /**
   * The turn this retrieval happened during, for joining this audit row back to its Quest. A
   * DIAGNOSTIC JOIN KEY, not the source of the turn's own verdict - `promptMeta.retrieval` (see
   * PR #1971) already gives every turn, including agent-mode ones, a correct top-level result
   * independent of this field. Absent on: rows that predate this field, the quest-less HTTP data-
   * lake routes (no Quest/session concept at all), and an agent-mode row whose execution has not
   * yet reached the point of having a real Quest id available (see the `questId` threading notes
   * on `ToolContext`).
   *
   * MUST NEVER be projected into the manager-gated `LakeAccessView` (see `scores` above) - it is
   * a pointer into a Quest document a lake manager is not otherwise authorized to read.
   */
  questId?: string;
  /** Session the turn belongs to. Real and stable from the start of both the live-chat and
   * agent-mode paths (unlike `questId` in agent mode - see its own doc comment), so this is
   * populated far more consistently. Same diagnostic-join-key caution applies. */
  sessionId?: string;
  /** Whether a query-text sibling document was written for this event (see
   * LakeAccessQueryTextModel). Reflects the OUTCOME of the write attempt, not just the opt-in
   * decision - a swallowed failure on the best-effort text write must not leave this true with no
   * text to show for it. */
  queryTextLogged: boolean;
  /** Computed at write time from the floor-clamped retention; TTL-indexed. */
  expiresAt: Date;
}

export interface ILakeAccessEventDocument extends ILakeAccessEvent, IMongoDocument {}

export interface RecordLakeAccessEventInput {
  principalKind: LakeAccessPrincipalKind;
  principalId: string;
  onBehalfOfUserId?: string;
  organizationId?: string;
  resolvedLakeIds: string[];
  chunkIds?: string[];
  fileIds?: string[];
  /** Per-chunk similarity score, index-aligned with `chunkIds` at the point of the call - see
   * `ILakeAccessEvent.scores`'s doc comment for the full rationale. `record()` re-validates and
   * re-slices this itself rather than trusting the alignment holds. */
  scores?: number[];
  /** See `ILakeAccessEvent.candidateCapReached` - tri-state. Omit it entirely on a surface that
   * does not measure its candidate stage; passing `false` asserts full candidate coverage. */
  candidateCapReached?: boolean;
  /** See `ILakeAccessEvent.filesSupersededCollapsed` - tri-state. Omit it on a surface that does
   * not run the collapse; passing `0` asserts the collapse ran and found nothing. A non-integer,
   * negative or non-finite value is dropped by `record()` rather than persisted. */
  filesSupersededCollapsed?: number;
  /** See `ILakeAccessEvent.servedNothing`. Pass `true` ONLY from a surface deliberately recording
   * its own empty outcome; omit it on every content-serving write. */
  servedNothing?: boolean;
  /** See `ILakeAccessEvent.adminBypassLakeIds`. Non-empty makes `recordLakeAccessEvent` rethrow a
   * failed write; `record()` stores only ids that are also in `resolvedLakeIds`. */
  adminBypassLakeIds?: string[];
  surface: LakeAccessSurface;
  /** See `ILakeAccessEvent.questId`'s doc comment - diagnostic join key, not authorization data. */
  questId?: string;
  /** See `ILakeAccessEvent.sessionId`'s doc comment. */
  sessionId?: string;
  /** Dropped before it can reach Mongo unless every resolved lake has opted in - see
   * LakeAccessQueryTextModel and the unanimity rule in `record()`. */
  queryText?: string;
  /** The platform-configured retention (days), if resolved by the caller; unconditionally
   * clamped to the floor inside `record()` regardless of what is passed here. */
  retentionDays?: number;
  queryTextRetentionDays?: number;
}

export interface ILakeAccessEventRepository extends Pick<
  IBaseRepository<ILakeAccessEventDocument>,
  'find' | 'findOne' | 'findById' | 'count'
> {
  record(input: RecordLakeAccessEventInput): Promise<ILakeAccessEventDocument>;
  listByLake(lakeId: string, opts?: { limit?: number }): Promise<ILakeAccessEventDocument[]>;
  listByPrincipal(
    principalKind: LakeAccessPrincipalKind,
    principalId: string,
    opts?: { limit?: number }
  ): Promise<ILakeAccessEventDocument[]>;
}

// -- Lake Access Query Text -----------------------------------------------------------------
//
// The most useful field for a customer and the most sensitive - stored ONLY when every lake in
// an event's resolvedLakeIds has opted in (auditQueryTextEnabled on DataLakeModel), and with a
// SHORTER retention than the event itself. Kept in a separate collection because a Mongo TTL
// index deletes the whole document it is declared on; two different lifetimes cannot live on one
// document, so the shorter-lived field cannot simply sit alongside the event.

export interface ILakeAccessQueryText {
  /** Truncated to LAKE_ACCESS_QUERY_TEXT_MAX_CHARS; see queryTextTruncated. */
  queryText: string;
  queryTextTruncated: boolean;
  /** Always earlier than the owning event's expiresAt. */
  expiresAt: Date;
}

/** The query-text document's `_id` IS the owning event's `_id` - a 1:1 join with no extra index,
 * and "more than one query text per event" is simply unrepresentable. */
export interface ILakeAccessQueryTextDocument extends ILakeAccessQueryText, IMongoDocument {}

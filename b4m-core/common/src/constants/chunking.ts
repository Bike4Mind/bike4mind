/**
 * Passage-chunking limits, in TOKENS, plus the SERVE-side character budget derived from them.
 *
 * The two halves live together because they must agree: the retrieval path used to clip served
 * passages at a character constant of its own, unaware of the token target the chunker had been
 * given, so a full-size chunk lost a large fraction of itself on the way to the model. Deriving one
 * from the other (deriveServeCharBudget) is what keeps that from recurring - do not add a second,
 * independently-configured serve cap anywhere.
 *
 * These live in `common` rather than next to `SmartChunker` because the values are needed by three
 * layers that cannot all reach the chunker: the admin-settings schema in this package (importing
 * `fab-pipeline` from here would be a dependency cycle - `fab-pipeline` depends on `common`), the
 * React settings controls (`fab-pipeline`'s chunk module pulls in mammoth, JSZip, tiktoken, unpdf
 * and the S3 client, none of which belong in a browser bundle), and the chunker itself.
 *
 * Before this existed the number was hand-copied into all of them and had already drifted four ways
 * - the schema default said 2100, two UI fallbacks said 2000, and the chunker said 512 - so a
 * reprocess driven through the UI produced chunks about 4x the intended size and read as the
 * passage-chunking work underdelivering. Import from here; do not re-declare.
 */

/**
 * Default soft cap on chunk size, in tokens. Retrieval quality is the reason this exists:
 * without it, chunks grow to the embedding model's context window (~6.5K tokens / ~26KB of
 * prose), so one vector averages a whole document and cosine ranking cannot discriminate a
 * specific fact from the rest of the file. ~512 tokens is passage granularity: large enough
 * to carry a coherent idea, small enough that the vector is about one thing.
 */
export const DEFAULT_PASSAGE_TOKEN_TARGET = 512;

/** Floor for caller-supplied passage targets; below this, chunks lose usable context. */
export const MIN_PASSAGE_TOKEN_TARGET = 64;

/**
 * Floor on a single chunk's size, in Unicode code points (the unit `charLength` is stored in - see
 * countCodePoints), below which a chunk carries no useful embedding. #2817: a captured production
 * lake had chunks as short as 1 character, and one landed in the top-10 of 28/30 sampled retrieval
 * queries purely on cosine noise - a retrieval slot spent on content nothing could act on. The
 * chunker merges a chunk under this floor into the following chunk, falling back to the preceding
 * one, and drops it only if neither can absorb it (see SmartChunker.mergeOrDropNearEmptyChunks).
 * Chosen well below any real single-sentence passage
 * (English sentences run 60+ characters) so this only catches genuinely degenerate output - stray
 * punctuation, a lone header, a table cell overflow remnant - never a short-but-real sentence.
 */
export const MIN_CHUNK_CHARS_FLOOR = 50;

/**
 * Model-INDEPENDENT sanity ceiling for a configured passage target, in tokens. A passage larger
 * than a full typical embedding context window (~8K) defeats retrieval granularity - one vector
 * would average a whole document (see DEFAULT_PASSAGE_TOKEN_TARGET).
 *
 * CURRENTLY UNREFERENCED. It bounded the scoped `DefaultChunkSize` setting until #1804 lowered that
 * ceiling to OVERSIZED_PASSAGE_TOKEN_THRESHOLD - a configured target above the detection threshold
 * makes "Rebuild passages" non-convergent, which is a tighter constraint than this one. Deliberately
 * kept rather than deleted: it states a real invariant (a passage should not approach a whole
 * embedding window) that a future non-lake caller may need, and deleting an exported symbol from
 * `common` is the shape that passes public CI and breaks an overlay at deploy time.
 *
 * NOT enforced downstream in this value: `effectiveChunkTokenLimit` (fab-pipeline) clamps to the
 * EMBEDDING MODEL's window, which is a different and model-dependent bound. Nothing enforces 8192.
 */
export const MAX_PASSAGE_TOKEN_TARGET = 8192;

/**
 * A chunk larger than this (in tokens) marks a file whose chunking predates the passage-target
 * fix: a whole-document / whole-section blob rather than a ~512-token passage. Used to detect the
 * files a lake "Rebuild passages" pass should re-chunk. Deliberately well above
 * DEFAULT_PASSAGE_TOKEN_TARGET (512) so a correctly-chunked passage never trips it, and below the
 * ~6.5K model-window packing the old chunker produced, so every legacy blob does.
 */
export const OVERSIZED_PASSAGE_TOKEN_THRESHOLD = 1500;

/**
 * Characters per token used to turn a chunk's TOKEN target into the SERVE path's CHARACTER budget.
 *
 * Deliberately an upper bound, not the ~4 chars/token average for English prose. The number exists
 * to guarantee an invariant - the serve path never clips a chunk the chunk policy would produce -
 * and an average satisfies that for only about half of in-policy chunks by construction. The
 * expensive direction is text whose tokens each carry many characters (indentation and whitespace
 * runs, padded markdown tables, long common words); dense alphanumeric runs go the other way,
 * tokenizing into MORE tokens per character, so they are not the risk case.
 *
 * Not derived from the real tokenizer on purpose: ITokenizer exposes countTokens/encodeTokens with
 * no decode, so there is no way to clip on a token boundary and reassemble the text, and tokenizing
 * every served passage would land on the hot chat path (KB search runs 3x per turn by default,
 * up to the session limit of 10).
 */
export const CHARS_PER_TOKEN_SERVE_BOUND = 6;

/**
 * Never serve less than this, whatever the chunk policy says. Equal to the historical hard-coded
 * serve cap, so no existing configuration can be made worse by deriving the budget instead.
 */
export const SERVE_CHUNK_CHARS_FLOOR = 1200;

/**
 * Hard rail on one passage's characters, so a very large configured chunk target cannot turn a
 * multi-passage search result into an unbounded context bill. The value was chosen to equal the
 * retrieve tool's per-request default (`DEFAULT_MAX_CHARS` in
 * `services/src/llm/tools/implementation/knowledgeBaseRetrieve/index.ts`) on the principle that a
 * single PASSAGE should not out-spend what a whole DOCUMENT retrieve returns by default. That is the
 * rationale for the number, not an invariant anything enforces - the two are free to diverge, and
 * this comment names the counterpart so a future reader can find it. When this binds, the cap is
 * below the configured chunk size - the very disagreement this module exists to remove - so the
 * resolver that applies it must say so rather than clip in silence.
 */
export const SERVE_CHUNK_CHARS_CEILING = 8000;

export interface ServeCharBudget {
  /** Characters of one chunk the serve path may emit before it has to clip. */
  maxChunkChars: number;
  /** The token target the budget was derived from, after the chunker's own clamp. */
  chunkTokenTarget: number;
  /** True when SERVE_CHUNK_CHARS_CEILING clamped the derivation, i.e. the cap is BELOW the policy. */
  ceilingBound: boolean;
}

/**
 * Derive the per-chunk serve budget from the chunk policy, so the two cannot disagree.
 *
 * The input clamp mirrors SmartChunker's own (fab-pipeline `chunk.ts`): an unusable or absent target
 * means the chunker default applies, and a below-floor target is raised, not honored. Keep the two
 * clamps in sync or the serve path will size itself against a target the chunker never used.
 */
export function deriveServeCharBudget(chunkTokenTarget?: number | null): ServeCharBudget {
  const target =
    typeof chunkTokenTarget === 'number' && Number.isFinite(chunkTokenTarget) && chunkTokenTarget > 0
      ? Math.max(Math.floor(chunkTokenTarget), MIN_PASSAGE_TOKEN_TARGET)
      : DEFAULT_PASSAGE_TOKEN_TARGET;
  const derived = target * CHARS_PER_TOKEN_SERVE_BOUND;
  return {
    maxChunkChars: Math.min(Math.max(derived, SERVE_CHUNK_CHARS_FLOOR), SERVE_CHUNK_CHARS_CEILING),
    chunkTokenTarget: target,
    ceilingBound: derived > SERVE_CHUNK_CHARS_CEILING,
  };
}

/**
 * Why a file's chunk/vector pipeline is STALLED, stored in `FabFile.chunkStallReason`.
 *
 *  - `vectorizePaused`: the data-lake convergence kill switch abandoned a vectorize (#1676). The
 *    file keeps its chunks but has no vectors, so it is unsearchable until re-indexed.
 *  - `rechunkPaused`: the OTHER half of the same switch dropped a re-chunk before it ran
 *    (#1676/#1681). The damage is worse - the producer resets a wave's chunk state BEFORE the
 *    messages are handled, so a file halted here has NO chunks at all.
 *  - `unchunkedPaused`: the same chunk half, on a file that never had passages to lose. The rescue
 *    sweep selects on `chunkCount: 0` and enqueues without resetting anything, so a file it routes
 *    into the halt branch arrives already empty. The halted STATE is identical to `rechunkPaused`
 *    and every reader keys on both (CHUNKLESS_STALL_REASONS) - the split exists so the owner is not
 *    told that passages were removed which never existed.
 *
 * None auto-resumes; each needs a reprocess or a lifted switch.
 *
 * Without a marker the state is misread by every surface at once, which is the failure the field
 * exists to prevent: `chunkCount: 0` with `error: null` reads as an image or a pending upload, so
 * health drops it from the denominator, convergence grades it `conformant` (its stale stamp still
 * matches), and search does not withhold it because it is not "in flight". The file's passages are
 * simply gone and nothing REPORTS it. The rescue sweep is the one exception and deliberately so: an
 * unmarked file matches its filter and gets re-chunked, which is repair rather than reporting. That
 * is why the sweep excludes a stalled file only while the switch is ON - see
 * buildFabFileChunkScanFilter.
 *
 * A dedicated field rather than prose in `FabFile.notes` (#2016): `notes` is the USER's note, and
 * while the markers lived there every writer of the field clobbered the others - a "Rebuild
 * passages" wave silently deleted whatever the owner had typed.
 *
 * Lives here rather than beside its writers (apps/client's chunk and vectorize handlers) because it
 * is a cross-layer contract: the queue handlers write it and b4m-core's evaluators
 * (constants/lakeHealth.ts, constants/lakeConvergence.ts, dataLakeService/retrievalUnavailable.ts)
 * read it to tell a permanently-stalled file from one still in flight. b4m-core cannot import from
 * apps/client, so a copy there would have to drift silently.
 */
export const CHUNK_STALL_REASONS = ['vectorizePaused', 'rechunkPaused', 'unchunkedPaused'] as const;
export type ChunkStallReason = (typeof CHUNK_STALL_REASONS)[number];

/**
 * Whether a file is stalled by the convergence kill switch, by any arm. THE predicate every
 * reader uses, so adding a stall reason reaches health, convergence and retrieval without separate
 * comparisons drifting apart. Also the in-memory mirror of a Mongo
 * `chunkStallReason: { $in: [...CHUNK_STALL_REASONS] }`.
 */
export function isChunkStalled(reason?: string | null): boolean {
  return CHUNK_STALL_REASONS.includes(reason as ChunkStallReason);
}

/**
 * Which reasons leave the file with NO passages, as opposed to passages with no vectors. A `Record`
 * over every reason rather than a hand-written subset array: a new stall reason then cannot compile
 * until it is classified, where a member missing from a literal array would just make a health count
 * silently wrong.
 */
const STALL_LEAVES_NO_PASSAGES: Record<ChunkStallReason, boolean> = {
  vectorizePaused: false,
  rechunkPaused: true,
  unchunkedPaused: true,
};

/**
 * The CHUNK arm's reasons, as distinct from the vectorize arm's, and the datastore mirror for a
 * Mongo `chunkStallReason: { $in: [...] }`.
 *
 * Pick between this and CHUNK_STALL_REASONS/`isChunkStalled` by the question you are asking. The
 * full set: "is this file stalled by the switch at all?" This subset: "is this file WITHOUT PASSAGES
 * because the switch stopped the work that would have built them?" A vectorize-paused file answers
 * yes to the first and no to the second - it still has its chunks - so folding the arms together
 * would grade it as chunkless. Choosing wrong in a Mongo `$in` fails SILENTLY, it just selects the
 * wrong set, which is why this is a shared constant rather than an inline array.
 */
export const CHUNKLESS_STALL_REASONS: readonly ChunkStallReason[] = CHUNK_STALL_REASONS.filter(
  reason => STALL_LEAVES_NO_PASSAGES[reason]
);

/** In-memory mirror of CHUNKLESS_STALL_REASONS, for a reader holding a file rather than a query. */
export function isChunklessStall(reason?: string | null): boolean {
  return CHUNKLESS_STALL_REASONS.includes(reason as ChunkStallReason);
}

/**
 * Owner-facing prose for a stall reason, and the ONLY place it is worded.
 *
 * `vectorizePaused` and `rechunkPaused` are the exact strings those markers used while they lived in
 * `notes`, which is also what the #2016 migration matches on to derive the field for existing rows -
 * do not reword either without updating it. `unchunkedPaused` postdates that migration and was never
 * written to `notes`, so its wording is free to change: nothing matches on it.
 */
export const CHUNK_STALL_NOTICES: Record<ChunkStallReason, string> = {
  vectorizePaused: 'Indexing paused by the data-lake convergence kill switch - reprocess to complete.',
  rechunkPaused:
    'Re-chunking paused by the data-lake convergence kill switch - its passages were removed and are ' +
    'rebuilt when convergence resumes.',
  unchunkedPaused:
    'Chunking paused by the data-lake convergence kill switch - this file has no passages yet and they ' +
    'are built when convergence resumes.',
};

/**
 * DEPRECATED, kept for one release. These were `common`'s public surface for the stall markers while
 * they lived in `FabFile.notes`; the facts now live in `FabFile.chunkStallReason` (#2016) and no
 * reader in this repo parses prose any more. Deleting an exported symbol from `common` is the shape
 * that passes public CI and breaks an overlay at deploy time (see MAX_PASSAGE_TOKEN_TARGET above),
 * so they are aliased onto the new single source of prose rather than dropped.
 *
 * @deprecated read `chunkStallReason` via `isChunkStalled`; word it via `CHUNK_STALL_NOTICES`.
 */
export const CONVERGENCE_PAUSED_NOTE = CHUNK_STALL_NOTICES.vectorizePaused;

/** @deprecated see CONVERGENCE_PAUSED_NOTE. */
export const CONVERGENCE_PAUSED_CHUNK_NOTE = CHUNK_STALL_NOTICES.rechunkPaused;

/** @deprecated see CONVERGENCE_PAUSED_NOTE. */
export const CONVERGENCE_PAUSED_NOTES = [CONVERGENCE_PAUSED_NOTE, CONVERGENCE_PAUSED_CHUNK_NOTE] as const;

/** @deprecated see CONVERGENCE_PAUSED_NOTE - `isChunkStalled(file.chunkStallReason)` is the predicate now. */
export function isConvergencePausedNote(notes?: string | null): boolean {
  return CONVERGENCE_PAUSED_NOTES.includes(notes as (typeof CONVERGENCE_PAUSED_NOTES)[number]);
}

/**
 * TRANSITIONAL, and the ONE stall predicate every RETRIEVAL path must use until #2016's migration
 * has run in every environment. Reads the new field, then falls back to the legacy prose that the
 * pre-migration rows still carry in `notes`.
 *
 * It exists for the FORWARD window only: `migratorInvocation` is a `dependsOn` of the web stack
 * only (infra/web.ts); the queue stack has none, so the executor can serve forced retrieval and
 * `knowledge_base_search` while rows still carry the marker in `notes` and no `chunkStallReason`. A
 * row stalled by the chunk arm then reads as a plain unindexed file: `isRetrievalExcluded` drops it
 * upstream of the withhold on a vectorizedOnly lake, and `partitionByIndexAvailability` calls it
 * servable everywhere else. The turn answers around a passage-less file and reports FULL coverage -
 * the silent degradation this whole path exists to prevent.
 *
 * A code ROLLBACK is the mirror image and this arm CANNOT cover it: the rows are already migrated
 * (`chunkStallReason` set, `notes` unset) and the code restored is pre-#2016, which does not contain
 * this function. Nothing reverts the data on its own either - `migratorInvocation` only ever runs
 * `up` and `migrate down` is a manual CLI step - so `migrate down` is a REQUIRED step of any
 * rollback past #2016, not an optional tidy-up. What this arm does buy is that `down()` is safe to
 * run FIRST: whichever stack is still new keeps honoring the prose it restores, so a staggered
 * rollback has no window where a restored marker is invisible. `down()` is a PARTIAL restore
 * though - it skips a row whose owner typed a note after `up()`, and that row grades as unstalled
 * on both stacks once the field is dropped. See its own comment.
 *
 * Deliberately NOT used by the grading/health/UI readers: they are gated behind the web stack, and
 * a legacy row there renders the notice line AND the identical text as the owner's note.
 *
 * Mirrored in Mongo by `buildFabFileSearchQuery`'s `vectorizedOnly` exemption. Delete the legacy arm
 * from both together, one release after the migration has landed everywhere.
 *
 * Pinned to the two reasons the migration backfilled rather than every notice: `unchunkedPaused`
 * postdates it, so no row carries its prose, and including it would read an owner who happens to type
 * that sentence into `notes` as stalled.
 */
export const LEGACY_CHUNK_STALL_NOTES: readonly string[] = [
  CHUNK_STALL_NOTICES.vectorizePaused,
  CHUNK_STALL_NOTICES.rechunkPaused,
];

export function isChunkStalledFile(file: { chunkStallReason?: string | null; notes?: string | null }): boolean {
  return isChunkStalled(file.chunkStallReason) || LEGACY_CHUNK_STALL_NOTES.includes(file.notes ?? '');
}

/**
 * Owner-facing prose for `FabFile.noExtractableTextAt`, the stamp the chunk handler writes when a
 * file produces 0 chunks. Same migration note as CHUNK_STALL_NOTICES: the pre-#2016 rows carry this
 * text (prefixed 'No extractable text') in `notes`.
 */
export const NO_EXTRACTABLE_TEXT_NOTICE =
  'No extractable text - re-process or re-upload (e.g. image-only or unsupported content).';

/**
 * Why the chunker declined to read a file at all, as opposed to reading it and finding no text.
 * Stored on `FabFile.extractionRefusalReason`; the chunker reports it through
 * `SmartChunker.getExtractionRefusal()` (b4m-core/fab-pipeline/src/chunk.ts).
 * - `decompressedSizeExceeded`: a DOCX/XLSX container would inflate past the chunker's budget.
 * - `unopenableContainer`: a DOCX/XLSX is not a zip the chunker can open.
 */
export const EXTRACTION_REFUSAL_REASONS = ['decompressedSizeExceeded', 'unopenableContainer'] as const;
export type ExtractionRefusalReason = (typeof EXTRACTION_REFUSAL_REASONS)[number];

export function isExtractionRefusalReason(value: unknown): value is ExtractionRefusalReason {
  return typeof value === 'string' && (EXTRACTION_REFUSAL_REASONS as readonly string[]).includes(value);
}

/** Owner-facing prose for each `ExtractionRefusalReason`. Shown in place of NO_EXTRACTABLE_TEXT_NOTICE. */
export const EXTRACTION_REFUSAL_NOTICES: Record<ExtractionRefusalReason, string> = {
  decompressedSizeExceeded:
    'Not indexed - this document is too large to process once uncompressed. Split it into smaller files and upload them.',
  unopenableContainer:
    'Not indexed - this document could not be opened. It may be damaged or saved in another format; re-save it and upload it again.',
};

/**
 * The pipeline notice to show for a file, or null when the pipeline has nothing to say. Distinct
 * from `FabFile.notes`, which is the owner's own text and is never written by a pipeline path.
 * A refusal outranks the generic zero-chunk notice: it says why there is no text.
 */
export function describePipelineStall(file: {
  chunkStallReason?: string | null;
  noExtractableTextAt?: Date | string | null;
  extractionRefusalReason?: string | null;
}): string | null {
  if (isChunkStalled(file.chunkStallReason)) return CHUNK_STALL_NOTICES[file.chunkStallReason as ChunkStallReason];
  if (isExtractionRefusalReason(file.extractionRefusalReason)) {
    return EXTRACTION_REFUSAL_NOTICES[file.extractionRefusalReason];
  }
  return file.noExtractableTextAt ? NO_EXTRACTABLE_TEXT_NOTICE : null;
}

/**
 * `FabFile.chunkRebuildRequestedAt`: stamped by `resetChunkStateByIds` in the SAME write that
 * clears a file's chunk rollups, so "this file's passages are being rebuilt" can never be lost the
 * way the pair of steps that creates the state can be. The reset and the queue send are two
 * operations - kill the producer between them, or lose the consumer's marker write, and the file
 * sits at `chunkCount: 0` with `error: null` and no stall reason, a shape indistinguishable from an
 * image or a still-uploading row. It then drops out of lake health's denominator, out of the
 * convergence plan and out of the retrieval withhold at the same moment: every rollup says its
 * passages are gone, and nothing reports it.
 *
 * Deliberately NOT the `rechunkPaused` stall reason pre-written by the producer, which is the obvious
 * fix and the wrong one: that marker means "halted, needs an administrator", so a file awaiting an
 * ORDINARY rebuild would read to every reader as permanently paused for the whole rebuild - search
 * would tell readers it does not return on its own, health would hard-fail P3, and "Rebuild
 * passages" would offer to repair a file that is already repairing. A flag that cries wolf on the
 * normal path is worse than the rare window it closes.
 *
 * So the two facts are distinct states, and the consumer UPGRADES one to the other: pending means
 * "in flight, returns on its own", the paused note means "halted, needs intervention". A LOST
 * upgrade therefore degrades to mislabelled-but-visible rather than invisible, which is the trade
 * this field exists to make - invisibility is the real harm, labelling is secondary.
 *
 * A dedicated field on purpose, and the precedent #2016 followed for the other two machine-written
 * facts: while they all shared `notes` every writer of that field clobbered the others, including
 * the user's own note.
 *
 * Cleared by `commitFabFileChunks` (the rebuild landed) and by the chunk handler's pause write (the
 * rebuild was halted instead). A file carrying `error` is settled regardless - see
 * `isMemberIndexingInFlight`, which is where the precedence between these three lives.
 */
export function isChunkRebuildPending(requestedAt?: Date | string | null): boolean {
  return requestedAt !== null && requestedAt !== undefined && requestedAt !== '';
}

/**
 * How long a pending rebuild may go uncommitted before the "Rebuild passages" door treats it as
 * STRANDED and offers to re-drive it. Only the datastore read uses this - the pure evaluators have
 * no clock and deliberately keep grading such a file as in-flight rather than guessing.
 *
 * Derived from the chunk queue's 60-minute visibility timeout (infra/queues.ts): one redelivery is
 * an hour away, so anything under that would offer a repair for a message that is merely waiting.
 * Two timeouts is past the point where a live delivery explains the silence, and still well inside
 * the `dlq: { retry: 3 }` budget, so the door opens before the message would reach the DLQ.
 */
export const REBUILD_PENDING_STALE_MS = 2 * 60 * 60_000;

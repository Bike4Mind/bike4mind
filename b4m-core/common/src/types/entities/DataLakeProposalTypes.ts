import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';

// -- Data Lake Proposal ------------------------------------------------------------------------
//
// The acquisition proposal queue (#1671). Nothing a producer finds is ever written into a lake
// directly: it lands here in a pending state for a human to approve or decline, and only an
// approval admits it - through the ordinary ingestion door, never a side door. That separation is
// the whole design. Producers vary (a research run today, whatever comes next tomorrow); the queue
// does not, which is why these types live in common rather than beside any one producer.
//
// Types live here rather than inline in the model because the services that read them
// (proposeDataLakeContent / reviewDataLakeProposal) live in b4m-core/services, which cannot import
// @bike4mind/database - the same split DataLakeAccessGrantModel and DataLakeSpendNotificationModel use.

/**
 * A proposal is pending until it is ruled on, and then terminal. There is deliberately no
 * `auto_approved` status: an automatic admission is an `approved` row carrying `autoAdmission`.
 * Admission is automatic only by source tier (a trusted-site entry), never by score: a confidence
 * score on generated content has no validated meaning, so it is never a safety control.
 *
 * A `declined` row is also the TOMBSTONE for its source - see `IDataLakeProposal.excerpt` for what
 * a decline strips and why the row itself is kept.
 */
export const DATA_LAKE_PROPOSAL_STATUSES = ['pending', 'approved', 'declined'] as const;
export type DataLakeProposalStatus = (typeof DATA_LAKE_PROPOSAL_STATUSES)[number];

/** Longest excerpt a producer may attach. Enough to judge a source by, far short of storing it. */
export const DATA_LAKE_PROPOSAL_EXCERPT_MAX_CHARS = 4000;

/** Longest relevance rationale kept: the judge is asked for one sentence, this bounds a runaway one. */
export const DATA_LAKE_PROPOSAL_RATIONALE_MAX_CHARS = 500;

/** How many tags a producer may propose for one candidate. */
export const DATA_LAKE_PROPOSAL_MAX_TAGS = 20;

/** Why a trusted result was proposed instead of auto-admitted by an item rule. Never copied onto an admitted file. */
export interface DataLakeProposalReviewReason {
  kind: 'rule_match' | 'rule_undetermined' | 'rule_check_failed';
  /** The review-rule conditions behind it. Absent for a failed check. */
  conditions?: string[];
}

/** Where a proposal came from and when - carried onto the file an approval admits. */
export interface DataLakeProposalProvenance {
  /** The producer kind, e.g. `research_run`. Free-form so a new producer needs no schema change. */
  producer: string;
  /** The producing run, when the producer has one. The join key back to why this was proposed. */
  runId?: string;
  /** The research configuration the run executed. Absent on rows proposed before it was recorded. */
  configId?: string;
  /** The question the run was answering, when it had one. Shown to the reviewer as context. */
  query?: string;
  /** The feed the candidate was read from, when it came from one. Never copied onto an admitted file. */
  feedUrl?: string | null;
  /** When the producer actually retrieved the candidate - not when the row was written. */
  retrievedAt: Date;
  /** The source tier the producer routed this candidate under. Absent for other producers and older rows. */
  sourceTier?: 'trusted' | 'review';
  /** Set when an item rule took this trusted result out of auto-admit. */
  reviewReason?: DataLakeProposalReviewReason;
}

export interface IDataLakeProposal {
  dataLakeId: string;
  status: DataLakeProposalStatus;
  /**
   * The link a reviewer opens: the producer's URL with any embedded credentials stripped
   * (`sanitizeSourceUrlForRecord`), tracking parameters and fragment INTACT. Not the dedup key -
   * see `canonicalSourceKey` for why the two are different values.
   */
  sourceUrl: string;
  /**
   * The dedup identity of the source (`canonicalSourceKey`). Every dedup decision - duplicate,
   * already admitted, tombstoned - is keyed on this, never on `FabFile.contentHash` (unverified,
   * and not available until AFTER admission - a proposal is dedup'd before any FabFile exists to
   * hash) and never on the vector index (torn down per member by convergence, so an overlapping
   * run would re-propose what the lake already holds).
   */
  canonicalSourceKey: string;
  /** The candidate's title, as the producer read it from the source. */
  title: string;
  /**
   * A bounded sample of the candidate text, for the reviewer to judge by. NOT the document - the
   * full content is fetched from `sourceUrl` at approval time, through the ordinary ingestion door.
   *
   * Cleared on decline: a declined proposal is kept as a tombstone (source identity, reason, who,
   * when) but "the declined material itself is not retained". `textHash` survives a decline because
   * a hash is not the material, and detecting that a tombstoned source has changed materially is
   * exactly what it is for.
   */
  excerpt?: string | null;
  /**
   * `computeServerTextHash` over the candidate text the producer retrieved - the SECONDARY dedup
   * signal, comparable with `FabFile.serverTextHash` because both sides normalize identically
   * (NFC, whitespace runs folded, trimmed). Whitespace-insensitive and policy-independent by
   * construction, so it means "materially the same text", not "the same bytes".
   *
   * Optional: a producer that cannot hash its candidate gets source-keyed dedup only. Absent on
   * both sides is never read as "the same" - see `proposeDataLakeContent`.
   */
  textHash?: string | null;
  /**
   * Tags the producer suggests. Shown to the reviewer as suggestions only and NEVER stamped on the
   * admitted file - see approveDataLakeProposal for why only the lake's own tag is applied.
   */
  proposedTags: string[];
  /**
   * The producer's own 0..1 confidence in the candidate. ADVISORY DISPLAY ONLY. Nothing in this
   * system may gate, filter out or auto-approve on it; there is no threshold lever, by design.
   * Ordering the review list by it is fine. Admission rests on source tier, never on this value.
   */
  confidence?: number | null;
  /**
   * The producer's one-line reason for `confidence` (the relevance judge's rationale). Advisory,
   * like the score. Cleared on decline with the excerpt: it is written from the candidate material.
   */
  rationale?: string | null;
  provenance: DataLakeProposalProvenance;
  /**
   * Set when this source has been ruled on before and came back with materially different text.
   * Surfaced to the reviewer so a previously-declined source is re-proposed VISIBLY rather than
   * suppressed silently - the tombstone informs the human, it does not decide for them.
   */
  priorDisposition?: DataLakeProposalStatus | null;
  /** Null on a row admitted by a source rule: no human reviewed it. See `autoAdmission`. */
  reviewedByUserId?: string | null;
  reviewedAt?: Date | null;
  /**
   * Set when a research config's trusted-site rule admitted this row without a reviewer. Cleared if
   * the claim is released, so a released row reads as plain pending.
   */
  autoAdmission?: { configId: string; trustedDomain?: string } | null;
  /** The reviewer's reason for declining. Part of the tombstone. */
  declineReason?: string | null;
  /** The file an approval admitted. Absent while pending, and on every declined row. */
  admittedFabFileId?: string | null;
}

export type IDataLakeProposalDocument = IDataLakeProposal & IMongoDocument;

/** What a producer supplies. The server derives status, canonical key and every review field. */
export interface CreateDataLakeProposalInput {
  dataLakeId: string;
  sourceUrl: string;
  canonicalSourceKey: string;
  title: string;
  excerpt?: string;
  textHash?: string;
  proposedTags: string[];
  confidence?: number;
  rationale?: string;
  provenance: DataLakeProposalProvenance;
  priorDisposition?: DataLakeProposalStatus;
}

/**
 * What `restoreDeclined` reports. `pending_exists` means a newer proposal for the same source already
 * holds the lake's one pending slot for it, so restoring would open the same question twice.
 */
export type RestoreDataLakeProposalResult =
  | { restored: true; proposal: IDataLakeProposalDocument }
  | { restored: false; reason: 'not_declined' | 'pending_exists' };

/**
 * What `unapprove` reports. `not_approved` means the row is not approved any more; `pending_exists`
 * means a newer proposal for the same source already holds the lake's one pending slot for it.
 */
export type UnapproveDataLakeProposalResult =
  | { unapproved: true; proposal: IDataLakeProposalDocument; previous: IDataLakeProposalDocument }
  | { unapproved: false; reason: 'not_approved' | 'pending_exists' };

/**
 * What `createProposal` reports. `created: false` is the LOST side of a create race: a concurrent
 * producer run's pending row for the same source landed first, so this candidate is the duplicate
 * open question the caller already has an outcome for. Not an error - the caller reports it as
 * `duplicate_pending`, exactly as it would have had its preceding dedup read seen the winner.
 */
export type CreateDataLakeProposalResult =
  { created: true; proposal: IDataLakeProposalDocument } | { created: false; pendingProposalId: string };

/** The compare-and-set a review performs. `pending -> approved | declined`, once. */
export interface ReviewDataLakeProposalInput {
  status: Extract<DataLakeProposalStatus, 'approved' | 'declined'>;
  /** Null for a rule admission: the config named in `autoAdmission` is the authority, not a person. */
  reviewedByUserId: string | null;
  reviewedAt: Date;
  declineReason?: string;
  autoAdmission?: { configId: string };
}

/** Human rulings on one lake's research proposals, per source host (www stripped, lowercase). */
export type DataLakeProposalHostCounts = Record<string, { approved: number; declined: number }>;

export interface IDataLakeProposalRepository extends IBaseRepository<IDataLakeProposalDocument> {
  /**
   * Approved and declined research proposals per source host. Rows a trusted-site rule admitted are
   * left out: no human ruled on them. Bounded to the most-ruled hosts so a huge lake stays cheap.
   */
  countDecisionsByHost(dataLakeId: string): Promise<DataLakeProposalHostCounts>;
  /**
   * Insert a candidate, always as `pending` - the status is the server's to set, never a caller's.
   * ATOMIC in the one way that matters: at most one pending row per source per lake, enforced by a
   * unique index rather than by the caller's preceding dedup read, so two overlapping producer runs
   * cannot both enter the queue and leave a reviewer two cards that admit one source twice.
   */
  createProposal(input: CreateDataLakeProposalInput): Promise<CreateDataLakeProposalResult>;
  /**
   * The most recent proposal for a source in a lake, whatever its status - the single read every
   * dedup decision is made from. One query rather than three status-specific ones: the LATEST row
   * is the lake's current disposition toward that source (a source declined, re-proposed and
   * approved is approved), so an older row can never be the right answer.
   */
  findLatestBySourceKey(dataLakeId: string, canonicalSourceKey: string): Promise<IDataLakeProposalDocument | null>;
  /** The review queue for a lake, newest first, optionally narrowed to one status. */
  listByLake(
    dataLakeId: string,
    options?: {
      status?: DataLakeProposalStatus;
      limit?: number;
      after?: { createdAt: Date; id: string };
    }
  ): Promise<IDataLakeProposalDocument[]>;
  /**
   * Atomically move a PENDING proposal to a terminal status, stamping the reviewer. Returns the
   * updated row, or null when it was not pending - which is the entire double-review guard: two
   * reviewers racing the same proposal, or one double-click, admits content once and only once.
   * Never a read-then-write.
   */
  claimForReview(id: string, input: ReviewDataLakeProposalInput): Promise<IDataLakeProposalDocument | null>;
  /**
   * Atomically move a DECLINED proposal back to pending, clearing the reviewer stamp and reason and
   * marking `priorDisposition: 'declined'` (unless one is already set) so the card says it was ruled
   * on before. The excerpt and
   * rationale stay gone - a decline stripped them, and restoring does not re-fetch the source.
   */
  restoreDeclined(id: string): Promise<RestoreDataLakeProposalResult>;
  /**
   * Atomically move an APPROVED proposal back to pending, clearing the reviewer stamp, the admitted
   * file pointer and any `autoAdmission`. Conditioned on `status: 'approved'`, so two undoes cannot
   * both succeed. Reports the row as it stood, so a failed follow-up can `rollbackUnapprove`.
   */
  unapprove(id: string): Promise<UnapproveDataLakeProposalResult>;
  /** Put a row `unapprove` reset back as it was, only while it is still pending. */
  rollbackUnapprove(previous: IDataLakeProposalDocument): Promise<void>;
  /**
   * Record the file an approval admitted, once the ingestion door has created it. `trustedDomain`
   * is the source-rule entry a rule admission matched on the final URL.
   */
  recordAdmission(id: string, fabFileId: string, trustedDomain?: string): Promise<void>;
  /** True when a declined row in this lake carries the text fingerprint, whatever its URL. */
  hasDeclinedWithTextHash(dataLakeId: string, textHash: string): Promise<boolean>;
  /** True when an approved row other than `excludeId` already holds this source in the lake. */
  hasApprovedForSourceKey(dataLakeId: string, canonicalSourceKey: string, excludeId: string): Promise<boolean>;
  /**
   * Return a claimed proposal to the queue, used only when admission FAILED after the claim. Clears
   * the reviewer stamp and any `autoAdmission` so the row reads as untouched rather than as
   * approved-but-empty.
   */
  releaseClaim(id: string): Promise<void>;
  /**
   * Pending counts for many lakes in ONE aggregate, keyed by lake id. Lakes with nothing pending are
   * omitted rather than zero-filled, so a caller can treat presence as "has work".
   *
   * Batched on purpose: this feeds the lake LIST, so a per-lake variant would be an N+1 across every
   * lake a user can reach on every render of the manager.
   */
  countPendingByLakes(dataLakeIds: string[]): Promise<Record<string, number>>;
  /** Drop a deleted lake's queue. A proposal outliving its lake is unreviewable by anyone. */
  deleteForLake(dataLakeId: string): Promise<number>;
}

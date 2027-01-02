import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';
import { IChatHistoryItemDocument } from './SessionTypes';
import type { GenerationJobRef } from './GenerationJobTypes';

export type QuestItem = {
  quest: string; // The description of the quest
  tool: string; // The name of the tool to be used
  details: string;
  reason: string; // The reason why this tool is recommended
  parameters: Record<string, unknown>; // The parameters for the tool function
};

export type SessionQuestCursor = Pick<IChatHistoryItemDocument, 'id' | 'timestamp'>;

export interface IChatHistoryItemRepository extends IBaseRepository<IChatHistoryItemDocument> {
  findAllBySessionId: (sessionId: string) => Promise<IChatHistoryItemDocument[]>;
  // One page of a session's turns, projected to the conversation fields. Ordered
  // by (timestamp, _id) so paging is stable when turns share a millisecond.
  findPageBySessionId: (
    sessionId: string,
    options: { limit: number; page: number; sort?: 'asc' | 'desc' }
  ) => Promise<{ data: IChatHistoryItemDocument[]; hasMore: boolean }>;
  // Keyset twin of findPageBySessionId: oldest first (newest first for order 'desc'), strictly after the `after` position, at most `limit` rows.
  findPageAfterBySessionId: (
    sessionId: string,
    options: { limit: number; after?: SessionQuestCursor; order?: 'asc' | 'desc' }
  ) => Promise<IChatHistoryItemDocument[]>;
  findAllBySessionIdAndLessThanOrEqualToTimestamp(
    sessionId: string,
    timestamp: Date
  ): Promise<IChatHistoryItemDocument[]>;
  findAllBySessionIdAndGreaterThanOrEqualToTimestamp(
    sessionId: string,
    timestamp: Date
  ): Promise<IChatHistoryItemDocument[]>;
  // With a cursor, the newest eligible row is that turn, ordered by timestamp and ID.
  getMostRecentChatHistory: (
    sessionId: string,
    limit: number,
    through?: SessionQuestCursor
  ) => Promise<IChatHistoryItemDocument[]>;
  // Counts live quests, restricted to the turns strictly before the cursor when supplied.
  countBySessionId: (sessionId: string, before?: SessionQuestCursor) => Promise<number>;
  findBySessionIdAndId: (sessionId: string, id: string) => Promise<IChatHistoryItemDocument | null>;
  // Whether any turn of the session, soft-deleted ones included, names one of the files with a different or no `attachmentsSentBy`.
  existsFileFromOtherSender: (sessionId: string, fileIds: string[], userId: string) => Promise<boolean>;
  // Partial update matched on the quest id AND sessionId; null when no live (not soft-deleted) quest of that session matches.
  updateInSession: (
    sessionId: string,
    data: Partial<IChatHistoryItemDocument> & { id: string }
  ) => Promise<IChatHistoryItemDocument | null>;
  // `update` that matches only while the stored status is not terminal ('done' / 'stopped'); null otherwise.
  updateIfUnfinished: (
    data: Partial<IChatHistoryItemDocument> & { id: string }
  ) => Promise<IChatHistoryItemDocument | null>;
  // Lightweight method for status checks
  findByIdWithStatus: (
    id: string
  ) => Promise<Pick<IChatHistoryItemDocument, 'id' | 'status' | 'turnStop' | 'retryRequestedAt'> | null>;
  // Flag a quest as stopped so an in-flight pipeline's cancellation watcher aborts it.
  markStopped: (id: string) => Promise<void>;
  // Cheap existence check - used by the voice proxy to decide whether to emit
  // an initial buffer chunk for brand-new sessions (no prior turns).
  existsBySessionId: (sessionId: string) => Promise<boolean>;
  // Session ids of every quest that references a generated-file key in its `images` array.
  // The only server-side ownership signal for owner-less generated-image keys - see
  // userCanAccessGeneratedImage.
  findSessionIdsByImage: (image: string) => Promise<string[]>;
  // Same, matching `images` or `videos`: whether a generated key still has an owner before deletion.
  findSessionIdsByMedia: (key: string) => Promise<string[]>;
  // Atomically claim one of a turn's `limit` data lake saves; false once the cap is reached or no quest matches.
  claimLakeSaveSlot: (questId: string, limit: number) => Promise<boolean>;
  // Every organization a user's quests were recorded under, soft-deleted ones included. A DSAR
  // export or deletion has to reach rows the user can no longer see.
  findOrganizationIdsForUser: (userId: string) => Promise<string[]>;
  // The subset of `keys` referenced as generated media (`images`/`videos`) by a quest in this session.
  findGeneratedMediaKeysInSession: (sessionId: string, keys: string[]) => Promise<string[]>;
  // Atomic $addToSet onto `generationJobs`, so a chat's job card survives the chat process dying.
  addGenerationJobs: (questId: string, jobs: GenerationJobRef[]) => Promise<void>;
}

/**
 * Valid status values for sub-quests.
 * Canonical vocabulary - the mongoose schema, zod schemas, and client all
 * derive from these constants.
 */
export const SUBQUEST_STATUS_VALUES = ['not_started', 'in_progress', 'completed', 'skipped', 'deleted'] as const;
export type SubQuestStatus = (typeof SUBQUEST_STATUS_VALUES)[number];

/**
 * Status of a review gate on a sub-quest
 */
export const REVIEW_GATE_STATUS_VALUES = ['pending', 'approved', 'rejected'] as const;
export type ReviewGateStatus = (typeof REVIEW_GATE_STATUS_VALUES)[number];

/**
 * Valid complexity ratings for quests.
 * Canonical vocabulary - matches what the planner generates and validates
 * (Easy < 1 hour, Medium 1-4 hours, Hard > 4 hours).
 */
export const QUEST_COMPLEXITY_VALUES = ['Easy', 'Medium', 'Hard'] as const;
export type QuestComplexity = (typeof QUEST_COMPLEXITY_VALUES)[number];

/**
 * Retired vocabularies, and what each token meant, so a document written before the vocabulary
 * was unified can be interpreted in ONE place instead of every reader re-guessing.
 *
 * SCOPED TO SUB-QUEST STATUS ONLY. Several of these tokens are live canonical values in a
 * NEIGHBOURING vocabulary: `pending`, `blocked` and `failed` are all current members of
 * NODE_STATUS_VALUES in ./QuestNodeTypes.ts, persisted by a live mongoose enum
 * (packages/database/src/models/content/QuestNodeModel.ts). Retired here does not mean retired
 * there, and running these tables over a quest-node status would silently corrupt it. Nothing
 * projects a node status onto a sub-quest today, which is what keeps the two apart.
 *
 * Only tokens with a documented provenance are listed. `pending` and `in-progress` were the V2
 * questmaster artifact zod schema's statuses (`pending` was its initial state); `blocked` came
 * from the deleted V1 artifact repository interface; the lowercase complexities were that same
 * V2 schema's ratings. Speculative aliases are deliberately absent: a status reader in the UI
 * has long branched on `done`/`started`/`failed`/`error` too, but none of those was ever a
 * SUB-QUEST status, so treating them as this vocabulary's history would be inventing it.
 *
 * `blocked -> not_started` is the one judgment call rather than a rename: the canonical
 * sub-quest vocabulary has no blocked state, and unblocked-and-not-yet-begun is the closest
 * true meaning.
 *
 * SAME TRAP ON COMPLEXITY: `low`/`medium`/`high` are retired complexity ratings here while being
 * the live canonical `priority` values on the very same document (QuestMasterPlanModel's
 * `priority` enum). Never point normalizeQuestComplexity at a priority - it would rewrite every
 * one of them into a plausible-looking wrong answer.
 */
export const LEGACY_SUBQUEST_STATUS_ALIASES: Readonly<Record<string, SubQuestStatus>> = {
  'in-progress': 'in_progress',
  pending: 'not_started',
  blocked: 'not_started',
};

export const LEGACY_QUEST_COMPLEXITY_ALIASES: Readonly<Record<string, QuestComplexity>> = {
  low: 'Easy',
  medium: 'Medium',
  high: 'Hard',
};

/**
 * Resolve a persisted sub-quest status to the canonical vocabulary.
 *
 * Returns `null` for a token that is neither canonical nor a known retired alias. That is
 * deliberate and load-bearing: collapsing an unrecognized value into `not_started` would make an
 * unreadable row indistinguishable from a genuinely-unstarted one, and would let a migration
 * silently rewrite data whose meaning nobody actually knows. Callers must decide - the migration
 * skips and logs.
 */
export const normalizeSubQuestStatus = (value: unknown): SubQuestStatus | null => {
  if (typeof value !== 'string') return null;
  if ((SUBQUEST_STATUS_VALUES as readonly string[]).includes(value)) return value as SubQuestStatus;
  // Object.hasOwn, not `?? null`: these alias tables are plain object literals, so a stored token
  // naming an Object.prototype member ('constructor', 'toString', '__proto__') would resolve to
  // the INHERITED member, the nullish coalesce would never fire, and this would return a function
  // typed as a SubQuestStatus. The migration writes exactly what this returns, through the raw
  // driver, so that lands in the database.
  return Object.hasOwn(LEGACY_SUBQUEST_STATUS_ALIASES, value) ? LEGACY_SUBQUEST_STATUS_ALIASES[value] : null;
};

/** Complexity counterpart of normalizeSubQuestStatus, with the same null-on-unknown contract. */
export const normalizeQuestComplexity = (value: unknown): QuestComplexity | null => {
  if (typeof value !== 'string') return null;
  if ((QUEST_COMPLEXITY_VALUES as readonly string[]).includes(value)) return value as QuestComplexity;
  return Object.hasOwn(LEGACY_QUEST_COMPLEXITY_ALIASES, value) ? LEGACY_QUEST_COMPLEXITY_ALIASES[value] : null;
};

/**
 * A blocker preventing progress on the quest plan
 */
export type QuestBlocker = {
  id: string;
  description: string;
  relatedQuestId?: string;
  relatedSubQuestId?: string;
  createdAt: Date;
  resolvedAt?: Date;
  resolution?: string;
};

/**
 * A recorded decision with rationale for audit trail
 */
export type QuestDecision = {
  id: string;
  description: string;
  rationale: string;
  madeBy: string; // 'ai' | userId
  madeAt: Date;
  relatedQuestId?: string;
  relatedSubQuestId?: string;
};

/**
 * Structured handoff state for session continuity.
 * Written by the AI at session end so the next session can resume with full context.
 */
export type QuestHandoff = {
  summary: string;
  nextSteps: string[];
  pendingDecisions: string[];
  blockers: string[];
  lastUpdatedBy: string; // session ID
  updatedAt: Date;
};

// QuestMasterData interface for frontend display
export interface QuestMasterData {
  id: string;
  title: string;
  description: string;
  complexity: string;
  subQuests: {
    id: string;
    title: string;
    status: SubQuestStatus;

    /**
     * Associated quest(chat history item) id that performed this sub-quest
     */
    questId?: string;

    /**
     * Timestamp when this sub-quest was started (for time tracking)
     */
    startedAt?: number;

    /**
     * Evidence of what was accomplished when this sub-quest was completed.
     * Links to artifacts, descriptions of output, or references to results.
     */
    evidence?: string;

    /**
     * If true, the AI should stop at this sub-quest and wait for human approval
     * before proceeding to the next step.
     */
    reviewGate?: boolean;

    /**
     * Status of the review gate (only meaningful when reviewGate is true)
     */
    reviewStatus?: ReviewGateStatus;

    /**
     * Human feedback on the review gate
     */
    reviewNote?: string;
  }[];
}

export interface IQuestMasterPlan {
  /**
   * The ID of the notebook where the quest plan was created
   */
  notebookId: string;

  goal: string;

  quests: QuestMasterData[];

  /**
   * User who owns this quest plan (for cross-session access)
   */
  userId?: string;

  /**
   * Visibility scope for the quest plan
   */
  visibility?: 'session' | 'user' | 'team' | 'public';

  /**
   * Current state of the quest plan
   */
  state?: 'draft' | 'active' | 'paused' | 'completed' | 'archived';

  /**
   * Last time this quest plan was accessed
   */
  lastAccessedAt?: Date;

  /**
   * Track which sessions have accessed this quest plan
   */
  sessionHistory?: Array<{
    sessionId: string;
    lastAccessed: Date;
    actions: number;
  }>;

  /**
   * Metrics for tracking progress and time
   */
  metrics?: {
    totalTimeSpent: number;
    completionRate: number;
    subQuestsCompleted: number;
    subQuestsTotal: number;
    lastProgress?: Date;
  };

  /**
   * User-defined tags for organization
   */
  tags?: string[];

  /**
   * Priority level
   */
  priority?: 'low' | 'medium' | 'high' | 'critical';

  /**
   * For cloned/forked plans
   */
  parentPlanId?: string;

  /**
   * Users who have access (for team collaboration)
   */
  sharedWith?: string[];

  /**
   * Structured handoff state for session continuity.
   * Written at session end so the next session resumes with full context.
   */
  handoff?: QuestHandoff;

  /**
   * Active and resolved blockers preventing progress
   */
  blockers?: QuestBlocker[];

  /**
   * Decision log with rationale for audit trail
   */
  decisions?: QuestDecision[];
}

export interface IQuestMasterPlanDocument extends IQuestMasterPlan, IMongoDocument {}

export interface IQuestMasterPlanRepository extends IBaseRepository<IQuestMasterPlanDocument> {
  findByNotebookId(notebookId: string): Promise<IQuestMasterPlanDocument[]>;

  // Every write below that takes a userId matches only while that user still owns the plan or is in
  // its sharedWith, and it is not soft-deleted; otherwise it is a no-op (null / false / throw).
  updateTaskStatus(
    questMasterPlanId: string,
    userId: string,
    mainQuestId: string,
    subQuestId: string,
    status: QuestMasterData['subQuests'][number]['status']
  ): Promise<IQuestMasterPlanDocument | null>;

  getSubQuest(
    questMasterPlanId: string,
    mainQuestId: string,
    subQuestId: string
  ): Promise<QuestMasterData['subQuests'][number] | null>;

  // New methods for cross-session persistence
  findByUserId(
    userId: string,
    options?: {
      state?: string;
      tags?: string[];
      limit?: number;
      offset?: number;
      includeQuests?: boolean;
    }
  ): Promise<IQuestMasterPlanDocument[]>;

  // Optimized method that returns plans, total count, and stats
  findByUserIdWithCount(
    userId: string,
    options?: {
      state?: string;
      tags?: string[];
      limit?: number;
      offset?: number;
      includeQuests?: boolean;
    }
  ): Promise<{
    plans: IQuestMasterPlanDocument[];
    total: number;
    stats: { active: number; paused: number; completed: number; archived: number; totalTimeSpent: number };
  }>;

  findAccessibleByUserId(
    userId: string,
    options?: { limit?: number; offset?: number }
  ): Promise<IQuestMasterPlanDocument[]>;

  continueInSession(planId: string, sessionId: string, userId: string): Promise<IQuestMasterPlanDocument>;

  /** Paused -> active, gated on owner/sharee and not-deleted; null when nothing matched. */
  resumeIfPaused(planId: string, userId: string): Promise<IQuestMasterPlanDocument | null>;

  updateQuestProgress(
    planId: string,
    userId: string,
    questId: string,
    subQuestId: string,
    updates: {
      status?: SubQuestStatus;
      timeSpent?: number;
      chatMessageId?: string;
      startedAt?: number;
      evidence?: string;
    },
    options?: {
      autoResumeIfPaused?: boolean;
    }
  ): Promise<IQuestMasterPlanDocument | null>;

  updateMetrics(planId: string): Promise<IQuestMasterPlanDocument | null>;

  // Validates if a state transition is allowed
  isValidStateTransition(fromState: string, toState: string): boolean;

  // Atomically updates notebookId only if it matches expected value (prevents race conditions)
  atomicUpdateNotebookId(
    planId: string,
    userId: string,
    expectedNotebookId: string,
    newNotebookId: string
  ): Promise<boolean>;

  // Durable workflow state methods

  /**
   * Write or update the handoff state for session continuity.
   * Called at session end so the next session can resume with full context.
   */
  updateHandoff(planId: string, userId: string, handoff: QuestHandoff): Promise<IQuestMasterPlanDocument | null>;

  /**
   * Add a blocker to the plan
   */
  addBlocker(planId: string, userId: string, blocker: QuestBlocker): Promise<IQuestMasterPlanDocument | null>;

  /**
   * Resolve an existing blocker
   */
  resolveBlocker(
    planId: string,
    userId: string,
    blockerId: string,
    resolution: string
  ): Promise<IQuestMasterPlanDocument | null>;

  /**
   * Record a decision with rationale for audit trail
   */
  addDecision(planId: string, userId: string, decision: QuestDecision): Promise<IQuestMasterPlanDocument | null>;

  /**
   * Update the review gate status on a sub-quest (approve/reject with feedback)
   */
  updateReviewGate(
    planId: string,
    userId: string,
    questId: string,
    subQuestId: string,
    reviewStatus: ReviewGateStatus,
    reviewNote?: string
  ): Promise<IQuestMasterPlanDocument | null>;
}

import '../../registerMongoosePlugins';
import mongoose, { Model, model, Schema } from 'mongoose';
import { organizationContentPolicyPlugin } from '../../utils/organizationSharingPolicy';
import { temporarySessionPlugin } from '../../utils/temporarySessionPlugin';
import BaseRepository, { convertId } from '@bike4mind/db-core';
import {
  ShareableDocumentRepository,
  ShareableDocumentSchema,
  SpaceShareableSchema,
  updateAccessArms,
} from '../content/SharableDocumentModel';
import {
  DATA_LAKE_GROUNDING_MODES,
  PERSISTED_SESSION_SUMMARY_TRIGGERS,
  ISession,
  ISessionDocument,
  ISessionRepository,
  IUserDocument,
  ListSessionChangesByUserQuery,
  ListSessionsByUserQuery,
  SearchOptions,
  SESSION_ORIGIN_CHANNELS,
  SessionListFilters,
  SessionListKeyset,
  SessionListKeysetField,
  SessionListPage,
  SessionListPageOptions,
  SERVER_OWNED_SESSION_FIELDS,
  isSessionListKeysetField,
  SessionOriginChannel,
  tagAttemptDueFilter,
  SessionResponseSchema,
  SESSION_RETENTION_MODES,
  INCLUDE_TEMPORARY_SESSIONS_OPTION,
  ADMIN_ASSISTANT_SURFACE,
  CREATION_RETAINED_ORIGIN_CHANNELS,
} from '@bike4mind/common';
import { softDeletePlugin, usableObjectIds } from '../../utils/mongo';
import User from './UserModel';
import { NotFoundError } from '@bike4mind/common';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { Quest as QuestModel } from '../content/QuestModel';

// The public session fields, minus the id pair Mongo returns anyway, so findPageByIds cannot load
// less than toPublicSession (apps/client/server/sessions) emits.
const PUBLIC_SESSION_PROJECTION = Object.keys(SessionResponseSchema.shape)
  .filter(key => key !== 'id' && key !== '_id')
  .join(' ');

// This is the canonical name of the model, used in determining the collection name in Mongo.
// If this changes, you'll need to adjust a few parallel mentions in the code (build will fail
// and tell you which ones).  You'll also need to move any documents in the old collection to
// the new one.
const ModelName = 'SessionModel';

const TagSchema = new Schema(
  {
    name: { type: String, required: true },
    strength: { type: Number, required: true },
  },
  {
    _id: false,
    id: false,
    versionKey: false,
  }
);

const SessionOriginSchema = new Schema(
  {
    channel: { type: String, enum: [...SESSION_ORIGIN_CHANNELS], required: true },
    apiKeyId: { type: String, required: false },
    slackWorkflow: { type: Boolean, required: false },
  },
  {
    _id: false,
    id: false,
    versionKey: false,
  }
);

/**
 * Mongo filter clauses for SessionListFilters; {} when none is set. Shared by the own-list
 * (searchByUserId) and the shared-list query (apps/client getSharedSessionsByUser) so the two agree.
 *
 * A session with no recorded origin predates the field and renders as 'web', so it matches 'web'
 * and is excluded with it. The origin arm is an `$in` over the remaining channels (not `$ne`/`$nin`)
 * so the planner can use point bounds on the userId + origin.channel + lastUpdated index below and
 * merge-sort them. The image arm uses `$not: { $gt: 0 }` so a row with no imageCount counts as none.
 */
export function sessionListFilterQuery(filters: SessionListFilters = {}): Record<string, unknown> {
  const q: Record<string, unknown> = {};
  if (filters.origin || filters.excludeOrigin) {
    const channels: (SessionOriginChannel | null)[] = SESSION_ORIGIN_CHANNELS.filter(
      channel => (!filters.origin || channel === filters.origin) && channel !== filters.excludeOrigin
    );
    if (channels.includes('web')) channels.push(null);
    q['origin.channel'] = { $in: channels };
  }
  if (filters.hasImages === true) q.imageCount = { $gt: 0 };
  if (filters.hasImages === false) q.imageCount = { $not: { $gt: 0 } };
  return q;
}

/** The own-list filter shared by searchByUserId (offset, SPA) and listByUserId (cursor, public API). */
function ownSessionListQuery(
  userId: string,
  search: string | undefined,
  surface: string | undefined,
  filters: SessionListFilters = {}
): Record<string, unknown> {
  // Surface scoping: a specific surface returns only that product's sessions; otherwise the main
  // list excludes product-surface sessions ({ surface: null } matches null OR absent).
  const q: Record<string, unknown> = { userId, surface: surface ? surface : null };

  Object.assign(q, sessionListFilterQuery(filters));

  // Trimmed so a padded or whitespace-only term (e.g. a typed space) can't regex-match stray spacing.
  const term = search?.trim();
  if (term) {
    // Search name, summary, and tags via $or for better discovery.
    const escapedSearch = escapeRegex(term);
    q['$or'] = [
      { name: { $regex: escapedSearch, $options: 'si' } },
      { summary: { $regex: escapedSearch, $options: 'si' } },
      { 'tags.name': { $regex: escapedSearch, $options: 'si' } },
    ];
  }
  return q;
}

/**
 * The filter that resumes searchByUserId after `after`, matching its (field, _id) sort. Null when
 * the keyset cannot address a row (a non-ObjectId id, or a lastUpdated order with no timestamp).
 */
function sessionListKeysetClause(
  field: SessionListKeysetField,
  direction: 1 | -1,
  after: SessionListKeyset
): Record<string, unknown> | null {
  if (!mongoose.isObjectIdOrHexString(after.id)) return null;
  const id = new mongoose.Types.ObjectId(after.id);
  const beyond = direction === 1 ? '$gt' : '$lt';
  if (field === '_id') return { _id: { [beyond]: id } };
  if (!after.at) return null;
  return { $or: [{ [field]: { [beyond]: after.at } }, { [field]: after.at, _id: { [beyond]: id } }] };
}

function lastKeyset(
  rows: ReadonlyArray<{ _id: unknown; lastUpdated?: Date | null }>,
  field: SessionListKeysetField | undefined
): SessionListKeyset | undefined {
  const row = rows[rows.length - 1];
  if (!row || !field) return undefined;
  if (field === '_id') return { id: String(row._id) };
  return row.lastUpdated ? { id: String(row._id), at: new Date(row.lastUpdated) } : undefined;
}

export interface ISessionModel extends Model<ISessionDocument> {}

const SessionSchema = new Schema<ISession, ISessionModel, {}>(
  {
    name: { type: String, required: true },
    userId: { type: String, required: true },
    retentionOrganizationId: { type: String, immutable: true },
    organizationId: { type: String, immutable: true },
    lastUpdated: { type: Date, required: true },
    firstCreated: { type: Date, required: true },
    language: { type: String, required: false },
    knowledgeIds: [{ type: String, required: false }],
    ownerPinnedFileIds: { type: [String], default: undefined },
    artifactIds: [{ type: String, required: false }],
    toolIds: [{ type: String, required: false }],
    agentIds: [{ type: String, required: false }],
    systemPromptText: { type: String, required: false },
    systemPromptId: { type: String, required: false },
    surface: { type: String, required: false },
    // Immutable so no update can promote a temporary chat into a notebook; see temporarySessionPlugin.
    retentionMode: { type: String, enum: [...SESSION_RETENTION_MODES], required: false, immutable: true },
    enabledTools: [{ type: String, required: false }],
    productionCompositionId: { type: String, required: false },
    disabledTools: [{ type: String, required: false }],
    autoAddedTools: [{ type: String, required: false }],
    disableUserIntegrations: { type: Boolean, required: false },
    userSetFields: { type: [String], required: false, default: undefined },
    forceKnowledgeRetrieval: { type: Boolean, required: false },
    retrievalTags: [{ type: String, required: false }],
    // DELIBERATELY no default: absent must stay distinguishable from false, since `retrievalTags`
    // itself hydrates to [] either way. See SessionTypes.lakeScopeExplicit.
    lakeScopeExplicit: { type: Boolean, required: false },
    // No default: unset falls back to the lake selection (see effectiveIncludeLibraryFiles).
    includeLibraryFiles: { type: Boolean, required: false },
    promptCacheTtl: { type: String, enum: ['5m', '1h'], required: false },
    // default: undefined (not []) - keeps "field present" a meaningful marker of manage-but-not-
    // member admission, distinct from an ordinary session that never went through it. Written ONLY
    // by pages/api/v1/sessions/index.ts, as a separate authorized write AFTER its own canManageLake
    // check - never part of session creation's own input, so fork/clone/snip cannot copy it.
    preauthorizedLakeIds: { type: [String], default: undefined },
    // Resolved from the lake at create time (resolveLakeSessionDefaults). DELIBERATELY no default -
    // a session not created for a lake must read back undefined, which the completion path's corpus
    // defer plan treats as its pre-existing size-only behavior (a default here would change that).
    corpusGroundingMode: { type: String, enum: [...DATA_LAKE_GROUNDING_MODES], required: false },
    retrievalExcludeFilenameMarkers: [{ type: String, required: false }],
    retrievalVectorizedOnly: { type: Boolean, required: false },
    citationStyle: { type: String, enum: ['named', 'indexed'], required: false },
    temperature: { type: Number, required: false },
    maxToolCalls: { type: Number, required: false, min: 1 },
    kbMaxSearches: { type: Number, required: false, min: 1, max: 10 },
    kbMaxRetrieves: { type: Number, required: false, min: 1, max: 10 },
    autoNamePlaceholder: { type: String, required: false },
    tutorial: {
      type: new Schema(
        { owner: { type: String, enum: ['core'], required: true }, moduleId: { type: String, required: true } },
        { _id: false }
      ),
      required: false,
    },
    openaiConversationId: { type: String, required: false },
    claudeConversationId: { type: String, required: false },
    summary: { type: String, required: false },
    summaryAt: { type: Date, required: false },
    summaryModelId: { type: String, required: false },
    summaryTrigger: { type: String, enum: [...PERSISTED_SESSION_SUMMARY_TRIGGERS], required: false },
    contextSummary: { type: String, required: false },
    contextSummaryUpToQuestId: { type: String, required: false },
    contextSummaryAt: { type: Date, required: false },
    contextSummaryModelId: { type: String, required: false },
    tags: { type: [TagSchema], required: false },
    // Pairs with `tags` the way `summaryAt` pairs with `summary`. The schema is strict, so WITHOUT
    // this declaration the field is dropped from every write and the `!session.taggedAt` gate in
    // apps/workers/src/events/spider.ts re-tags notebooks it already paid a completion to tag.
    taggedAt: { type: Date, required: false },
    // Same strict-schema hazard as `taggedAt` above: undeclared means silently dropped, and the
    // retry gate would read permanently unattempted. Records that a completion was spent and
    // produced nothing, which is what bounds the retry - NOT that tags exist.
    tagLastAttemptAt: { type: Date, required: false },
    clonedSourceId: { type: String, required: false },
    forkedSourceId: { type: String, required: false },
    isAutoNamed: { type: Boolean, required: false },
    lastUsedModel: { type: String, required: false },
    curatedNotebookFileId: { type: String, required: false }, // Points to the latest curated markdown file
    curatedAt: { type: Date, required: false }, // When the notebook was last curated
    curationContentHash: { type: String, required: false }, // Hash of the last curation's inputs (content + type + options); lets an unchanged re-curation reuse the file and skip the LLM
    messageCount: { type: Number, required: false }, // Lazy-loaded count of messages - calculated on first read
    // Stamped once at creation by the create paths (see ISessionOrigin); never rewritten.
    origin: { type: SessionOriginSchema, required: false, immutable: true },
    // Only ever moved by incrementImageCount's $inc; see ISession.imageCount.
    imageCount: { type: Number, required: false, default: 0, min: 0 },
    slackMetadata: {
      type: {
        channelId: { type: String, required: true },
        threadTs: { type: String, required: false },
        createdFromSlack: { type: Boolean, required: true },
        workspaceId: { type: String, required: false }, // For async notification
      },
      required: false,
      _id: false,
    },
    // Conversation context for low-effort prompt handling
    // Tracks recently mentioned entities to enable reference resolution
    conversationContext: {
      type: {
        github: {
          type: {
            repos: [
              {
                owner: { type: String, required: true },
                repo: { type: String, required: true },
                mentionedAt: { type: Date, required: true },
                source: { type: String, enum: ['user', 'assistant', 'tool_result'], required: true },
              },
            ],
            prs: [
              {
                owner: { type: String, required: true },
                repo: { type: String, required: true },
                number: { type: Number, required: true },
                title: { type: String, required: false },
                mentionedAt: { type: Date, required: true },
                source: { type: String, enum: ['user', 'assistant', 'tool_result'], required: true },
              },
            ],
            issues: [
              {
                owner: { type: String, required: true },
                repo: { type: String, required: true },
                number: { type: Number, required: true },
                title: { type: String, required: false },
                mentionedAt: { type: Date, required: true },
                source: { type: String, enum: ['user', 'assistant', 'tool_result'], required: true },
              },
            ],
          },
          required: false,
          _id: false,
        },
        jira: {
          type: {
            projects: [
              {
                key: { type: String, required: true },
                name: { type: String, required: false },
                mentionedAt: { type: Date, required: true },
                source: { type: String, enum: ['user', 'assistant', 'tool_result'], required: true },
              },
            ],
            issues: [
              {
                key: { type: String, required: true },
                summary: { type: String, required: false },
                mentionedAt: { type: Date, required: true },
                source: { type: String, enum: ['user', 'assistant', 'tool_result'], required: true },
              },
            ],
          },
          required: false,
          _id: false,
        },
        confluence: {
          type: {
            spaces: [
              {
                key: { type: String, required: true },
                name: { type: String, required: false },
                mentionedAt: { type: Date, required: true },
                source: { type: String, enum: ['user', 'assistant', 'tool_result'], required: true },
              },
            ],
            pages: [
              {
                id: { type: String, required: true },
                title: { type: String, required: true },
                spaceKey: { type: String, required: false },
                mentionedAt: { type: Date, required: true },
                source: { type: String, enum: ['user', 'assistant', 'tool_result'], required: true },
              },
            ],
          },
          required: false,
          _id: false,
        },
        lastUpdated: { type: Date, required: true },
      },
      required: false,
      _id: false,
    },
    voiceReservedCredits: { type: Number, required: false, default: null },
    voiceSessionStartedAt: { type: Date, required: false, default: null },
    voiceConnectedAt: { type: Date, required: false, default: null },
    voiceLastActivityAt: { type: Date, required: false, default: null },
    // No default: $inc needs the field absent or numeric, never null.
    voiceBilledCredits: { type: Number, required: false },
    voiceHoldUserId: { type: String, required: false },
    voiceCallSlotId: { type: String, required: false },
    voiceHoldApiKeyId: { type: String, required: false },
    voiceMinimumCredits: { type: Number, required: false },
    voiceConnectBy: { type: Date, required: false },
    voiceProviderConversationId: { type: String, required: false },
    ...ShareableDocumentSchema,
    spaces: { type: [SpaceShareableSchema], default: undefined },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
  }
);

/** Marks are stored lowercase, as `knowledgeIds` can hold an ObjectId in either hex case. */
const canonicalPinId = (id: string) => (mongoose.isObjectIdOrHexString(id) ? id.toLowerCase() : id);

const pullPinned = (fabFileIds: string[]) => ({
  $pull: { knowledgeIds: { $in: fabFileIds }, ownerPinnedFileIds: { $in: fabFileIds.map(canonicalPinId) } },
});

export class SessionRepository extends BaseRepository<ISessionDocument> implements ISessionRepository {
  shareable: ISessionRepository['shareable'];
  /**
   * Explicit session for the queries below. Null means "let transactionAsyncLocalStorage decide",
   * which is what callers should want: this instance is shared, so a session assigned here
   * outlives the transaction that created it and the next reader fails with "Use of expired
   * sessions". Nothing sets it today.
   */
  ctx: mongoose.mongo.ClientSession | null;
  private questModel?: Model<unknown>;

  constructor(
    private sessionModel: ISessionModel,
    extensions: {
      shareable: ISessionRepository['shareable'];
      questModel?: Model<unknown>;
    }
  ) {
    super(sessionModel);
    this.sessionModel = sessionModel;
    this.shareable = extensions.shareable;
    this.questModel = extensions.questModel;
    this.ctx = null;
  }

  // `ownerPinnedFileIds` is never `$set` by an update, and a replaced `knowledgeIds` drops the marks that left it.
  protected async _plainUpdate<D = ISessionDocument>(
    idFilter: Record<string, unknown>,
    data: Record<string, unknown>,
    options?: Record<string, unknown>,
    extraOps?: Record<string, unknown>
  ): Promise<D | null> {
    const { ownerPinnedFileIds: _marks, ...writable } = data;
    const prune = Array.isArray(writable.knowledgeIds)
      ? { $pull: { ownerPinnedFileIds: { $nin: writable.knowledgeIds.map(id => canonicalPinId(String(id))) } } }
      : undefined;
    return super._plainUpdate<D>(idFilter, writable, options, prune ? { ...extraOps, ...prune } : extraOps);
  }

  protected async _versionedUpdate<D = ISessionDocument>(
    idFilter: Record<string, unknown>,
    data: Record<string, unknown>,
    options?: Record<string, unknown>
  ): Promise<D | null> {
    // No caller replaces `knowledgeIds` through the guarded path, so only the direct write is refused.
    const { ownerPinnedFileIds: _marks, ...writable } = data;
    return super._versionedUpdate<D>(idFilter, writable, options);
  }

  async search(
    search: string | undefined,
    filters: {
      userId?: string;
      shared?: boolean;
      projectIds?: string[];
    },
    pagination: {
      page: number;
      limit: number;
    },
    orderBy: {
      field: string;
      direction: 'asc' | 'desc';
    }
  ) {
    const user = await User.findById(filters.userId!);
    const findQuery = this.sessionModel.find();

    if (!user) throw new NotFoundError('User not found');

    if (search) {
      findQuery.where('name', { $regex: escapeRegex(search), $options: 'si' });
    }

    if (filters.shared && filters.userId) {
      findQuery.where(this.shareable.findAllAccessible(user));
    } else if (filters.userId) {
      findQuery.where('userId', filters.userId);
    }

    if (filters.projectIds) {
      findQuery.where('projectIds', { $in: filters.projectIds });
    }

    const total = await this.sessionModel.countDocuments(findQuery.getQuery());

    findQuery
      .skip(pagination.limit * (pagination.page - 1))
      .limit(pagination.limit + 1)
      .sort({ [orderBy.field]: orderBy.direction, _id: orderBy.direction });

    const result = await findQuery.exec();
    const hasMore = result.length === pagination.limit + 1;
    if (hasMore) result.pop();

    await this.fillMissingMessageCounts(result);

    return {
      data: result,
      hasMore,
      total,
    };
  }

  /**
   * Partial update that matches only while `user` still holds update access and the session is not
   * soft-deleted, so a revocation or delete landing between the authorizing read and this write
   * makes it a no-op (null) instead of a write. softDeletePlugin's update hook already adds
   * `deletedAt: null`; the explicit filter is redundant but keeps the contract visible here.
   */
  async updateWithUpdateAccess(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    data: Partial<ISessionDocument> & { id: string },
    opts?: { includeGlobalWrite?: boolean }
  ): Promise<ISessionDocument | null> {
    const { id, ...updateData } = data;
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this._plainUpdate(
      { _id: convertId(id), deletedAt: null, $or: updateAccessArms(user, opts) },
      updateData as Record<string, unknown>
    );
  }

  /**
   * updateWithUpdateAccess that ADDS `knowledgeIds` ($addToSet) instead of `$set`-ing the whole list,
   * so a detach or attach that lands between the caller's read and this write survives it.
   */
  async addKnowledgeIdsWithUpdateAccess(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    data: Partial<Omit<ISessionDocument, 'knowledgeIds'>> & { id: string },
    knowledgeIds: string[],
    opts?: { includeGlobalWrite?: boolean; ownerPinnedFileIds?: string[] }
  ): Promise<ISessionDocument | null> {
    // `knowledgeIds` is written by the `$addToSet` below, so it must not also reach the `$set` - a
    // hydrated doc passes the parameter type structurally. `__v` is stripped by _plainUpdate.
    const { id, knowledgeIds: _replacedList, ...setData } = data as typeof data & { knowledgeIds?: unknown };
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this._plainUpdate(
      { _id: convertId(id), deletedAt: null, $or: updateAccessArms(user, opts) },
      setData as Record<string, unknown>,
      undefined,
      {
        $addToSet: {
          knowledgeIds: { $each: knowledgeIds },
          ...(opts?.ownerPinnedFileIds?.length && {
            ownerPinnedFileIds: { $each: opts.ownerPinnedFileIds.map(canonicalPinId) },
          }),
        },
      }
    );
  }

  /** The detaching counterpart of addKnowledgeIdsWithUpdateAccess: `$pull`s only the given ids. */
  async removeKnowledgeIdsWithUpdateAccess(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    data: Partial<Omit<ISessionDocument, 'knowledgeIds'>> & { id: string },
    knowledgeIds: string[],
    opts?: { includeGlobalWrite?: boolean }
  ): Promise<ISessionDocument | null> {
    // Kept out of the `$set` for the same reason as in addKnowledgeIdsWithUpdateAccess.
    const { id, knowledgeIds: _replacedList, ...setData } = data as typeof data & { knowledgeIds?: unknown };
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this._plainUpdate(
      { _id: convertId(id), deletedAt: null, $or: updateAccessArms(user, opts) },
      setData as Record<string, unknown>,
      undefined,
      { $pull: { knowledgeIds: { $in: knowledgeIds }, ownerPinnedFileIds: { $in: knowledgeIds.map(canonicalPinId) } } }
    );
  }

  /** Attaches the copy superseding `retiredId`, carrying the owner's mark with it in the same write. */
  async addReplacementKnowledgeId(sessionId: string, retiredId: string, replacementId: string) {
    if (!mongoose.isObjectIdOrHexString(sessionId)) return;
    const marked = await this.sessionModel.updateOne(
      { _id: sessionId, ownerPinnedFileIds: canonicalPinId(retiredId) },
      { $addToSet: { knowledgeIds: replacementId, ownerPinnedFileIds: canonicalPinId(replacementId) } },
      { runValidators: true }
    );
    if (marked.matchedCount > 0) return;
    await this.sessionModel.updateOne(
      { _id: sessionId },
      { $addToSet: { knowledgeIds: replacementId } },
      { runValidators: true }
    );
  }

  async upsertByOpenaiConversationId(openaiConversationId: string, update: Partial<ISession>) {
    // Scope the match to the owner: the conversation id is client-controlled (it comes
    // straight from the uploaded export), so without userId a forged id colliding with
    // another user's session would match their row and re-own it via $set. Scoping is
    // safe because no unique index exists on openaiConversationId, so a cross-tenant
    // collision falls through to upsert and inserts a fresh row for this user.
    const { userId } = update;
    if (!userId) {
      throw new Error('upsertByOpenaiConversationId requires userId in update to scope ownership');
    }
    const query = this.sessionModel.findOneAndUpdate(
      { openaiConversationId, userId },
      { $set: update },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );
    // Only attach an explicit session when one is set; .session(null) overrides
    // transactionAsyncLocalStorage propagation and silently breaks atomicity.
    if (this.ctx) {
      query.session(this.ctx);
    }
    return query;
  }
  async upsertByClaudeConversationId(claudeConversationId: string, update: Partial<ISession>) {
    // See `upsertByOpenaiConversationId` above: scope the match to the owner so a forged
    // client-controlled conversation id cannot re-own another user's session.
    const { userId } = update;
    if (!userId) {
      throw new Error('upsertByClaudeConversationId requires userId in update to scope ownership');
    }
    const query = this.sessionModel.findOneAndUpdate(
      { claudeConversationId, userId },
      { $set: update },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    );
    // See `upsertByOpenaiConversationId` above.
    if (this.ctx) {
      query.session(this.ctx);
    }
    return query;
  }
  async incrementImageCount(sessionId: string, count: number) {
    if (count <= 0 || !mongoose.isObjectIdOrHexString(sessionId)) return;
    await this.sessionModel.updateOne({ _id: sessionId }, { $inc: { imageCount: count } });
  }
  async findByIdAndUserId(id: string, userId: string) {
    // A non-ObjectId id can never address a row - report no such row, not a CastError the
    // calling route cannot attribute. Same contract as `BaseRepository.findById`.
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this.sessionModel.findOne({ _id: id, userId });
  }
  async findRecentlyUpdatedByUserId(userId: string, ctx: mongoose.mongo.ClientSession | null = null) {
    const query = this.sessionModel.findOne({ userId }).sort({ lastUpdated: -1 }).limit(1);
    // Gate on truthy session; default `ctx = null` would otherwise pass
    // .session(null) and silently override ALS propagation.
    if (ctx) {
      query.session(ctx);
    }
    return query;
  }
  /** Sessions created before `createdAfter` are skipped, so a caller can stop reusing one close to its expiry. */
  async findLatestTemporaryByUserAndSurface(userId: string, surface: string, createdAfter: Date) {
    return this.sessionModel
      .findOne({ userId, surface, retentionMode: 'temporary', createdAt: { $gt: createdAfter } })
      .sort({ createdAt: -1, _id: -1 })
      .limit(1);
  }
  /** The creation/closable split mirrors isClosableTemporarySession (@bike4mind/common). `excludeIds` lets one run page past sessions it could not erase. */
  async findExpiredTemporarySessionIds(
    {
      createdBefore,
      idleBefore,
      closedBefore,
      excludeIds = [],
    }: { createdBefore: Date; idleBefore: Date; closedBefore: Date; excludeIds?: string[] },
    limit: number
  ) {
    const retainedChannels = [...CREATION_RETAINED_ORIGIN_CHANNELS];
    const rows = await this.sessionModel
      .find(
        {
          retentionMode: 'temporary',
          legalHold: { $ne: true },
          ...(excludeIds.length > 0 && { _id: { $nin: excludeIds } }),
          $or: [
            {
              $or: [{ surface: ADMIN_ASSISTANT_SURFACE }, { 'origin.channel': { $in: retainedChannels } }],
              createdAt: { $lt: createdBefore },
            },
            {
              surface: { $ne: ADMIN_ASSISTANT_SURFACE },
              'origin.channel': { $nin: retainedChannels },
              $or: [{ deletedAt: { $lt: closedBefore } }, { deletedAt: null, updatedAt: { $lt: idleBefore } }],
            },
          ],
        },
        { _id: 1 }
      )
      .setOptions({ includeDeleted: true, [INCLUDE_TEMPORARY_SESSIONS_OPTION]: true })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean();
    return rows.map(row => String(row._id));
  }
  async searchByUserId(
    search: string | undefined,
    userId: string,
    options: SearchOptions<ISessionDocument>,
    surface?: string,
    filters: SessionListFilters = {},
    page: SessionListPageOptions = {}
  ): Promise<SessionListPage> {
    const q = ownSessionListQuery(userId, search, surface, filters);
    const { pagination, orderBy } = options;
    const field = String(orderBy.field);
    const direction = orderBy.direction === 'asc' ? 1 : -1;
    const keysetField = isSessionListKeysetField(field) ? field : undefined;

    if (page.after) {
      if (!keysetField) throw new Error(`searchByUserId cannot resume a keyset when ordered by ${field}`);
      const clause = sessionListKeysetClause(keysetField, direction, page.after);
      if (!clause) return { data: [], hasMore: false };
      q.$and = [clause];
    }

    // _id breaks ties, so rows with an equal sort value keep one order across pages and a keyset
    // can resume between them. Served by the (deletedAt, userId[, origin.channel], lastUpdated, _id) indexes.
    const sort: Record<string, 1 | -1> = { [field]: direction };
    if (field !== '_id') sort._id = direction;

    const query = this.sessionModel
      .find(q)
      // The route redacts these anyway; not reading them keeps large prompts off the list read.
      .select(SERVER_OWNED_SESSION_FIELDS.map(name => `-${name}`).join(' '))
      .sort(sort)
      .limit(pagination.limit + 1);
    if (!page.after) query.skip(pagination.limit * (pagination.page - 1));

    // Full hydrated documents, not lean(): older clients rely on schema defaults and the `id`
    // virtual being present on every row.
    const result = await query.exec();
    const hasMore = result.length > pagination.limit;
    if (hasMore) result.pop();
    await this.fillMissingMessageCounts(result);

    return { data: result, hasMore, last: hasMore ? lastKeyset(result, keysetField) : undefined };
  }
  async listByUserId({ userId, search, surface, filters, beforeId, limit }: ListSessionsByUserQuery) {
    // A non-ObjectId cursor id can never bound a page; callers validate it first (422), so this
    // only keeps a stray one from surfacing as a BSON cast 500.
    if (beforeId !== undefined && !mongoose.isObjectIdOrHexString(beforeId)) return [];
    const q = ownSessionListQuery(userId, search, surface, filters);
    if (beforeId !== undefined) q._id = { $lt: new mongoose.Types.ObjectId(beforeId) };
    return this.sessionModel.find(q).sort({ _id: -1 }).limit(limit);
  }
  async listChangesByUserId({ userId, search, surface, filters, since, after, limit }: ListSessionChangesByUserQuery) {
    if (after !== undefined && !mongoose.isObjectIdOrHexString(after.id)) return [];
    const q = ownSessionListQuery(userId, search, surface, filters);
    const changed: Record<string, unknown>[] = [{ updatedAt: { $gte: since } }];
    if (after !== undefined) {
      const afterId = new mongoose.Types.ObjectId(after.id);
      changed.push({ $or: [{ updatedAt: { $gt: after.at } }, { updatedAt: after.at, _id: { $gt: afterId } }] });
    }
    // `search` may already have claimed the top-level $or, so the keyset joins through $and.
    q.$and = changed;
    // Tombstones are the point: a deleted session is how a sync learns to drop its copy. Every soft
    // delete moves updatedAt (softDeletePlugin), so a delete always lands after the caller's mark.
    return this.sessionModel.find(q).setOptions({ includeDeleted: true }).sort({ updatedAt: 1, _id: 1 }).limit(limit);
  }
  async findAllWithKnowledgeId(knowledgeId: string) {
    return this.sessionModel.find({ knowledgeIds: { $in: [knowledgeId] } });
  }
  async removeSpaceShares(spaceId: string) {
    // `deletedAt: null` keeps this on the (deletedAt, spaces.spaceId) index; the timestamps stay put so
    // notebook lists do not reorder.
    const result = await this.sessionModel.updateMany(
      { deletedAt: null, 'spaces.spaceId': spaceId },
      { $pull: { spaces: { spaceId } } },
      { timestamps: false, runValidators: true }
    );
    return result.modifiedCount;
  }
  async pullKnowledgeIds(fabFileIds: string[]) {
    if (fabFileIds.length === 0) return 0;
    const result = await this.sessionModel.updateMany({ knowledgeIds: { $in: fabFileIds } }, pullPinned(fabFileIds));
    return result.modifiedCount;
  }
  async pullKnowledgeIdsFromSession(sessionId: string, fabFileIds: string[]) {
    if (fabFileIds.length === 0 || !mongoose.isObjectIdOrHexString(sessionId)) return false;
    // Matching on the ids too means a session holding none of them is not written at all, so its
    // timestamps are not bumped (which would reorder it in the session list).
    const result = await this.sessionModel.updateOne(
      { _id: sessionId, knowledgeIds: { $in: fabFileIds } },
      pullPinned(fabFileIds)
    );
    return result.modifiedCount > 0;
  }
  async pullKnowledgeIdsForUsers(userIds: string[], fabFileIds: string[]) {
    if (userIds.length === 0 || fabFileIds.length === 0) return 0;
    // `deletedAt: null` puts this on the (deletedAt, userId, lastUpdated) index and skips deleted notebooks.
    const result = await this.sessionModel.updateMany(
      { deletedAt: null, userId: { $in: userIds }, knowledgeIds: { $in: fabFileIds } },
      pullPinned(fabFileIds)
    );
    return result.modifiedCount;
  }
  /** Ids come from `project.sessionIds`, declared `[{ type: String }]` - see usableObjectIds. */
  async findAllByIds(ids: string[], options?: { includeDeleted?: boolean; includeTemporary?: boolean }) {
    const query = this.sessionModel.find({ _id: { $in: usableObjectIds(ids, 'SessionModel.findAllByIds') } });
    if (options?.includeDeleted) query.setOptions({ includeDeleted: true });
    if (options?.includeTemporary) query.setOptions({ [INCLUDE_TEMPORARY_SESSIONS_OPTION]: true });
    return query;
  }

  /**
   * One ascending-by-`_id` page of the given ids, public-shape fields only. Same liveness as
   * `findAllByIds` (the soft-delete plugin hides deleted rows); ids that cannot address a row are skipped.
   */
  async findPageByIds(ids: string[], { afterId, limit }: { afterId?: string; limit: number }) {
    if (afterId !== undefined && !mongoose.isObjectIdOrHexString(afterId)) return { data: [], hasMore: false };
    const idCondition: Record<string, unknown> = {
      $in: usableObjectIds(ids, 'SessionModel.findPageByIds').map(id => new mongoose.Types.ObjectId(id)),
    };
    if (afterId !== undefined) idCondition.$gt = new mongoose.Types.ObjectId(afterId);

    const result = await this.sessionModel
      .find({ _id: idCondition })
      .select(PUBLIC_SESSION_PROJECTION)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .exec();

    return { data: result.slice(0, limit), hasMore: result.length > limit };
  }

  async attachAgent(sessionId: string, agentId: string) {
    const session = await this.sessionModel.findByIdAndUpdate(
      sessionId,
      { $addToSet: { agentIds: agentId } },
      { returnDocument: 'after' }
    );
    if (!session) {
      throw new NotFoundError('Session not found');
    }
    return session;
  }

  async addAutoAddedTools(sessionId: string, toolNames: string[]) {
    if (toolNames.length === 0) return;
    await this.sessionModel.updateOne({ _id: sessionId }, { $addToSet: { autoAddedTools: { $each: toolNames } } });
  }

  async detachAgent(sessionId: string, agentId: string) {
    const session = await this.sessionModel.findByIdAndUpdate(
      sessionId,
      { $pull: { agentIds: agentId } },
      { returnDocument: 'after' }
    );
    if (!session) {
      throw new NotFoundError('Session not found');
    }
    return session;
  }

  async getAttachedAgents(sessionId: string) {
    const session = await this.sessionModel.findById(sessionId, 'agentIds');
    if (!session) {
      throw new NotFoundError('Session not found');
    }
    // Callers resolve each entry with agentRepository.findById, so one legacy entry that cannot
    // address a row took the whole attached-agent list down with it.
    return usableObjectIds(session.agentIds, 'SessionModel.getAttachedAgents');
  }

  async addArtifact(sessionId: string, artifactId: string) {
    const session = await this.sessionModel.findByIdAndUpdate(
      sessionId,
      { $addToSet: { artifactIds: artifactId } },
      { returnDocument: 'after' }
    );
    if (!session) {
      throw new NotFoundError('Session not found');
    }
    return session;
  }

  async removeArtifact(sessionId: string, artifactId: string) {
    const session = await this.sessionModel.findByIdAndUpdate(
      sessionId,
      { $pull: { artifactIds: artifactId } },
      { returnDocument: 'after' }
    );
    if (!session) {
      throw new NotFoundError('Session not found');
    }
    return session;
  }

  async getAttachedArtifacts(sessionId: string) {
    const session = await this.sessionModel.findById(sessionId, 'artifactIds');
    if (!session) {
      throw new NotFoundError('Session not found');
    }
    return session.artifactIds || [];
  }

  async countByUserId(userId: string) {
    const deletedAtFilter = {
      $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    };
    return this.sessionModel.countDocuments({ userId, ...deletedAtFilter });
  }

  /**
   * Untagged notebooks the tagging handler will actually spend an operations-model completion on.
   *
   * Narrower than `{ taggedAt: null }` on purpose. `sessionTagging.ts` aborts at its no-quest
   * branch BEFORE the completion and writes nothing, so a questless notebook stays `taggedAt:
   * null` and is re-counted on every run. The spider's credit pre-flight sizes a run from this
   * number, and `assertSessionOperationalCredits` only gates - it never debits - so counting that
   * notebook does not overcharge anyone; it refuses a low-balance admin a run that would have
   * spent nothing on it.
   *
   * `deletedAt: null` is stated on both queries. On the quest side it is load-bearing:
   * `softDeletePlugin` hooks only `find` and `findOne`, so `distinct` does NOT inherit it, while
   * the handler's gate IS a hooked `findOne` - omitting it would price a notebook whose only
   * quest is soft-deleted. On the session side the hook already applies and the term is belt and
   * braces, so this does not depend on which verbs the plugin happens to cover.
   * (`deletedAt: null` matches a missing field as well as a null one.)
   *
   * `tagAttemptDueFilter` excludes a notebook still inside its retry backoff. Without it this
   * would re-price, on every run, the notebook the backoff exists to stop paying for - the same
   * dispatch-vs-settlement gap in a new place.
   *
   * Loads one id per untagged notebook to build the `$in`, which is the same per-notebook scale
   * the spider itself already runs at.
   *
   * Must stay in step with the handler's gate (`determineSessionOperations` in
   * packages/server-utils/src/utils/sessionOperations.ts): quest existence AND the retry backoff. Both halves of
   * the backoff are declared together in `@bike4mind/common` so they cannot drift.
   */
  async countTaggableNotebooks(userId: string): Promise<number> {
    const untagged = await this.sessionModel
      .find({ userId, deletedAt: null, taggedAt: null, ...tagAttemptDueFilter() }, { _id: 1 })
      .lean();
    if (untagged.length === 0) return 0;

    const Quest: Model<unknown> = this.questModel || mongoose.models.Quest || mongoose.model('Quest');
    // `distinct` collapses a notebook's many quests to one entry, so the length IS the notebook
    // count - no second pass needed.
    const taggable = await Quest.distinct('sessionId', {
      sessionId: { $in: untagged.map(session => session._id.toString()) },
      deletedAt: null,
    });
    return taggable.length;
  }

  async countActiveVoiceSessionsByUserId(userId: string) {
    const sixtyMinutesAgo = new Date(Date.now() - 60 * 60 * 1000);
    return this.sessionModel.countDocuments({
      userId,
      voiceSessionStartedAt: { $gte: sixtyMinutesAgo },
    });
  }

  async addVoiceBilledCredits(sessionId: string, startedAt: Date, credits: number) {
    // Only a realtime hold (opened with the marker) is billed per response; a response frame against
    // any other hold gets null and is charged from the balance, so it can never re-price that hold.
    const before = await this.sessionModel.findOneAndUpdate(
      { _id: sessionId, voiceSessionStartedAt: startedAt, voiceBilledCredits: { $exists: true } },
      { $inc: { voiceBilledCredits: credits } },
      { returnDocument: 'before', projection: { voiceBilledCredits: 1 } }
    );
    return before ? (before.voiceBilledCredits ?? 0) : null;
  }

  async countOpenVoiceHolds(startedAfter: Date) {
    // Same partial index as findStaleVoiceHolds: keep the top-level `voiceReservedCredits: { $gt: 0 }`.
    return this.sessionModel.countDocuments({
      voiceReservedCredits: { $gt: 0 },
      voiceSessionStartedAt: { $gt: startedAfter },
    });
  }

  async findOpenAgentVoiceHoldsByUserId(userId: string, startedAfter: Date) {
    // Deleting the notebook does not end its call, so a hold counts whatever its session's state.
    const sessions = await this.sessionModel
      .find(
        {
          userId,
          voiceSessionStartedAt: { $gt: startedAfter },
          voiceReservedCredits: { $gt: 0 },
          voiceBilledCredits: { $exists: false },
        },
        { voiceSessionStartedAt: 1, voiceConnectedAt: 1, voiceLastActivityAt: 1, voiceProviderConversationId: 1 }
      )
      .setOptions({ includeDeleted: true, [INCLUDE_TEMPORARY_SESSIONS_OPTION]: true })
      .lean();
    return sessions.map(s => ({
      sessionId: String(s._id),
      voiceSessionStartedAt: s.voiceSessionStartedAt as Date,
      voiceConnectedAt: s.voiceConnectedAt ?? null,
      voiceLastActivityAt: s.voiceLastActivityAt ?? null,
      voiceProviderConversationId: s.voiceProviderConversationId ?? null,
    }));
  }

  async findStaleVoiceHolds(startedBefore: Date, realtimeStartedBefore: Date, limit: number) {
    // Served by the partial voiceSessionStartedAt_1_openVoiceHold index; keep the top-level
    // `voiceReservedCredits: { $gt: 0 }`, which is what lets the planner use it.
    const sessions = await this.sessionModel
      .find(
        {
          voiceReservedCredits: { $gt: 0 },
          $or: [
            { voiceBilledCredits: { $exists: false }, voiceSessionStartedAt: { $lt: startedBefore } },
            { voiceBilledCredits: { $exists: true }, voiceSessionStartedAt: { $lt: realtimeStartedBefore } },
          ],
        },
        {
          userId: 1,
          voiceReservedCredits: 1,
          voiceSessionStartedAt: 1,
          voiceConnectedAt: 1,
          voiceLastActivityAt: 1,
          voiceBilledCredits: 1,
          voiceHoldApiKeyId: 1,
          voiceProviderConversationId: 1,
        }
      )
      .sort({ voiceSessionStartedAt: 1 })
      .limit(limit)
      .lean();
    return sessions.map(s => ({
      id: s._id.toString(),
      userId: s.userId,
      voiceReservedCredits: s.voiceReservedCredits as number,
      voiceSessionStartedAt: s.voiceSessionStartedAt as Date,
      voiceConnectedAt: s.voiceConnectedAt ?? null,
      voiceLastActivityAt: s.voiceLastActivityAt ?? null,
      voiceHoldApiKeyId: s.voiceHoldApiKeyId ?? null,
      voiceProviderConversationId: s.voiceProviderConversationId ?? null,
      realtime: s.voiceBilledCredits != null,
    }));
  }

  async recordVoiceActivity(
    sessionId: string,
    at: Date,
    holdStartedAt?: Date | null,
    options: { realtimeOnly?: boolean } = {}
  ) {
    // Keyed on the hold's start when the signal names it, so a call still running elsewhere can
    // never mark a newer hold on the same session connected.
    // One pipeline update: the first signal sets voiceConnectedAt, and $max never moves activity back.
    const { matchedCount } = await this.sessionModel.updateOne(
      {
        _id: sessionId,
        voiceSessionStartedAt: holdStartedAt ?? { $ne: null },
        ...(options.realtimeOnly ? { voiceBilledCredits: { $exists: true } } : {}),
      },
      [
        {
          $set: {
            voiceConnectedAt: { $ifNull: ['$voiceConnectedAt', at] },
            voiceLastActivityAt: { $max: ['$voiceLastActivityAt', at] },
          },
        },
      ],
      { updatePipeline: true }
    );
    return matchedCount === 1;
  }

  async claimVoiceHold(sessionId: string, startedAt: Date, options?: { realtimeOnly?: boolean }) {
    // Matching on startedAt makes the claim one-shot per hold: only one of a concurrent
    // end, sweep or settlement frame wins, and a newer call's hold is never touched. The
    // pre-update billed total includes every response frame that charged the hold before it.
    // realtimeOnly matches only a hold carrying the realtime marker, as addVoiceBilledCredits does.
    const before = await this.sessionModel.findOneAndUpdate(
      {
        _id: sessionId,
        voiceSessionStartedAt: startedAt,
        ...(options?.realtimeOnly ? { voiceBilledCredits: { $exists: true } } : {}),
      },
      {
        $set: {
          voiceReservedCredits: null,
          voiceSessionStartedAt: null,
          voiceConnectedAt: null,
          voiceLastActivityAt: null,
        },
        $unset: {
          voiceBilledCredits: '',
          voiceHoldUserId: '',
          voiceHoldApiKeyId: '',
          voiceMinimumCredits: '',
          voiceConnectBy: '',
          voiceCallSlotId: '',
          voiceProviderConversationId: '',
        },
      },
      {
        returnDocument: 'before',
        projection: {
          voiceBilledCredits: 1,
          voiceHoldUserId: 1,
          voiceHoldApiKeyId: 1,
          voiceMinimumCredits: 1,
          voiceConnectBy: 1,
          voiceConnectedAt: 1,
          voiceLastActivityAt: 1,
          voiceProviderConversationId: 1,
        },
      }
    );
    return before
      ? {
          billedCredits: before.voiceBilledCredits ?? null,
          payerId: before.voiceHoldUserId ?? null,
          apiKeyId: before.voiceHoldApiKeyId ?? null,
          minimumCredits: before.voiceMinimumCredits ?? null,
          connectBy: before.voiceConnectBy ?? undefined,
          // As of the claim, so a connect signal that landed after the settler's own read still counts.
          connectedAt: before.voiceConnectedAt ?? undefined,
          lastActivityAt: before.voiceLastActivityAt ?? undefined,
          providerConversationId: before.voiceProviderConversationId ?? undefined,
        }
      : null;
  }

  async openVoiceHold(
    sessionId: string,
    priorStartedAt: Date | null,
    hold: {
      voiceReservedCredits: number | null;
      voiceSessionStartedAt: Date;
      realtime: boolean;
      payerId: string;
      apiKeyId?: string;
      /** The least the hold settles for once connected. */
      minimumCredits?: number | null;
      /** Billing starts here at the latest, even if no connect signal ever arrives. */
      connectBy?: Date;
      /** The call's lease in the platform call cap, freed when the call ends. */
      callSlotId?: string | null;
      /** The provider's id for this call's conversation; never changed once the hold is open. */
      providerConversationId?: string;
    }
  ) {
    // Conditional on the hold the bootstrap read: once it is settled (null) or, if it held no reserve
    // and so was never claimed, still that start. A concurrent bootstrap that already wrote its own
    // hold makes this match nothing, so only one of them keeps a reserve. The prior start matches
    // only without a reserve: a reserved hold whose settlement failed still owes it (settleVoiceHold),
    // so it must not be overwritten.
    // A JWT call must not inherit the key of an earlier key-opened call that was never claimed.
    const unset = {
      ...(hold.apiKeyId ? {} : { voiceHoldApiKeyId: '' }),
      ...(hold.realtime ? {} : { voiceBilledCredits: '' }),
      ...(hold.minimumCredits ? {} : { voiceMinimumCredits: '' }),
      ...(hold.connectBy ? {} : { voiceConnectBy: '' }),
      ...(hold.callSlotId ? {} : { voiceCallSlotId: '' }),
      ...(hold.providerConversationId ? {} : { voiceProviderConversationId: '' }),
    };
    const { matchedCount } = await this.sessionModel.updateOne(
      {
        _id: sessionId,
        $or: [
          { voiceSessionStartedAt: null },
          ...(priorStartedAt ? [{ voiceSessionStartedAt: priorStartedAt, voiceReservedCredits: null }] : []),
        ],
      },
      {
        $set: {
          voiceReservedCredits: hold.voiceReservedCredits,
          voiceSessionStartedAt: hold.voiceSessionStartedAt,
          // A fresh hold is connected only by its call's first activity signal (recordVoiceActivity).
          voiceConnectedAt: null,
          voiceLastActivityAt: null,
          voiceHoldUserId: hold.payerId,
          ...(hold.minimumCredits ? { voiceMinimumCredits: hold.minimumCredits } : {}),
          ...(hold.connectBy ? { voiceConnectBy: hold.connectBy } : {}),
          ...(hold.providerConversationId ? { voiceProviderConversationId: hold.providerConversationId } : {}),
          ...(hold.apiKeyId ? { voiceHoldApiKeyId: hold.apiKeyId } : {}),
          ...(hold.callSlotId ? { voiceCallSlotId: hold.callSlotId } : {}),
          // Realtime holds are billed per response against this marker (server/websocket/voiceSessionEnded.ts).
          ...(hold.realtime ? { voiceBilledCredits: 0 } : {}),
        },
        ...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
      }
    );
    return matchedCount === 1;
  }

  async findSessionIdsByUserId(userId: string) {
    const deletedAtFilter = {
      $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    };

    const sessions = await this.sessionModel.find({ userId, ...deletedAtFilter }, { _id: 1 }).lean();
    // Filter out any sessions with null/undefined _id to prevent toString() errors
    return sessions.filter(s => s._id != null).map(s => s._id.toString());
  }

  /**
   * Lazy-load message count for a session if not already calculated
   * This allows gradual population of messageCount without requiring a migration
   *
   * Uses atomic findOneAndUpdate to prevent race conditions where two concurrent
   * requests both try to calculate and set the count.
   *
   * @param sessionId - The session ID
   * @returns The message count for the session
   */
  async ensureMessageCount(sessionId: string): Promise<number> {
    // First, try to get existing count with atomic check-and-return
    const existingSession = await this.sessionModel.findById(sessionId, { messageCount: 1 });

    if (!existingSession) {
      return 0;
    }

    // If messageCount is already set, return it immediately
    if (existingSession.messageCount !== undefined && existingSession.messageCount !== null) {
      return existingSession.messageCount;
    }

    // Calculate the count - prefer injected questModel, fall back to dynamic lookup
    const Quest = this.questModel || mongoose.models.Quest || mongoose.model('Quest');
    const messageCount = await Quest.countDocuments({
      sessionId: sessionId,
      deletedAt: { $exists: false },
    });

    // Atomically set the count ONLY if it's still null/undefined (first writer wins)
    // This prevents race conditions where two requests calculate different counts
    const updated = await this.sessionModel.findOneAndUpdate(
      {
        _id: sessionId,
        $or: [{ messageCount: { $exists: false } }, { messageCount: null }],
      },
      { $set: { messageCount } },
      { returnDocument: 'after' }
    );

    // If update succeeded, return our calculated count
    // If update failed (another request set it first), return the existing value
    if (updated) {
      return messageCount;
    }

    // Another request set the count first, fetch the current value
    const refreshed = await this.sessionModel.findById(sessionId, { messageCount: 1 });
    return refreshed?.messageCount ?? messageCount;
  }

  /** Live (not soft-deleted) quest count per session id; ids with no quests are absent. Read-only. */
  private async countLiveMessages(sessionIds: string[]): Promise<Map<string, number>> {
    if (sessionIds.length === 0) return new Map();
    // Prefer injected questModel, fall back to dynamic lookup
    const Quest = this.questModel || mongoose.models.Quest || mongoose.model('Quest');
    const messageCounts: { _id: string; count: number }[] = await Quest.aggregate([
      {
        $match: {
          sessionId: { $in: sessionIds },
          $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }],
        },
      },
      { $group: { _id: '$sessionId', count: { $sum: 1 } } },
    ]);
    return new Map(messageCounts.map(({ _id, count }) => [_id, count]));
  }

  /**
   * Sets an in-memory messageCount on sessions that have none stored, without writing it back:
   * list reads must not write. Sessions with a stored count keep it.
   */
  async fillMissingMessageCounts(sessions: ISessionDocument[]): Promise<void> {
    const missing = sessions.filter(s => s.messageCount === undefined || s.messageCount === null);
    const counts = await this.countLiveMessages(missing.map(s => s.id));
    for (const session of missing) session.messageCount = counts.get(session.id) ?? 0;
  }

  /**
   * Computes and stores messageCount for sessions that have none (the spider grooming job).
   * Not for read paths: it writes.
   */
  async populateMessageCounts(sessions: ISessionDocument[]): Promise<ISessionDocument[]> {
    const missing = sessions.filter(s => s.messageCount === undefined || s.messageCount === null);
    if (missing.length === 0) return sessions;
    await this.fillMissingMessageCounts(missing);
    await this.sessionModel.bulkWrite(
      missing.map(session => ({
        updateOne: { filter: { _id: session.id }, update: { $set: { messageCount: session.messageCount } } },
      }))
    );
    return sessions;
  }
}
SessionSchema.plugin(softDeletePlugin);
SessionSchema.plugin(organizationContentPolicyPlugin);
SessionSchema.plugin(temporarySessionPlugin);

// Optimize session listing - used on homepage and many screens
SessionSchema.index(
  { retentionOrganizationId: 1, deletedAt: 1, _id: 1 },
  { name: 'retention_sessions_present', partialFilterExpression: { retentionOrganizationId: { $exists: true } } }
);
// The own-session list (searchByUserId) sorts by (lastUpdated, _id); the _id suffix lets a keyset page
// walk the index instead of sorting every session the user has. Replaced the (.., lastUpdated) pair,
// see migration 20261126094502_ensure-session-list-keyset-indexes.
SessionSchema.index({ deletedAt: 1, userId: 1, lastUpdated: -1, _id: -1 });

// Session list filtered by origin (sidebar "Only API" / "Hide API"); see sessionListFilterQuery.
SessionSchema.index({ deletedAt: 1, userId: 1, 'origin.channel': 1, lastUpdated: -1, _id: -1 });

// Keyset pagination for GET /api/v1/sessions (listByUserId): equality on deletedAt/userId, then an
// index-ordered walk of _id, so a page reads limit+1 rows instead of sorting every session the user has.
SessionSchema.index({ deletedAt: 1, userId: 1, _id: -1 });

// Change listing for GET /api/v1/sessions?updated_since (listChangesByUserId). No deletedAt prefix:
// that listing returns tombstones too.
SessionSchema.index({ userId: 1, updatedAt: 1, _id: 1 });

// Optimize permission and sharing queries
SessionSchema.index({ deletedAt: 1, 'users.permissions': 1, 'users.userId': 1 });

// Optimize global access patterns
SessionSchema.index({ deletedAt: 1, isGlobalRead: 1 });

// Group-share arm of readAccessArms (the workspace-colleague check in GET /api/users/[id]); without it
// that $or scans every session.
SessionSchema.index({ deletedAt: 1, 'groups.groupId': 1 });

// Space arm of readAccessArms, present only for a caller whose reader route attached Space reach.
SessionSchema.index({ deletedAt: 1, 'spaces.spaceId': 1 });

// Tag-based search indexes
SessionSchema.index({ deletedAt: 1, 'tags.name': 1, userId: 1 });

// Optimized index for searchCollections query - sessionmodels collection
SessionSchema.index({ userId: 1, deletedAt: 1, name: 'text', updatedAt: -1 });

// No unique index on (userId, slackMetadata.channelId, slackMetadata.threadTs), deliberately:
// softDeletePlugin hides deleted notebooks from findOne, so the Slack find-or-create in
// b4m-core/slack/src/handlers/notebook-manager.ts would collide with the deleted row on every
// retry and the thread could never get a notebook again. A partial filter cannot exclude
// soft-deleted rows. Migration 20251126202452 drops the index where an old build left it.

// The Slack gear check (apps/client/server/services/gears/catalog.ts). Partial on the subdocument's
// required channelId, so only Slack-born notebooks are indexed; the query must filter on that same
// path for the planner to prove the filter is implied.
export const SESSION_SLACK_NOTEBOOK_INDEX_NAME = 'userId_1_slackNotebook';
SessionSchema.index(
  { userId: 1 },
  {
    name: SESSION_SLACK_NOTEBOOK_INDEX_NAME,
    partialFilterExpression: { 'slackMetadata.channelId': { $exists: true } },
  }
);

// Sessions that reference a file (findAllWithKnowledgeId, pullKnowledgeIds), read on every file
// delete, lake purge and lake ingest. Multikey; without it each call walks every session.
SessionSchema.index({ knowledgeIds: 1, deletedAt: 1 });

// Index for admin/cleanup queries on conversation context by user.
// Feature queries use findById(sessionId), which hits the default _id index;
// this index supports "find all sessions with context for user X".
SessionSchema.index(
  { userId: 1, 'conversationContext.lastUpdated': -1 },
  {
    // partial index: only index docs where conversationContext exists
    partialFilterExpression: {
      'conversationContext.lastUpdated': { $exists: true },
    },
  }
);

// Temporary sessions only: the cleanup sweep (findExpiredTemporarySessionIds) and the admin panel's
// current-conversation lookup (findLatestTemporaryByUserAndSurface). Ensured by migration
// ensure-temporary-session-indexes, since autoIndex is not relied on in production.
export const SESSION_TEMPORARY_EXPIRY_INDEX_NAME = 'retentionMode_1_createdAt_1_temporary';
SessionSchema.index(
  { retentionMode: 1, createdAt: 1 },
  { name: SESSION_TEMPORARY_EXPIRY_INDEX_NAME, partialFilterExpression: { retentionMode: 'temporary' } }
);
export const SESSION_TEMPORARY_BY_USER_INDEX_NAME = 'userId_1_surface_1_createdAt_-1_temporary';
SessionSchema.index(
  { userId: 1, surface: 1, createdAt: -1 },
  { name: SESSION_TEMPORARY_BY_USER_INDEX_NAME, partialFilterExpression: { retentionMode: 'temporary' } }
);

// Index for countActiveVoiceSessionsByUserId - runs on every voice session creation
SessionSchema.index({ userId: 1, voiceSessionStartedAt: 1 }, { sparse: true });
// Index for findStaleVoiceHolds (the stale voice hold sweep). Partial on the sweep's own top-level
// `voiceReservedCredits: { $gt: 0 }`, so only open paid holds are indexed and the planner can prove
// the query is covered by the filter. A `{ voiceSessionStartedAt: { $type: 'date' } }` filter is not
// implied by the sweep's `$lt` ranges, so that index was never chosen. Named so it can coexist with
// that index until migration 20260921235986_ensure-stale-voice-hold-index drops it.
SessionSchema.index(
  { voiceSessionStartedAt: 1 },
  { name: 'voiceSessionStartedAt_1_openVoiceHold', partialFilterExpression: { voiceReservedCredits: { $gt: 0 } } }
);

export const Session: ISessionModel =
  (mongoose.models[ModelName] as unknown as ISessionModel) ?? model<ISession, ISessionModel>(ModelName, SessionSchema);
export default Session;

export const sessionRepository = new SessionRepository(Session, {
  shareable: new ShareableDocumentRepository(Session),
  questModel: QuestModel as Model<unknown>,
});

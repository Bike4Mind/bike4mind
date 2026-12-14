import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import {
  BaseArtifact,
  ArtifactTypeSchema,
  RepositoryPatch,
  RepositoryUpdateOptions,
  SESSION_RETENTION_MODES,
  type SessionRetentionMode,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { organizationContentPolicyPlugin } from '../../utils/organizationSharingPolicy';
import { excludeTemporaryReads, isOneId } from '../../utils/temporarySessionPlugin';

// Mongoose document interface - omit 'id' from BaseArtifact to avoid conflict with Document._id
export interface IArtifactDocument extends Omit<BaseArtifact, 'id'>, Document<string> {
  id: string; // Custom id field
  retentionMode?: SessionRetentionMode;
  softDelete(): Promise<IArtifactDocument>;
  restore(): Promise<IArtifactDocument>;
}

// Permissions sub-schema
const ArtifactPermissionsSchema = new Schema(
  {
    canRead: [{ type: String, required: true }],
    canWrite: [{ type: String, required: true }],
    canDelete: [{ type: String, required: true }],
    isPublic: { type: Boolean, default: false },
    inheritFromProject: { type: Boolean, default: true },
  },
  { _id: false }
);

// Main Artifact schema
const ArtifactSchema = new Schema(
  {
    // Core identification
    id: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    type: {
      type: String,
      required: true,
      enum: ArtifactTypeSchema.options,
    },
    title: {
      type: String,
      required: true,
      maxlength: 255,
      index: true, // For search
    },
    description: {
      type: String,
      maxlength: 1000,
    },

    // Versioning
    version: {
      type: Number,
      required: true,
      default: 1,
      min: 1,
    },
    versionTag: {
      type: String,
      maxlength: 100,
    },
    // Last allocated version number; unset on artifacts that predate it. Written only by
    // claimNextVersionNumber/seedVersionCounter; select:false keeps it out of reads.
    lastVersionNumber: {
      type: Number,
      min: 1,
      select: false,
    },
    currentVersionId: {
      type: Schema.Types.ObjectId,
      ref: 'ArtifactVersion',
    },
    parentVersionId: {
      type: Schema.Types.ObjectId,
      ref: 'ArtifactVersion',
    },

    // Timestamps
    createdAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    updatedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    publishedAt: {
      type: Date,
      index: true,
    },
    deletedAt: {
      type: Date,
      // Index defined separately below to avoid duplication warning
    },

    // Ownership & Access
    userId: {
      type: String,
      required: true,
    },
    projectId: {
      type: String,
    },
    organizationId: {
      type: String,
      immutable: true,
    },
    visibility: {
      type: String,
      enum: ['private', 'project', 'organization', 'public'],
      default: 'private',
      index: true,
    },
    permissions: {
      type: ArtifactPermissionsSchema,
      required: true,
    },

    // Relationships
    sourceQuestId: {
      type: String,
    },
    sessionId: {
      type: String,
    },
    // 'temporary' when made in a temporary session (stamped on create below). Immutable so no
    // update can turn it back into an ordinary artifact (a whole-doc replace still drops it; there
    // are no Artifact replace callers); see b4m-core/common sessionRetention.ts.
    retentionMode: {
      type: String,
      enum: [...SESSION_RETENTION_MODES],
      immutable: true,
    },
    parentArtifactId: {
      type: String,
      index: true,
    },
    identifier: {
      type: String,
    },

    // Status
    status: {
      type: String,
      enum: ['draft', 'review', 'published', 'archived', 'deleted'],
      default: 'draft',
      index: true,
    },
    tags: [
      {
        type: String,
        maxlength: 50,
      },
    ],

    // Content metadata
    contentId: {
      type: Schema.Types.ObjectId,
      ref: 'ArtifactContent',
      required: true,
    },
    contentHash: {
      type: String,
      required: true,
      // Index defined separately below to avoid duplication warning
    },
    contentSize: {
      type: Number,
      required: true,
      min: 0,
    },

    // Artifact-specific metadata (stored as flexible object)
    metadata: {
      type: Schema.Types.Mixed,
      default: {},
    },
  },
  {
    timestamps: true, // Automatically manages createdAt and updatedAt
    collection: 'artifacts',
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
  }
);

// Compound indexes for common queries
ArtifactSchema.index({ userId: 1, status: 1 }); // User's artifacts by status
ArtifactSchema.index({ userId: 1, type: 1 }); // User's artifacts by type
ArtifactSchema.index({ projectId: 1, status: 1 }); // Project artifacts by status
ArtifactSchema.index({ organizationId: 1, visibility: 1 }); // Org artifacts by visibility
ArtifactSchema.index({ type: 1, status: 1, visibility: 1 }); // Public artifacts by type
ArtifactSchema.index({ sessionId: 1, createdAt: -1 }); // Session artifacts chronologically
// The row a re-emitted `<artifact identifier=...>` versions. Pre-built by
// 20260921235979_ensure-artifact-session-identifier-index, same reason as the keyset index below.
ArtifactSchema.index({ sessionId: 1, identifier: 1 });
ArtifactSchema.index({ tags: 1, status: 1 }); // Tag-based discovery
ArtifactSchema.index({ createdAt: -1, status: 1 }); // Recent artifacts
ArtifactSchema.index({ updatedAt: -1, status: 1 }); // Recently updated
ArtifactSchema.index({ contentHash: 1 }); // Content deduplication
ArtifactSchema.index({ deletedAt: 1 }); // Soft delete queries
// Artifacts produced by one agent run, looked up by the Quest that run wrote.
// Read by QuestMaster v5 to attach a run's artifacts to its node, and by
// persistAgentArtifacts' quest-level idempotency gate. Moved off the field's
// `index: true` (see CLAUDE.md) - declaring it in both places is what produced
// a duplicate-index warning at model load.
ArtifactSchema.index({ sourceQuestId: 1 });
// Public v1 artifact list (listOwnedBeforeId): equality on owner and live, then the _id keyset
// (scanned in reverse for newest first).
// Pre-built by 20260921235993_ensure-artifact-owned-keyset-index rather than left to autoIndex: the
// build is fire-and-forget and would start on a cold Lambda boot, on a user request.
ArtifactSchema.index({ userId: 1, deletedAt: 1, _id: 1 });
// The owner's library (artifactService.list) sorts by updatedAt or createdAt with an _id tiebreak and
// pages with skip/limit; ascending sorts walk the same index backwards. Pre-built by
// 20261214131837_ensure-artifact-owner-sort-indexes for the same reason as the keyset index above.
ArtifactSchema.index({ userId: 1, deletedAt: 1, updatedAt: -1, _id: -1 });
ArtifactSchema.index({ userId: 1, deletedAt: 1, createdAt: -1, _id: -1 });

// Text search index for title and description
ArtifactSchema.index(
  {
    title: 'text',
    description: 'text',
  },
  {
    weights: {
      title: 10,
      description: 5,
    },
    name: 'artifact_text_search',
  }
);

// Pre-save middleware to update timestamps
ArtifactSchema.pre('save', function (next) {
  if (this.isModified() && !this.isNew) {
    this.updatedAt = new Date();
  }
  next();
});

// Pre-update middleware
ArtifactSchema.pre(['updateOne', 'findOneAndUpdate'], function (next) {
  this.set({ updatedAt: new Date() });
  next();
});

// Virtual for checking if artifact is deleted
ArtifactSchema.virtual('isDeleted').get(function () {
  return this.deletedAt != null;
});

// Virtual for checking if artifact is public
ArtifactSchema.virtual('isPublic').get(function () {
  // Why `permissions` can be undefined: see isPublicArtifact in b4m-core/common artifactHelpers.
  // Virtuals run on every toObject()/toJSON(), so dereferencing it unguarded turned one such row
  // into a 500 for the whole notebook export rather than a missing field on one artifact.
  // `=== true`, not a bare `?.`: the virtual has always returned a boolean, and `undefined`
  // would serialize as a MISSING key rather than `false` for a row with no permissions.
  return this.visibility === 'public' || this.permissions?.isPublic === true;
});

// Method to soft delete
ArtifactSchema.methods.softDelete = function () {
  this.deletedAt = new Date();
  this.status = 'deleted';
  return this.save();
};

// Method to restore from soft delete
ArtifactSchema.methods.restore = function () {
  this.deletedAt = undefined;
  if (this.status === 'deleted') {
    this.status = 'draft';
  }
  return this.save();
};

// Temporary-session artifacts stay out of every listing and search. A read still sees them when it
// opens one artifact (`id`/`_id`), reads inside one chat (`sessionId`), or one agent run
// (`sourceQuestId`: persistAgentArtifacts counts a run's artifacts to avoid writing them twice).
excludeTemporaryReads(ArtifactSchema, filter =>
  [filter.id, filter._id, filter.sessionId, filter.sourceQuestId].some(isOneId)
);

ArtifactSchema.pre('save', async function () {
  if (!this.isNew || !mongoose.isValidObjectId(this.sessionId) || this.get('retentionMode') === 'temporary') return;
  // Lazy import, as in organizationContentPolicyPlugin, to keep the model graph free of cycles.
  const { Session } = await import('../auth/SessionModel');
  const temporary = await Session.exists({ _id: this.sessionId, retentionMode: 'temporary' })
    .setOptions({ includeDeleted: true })
    .session(this.$session() ?? null);
  if (temporary) this.set('retentionMode', 'temporary');
});

ArtifactSchema.plugin(organizationContentPolicyPlugin);

export const Artifact: Model<IArtifactDocument> =
  (mongoose.models.Artifact as mongoose.Model<IArtifactDocument>) ||
  model<IArtifactDocument>('Artifact', ArtifactSchema);

// Repository implementation
// Fields the public artifact list and search return; content and sharing state are never loaded.
const PUBLIC_ARTIFACT_LIST_FIELDS =
  'id type title description version versionTag status tags sessionId projectId visibility createdAt updatedAt';

type PublicArtifactListItem = Pick<
  IArtifactDocument,
  | '_id'
  | 'id'
  | 'type'
  | 'title'
  | 'description'
  | 'version'
  | 'versionTag'
  | 'status'
  | 'tags'
  | 'sessionId'
  | 'projectId'
  | 'visibility'
  | 'createdAt'
  | 'updatedAt'
>;

export class ArtifactRepository extends BaseRepository<IArtifactDocument> {
  constructor(model: Model<IArtifactDocument>) {
    super(model);
  }

  // Override update to key on the custom `id` field, not MongoDB `_id`. Last-writer-wins like
  // BaseRepository.update; no guarded variant is exposed (no artifact caller opts in).
  update(
    data: Partial<IArtifactDocument>,
    options?: RepositoryUpdateOptions<IArtifactDocument>
  ): Promise<IArtifactDocument | null>;
  update(
    data: RepositoryPatch<IArtifactDocument>,
    options?: RepositoryUpdateOptions<IArtifactDocument>
  ): Promise<IArtifactDocument | null>;
  async update(
    data: Partial<IArtifactDocument>,
    options?: RepositoryUpdateOptions<IArtifactDocument>
  ): Promise<IArtifactDocument | null> {
    if (!data.id) {
      throw new Error('id is required');
    }
    return this._plainUpdate<IArtifactDocument>({ id: data.id }, data as Record<string, unknown>, options);
  }

  /**
   * Matches the artifact only while `userId` owns it or is in permissions.canWrite, and it is not deleted
   * (`deletedAt: null` is explicit because Artifact is not a softDeletePlugin model).
   * Must stay in sync with canUserWriteArtifact in b4m-core/services/src/artifactService/update.ts.
   */
  private writeAccessFilter(userId: string, id: string) {
    return { id, deletedAt: null, $or: [{ userId }, { 'permissions.canWrite': userId }] };
  }

  /** Partial update under the write-access filter; null when refused. `extraFilter` narrows the match but cannot widen it. */
  async updateWithWriteAccess(
    userId: string,
    data: Partial<IArtifactDocument> & { id: string },
    extraFilter?: Record<string, unknown>
  ): Promise<IArtifactDocument | null> {
    const { id, ...updateData } = data;
    return this._plainUpdate<IArtifactDocument>(
      { ...extraFilter, ...this.writeAccessFilter(userId, id) },
      updateData as Record<string, unknown>
    );
  }

  /** Atomically allocates the next version number under the write-access filter; null when refused or not yet seeded. */
  async claimNextVersionNumber(userId: string, id: string): Promise<number | null> {
    const query = this.model
      .findOneAndUpdate(
        { ...this.writeAccessFilter(userId, id), lastVersionNumber: { $exists: true } },
        { $inc: { lastVersionNumber: 1 }, $set: { updatedAt: new Date() } },
        { new: true, runValidators: true }
      )
      .select('+lastVersionNumber');
    if (this._txn) query.session(this._txn);
    const doc = await query;
    // The counter is schema-only, deliberately absent from IArtifactDocument.
    return (doc as { lastVersionNumber?: number } | null)?.lastVersionNumber ?? null;
  }

  /** Seeds the counter (seed = highest existing version) under the write-access filter; no-op when set or access is refused. */
  async seedVersionCounter(userId: string, id: string, seed: number): Promise<void> {
    const query = this.model.updateOne(
      { ...this.writeAccessFilter(userId, id), lastVersionNumber: { $exists: false } },
      { $set: { lastVersionNumber: seed } },
      { runValidators: true }
    );
    if (this._txn) query.session(this._txn);
    await query;
  }

  /** Keep collaborator grants and flags while replacing the scoped owner's access in one write. */
  async reassignMemberContent(
    scope: { organizationId: string; userId: string; deletedAt: null },
    recipientId: string
  ): Promise<{ modifiedCount: number }> {
    const { organizationId, userId } = scope;
    if (!organizationId || !userId || !recipientId || userId === recipientId) {
      throw new Error('Artifact reassignment requires an organization and two distinct users');
    }
    const query = this.model.updateMany(
      { organizationId, userId, deletedAt: null },
      {
        $set: { userId: recipientId },
        $pull: {
          'permissions.canRead': userId,
          'permissions.canWrite': userId,
          'permissions.canDelete': userId,
        },
      }
    );
    if (this._txn) query.session(this._txn);
    return query.exec();
  }

  /**
   * One newest-first page of `conditions`, bounded before `beforeId` when given. Shared by the public
   * list and search so their cursor handling, projection and hasMore rule cannot drift apart.
   */
  private async pageBeforeId(
    conditions: Record<string, unknown>,
    { beforeId, limit }: { beforeId?: string; limit: number }
  ) {
    const bounded = { ...conditions };
    if (beforeId !== undefined) {
      if (!mongoose.isObjectIdOrHexString(beforeId)) throw new Error(`Invalid artifact cursor id: ${beforeId}`);
      bounded._id = { $lt: new mongoose.Types.ObjectId(beforeId) };
    }

    const result = await this.model
      .find(bounded)
      .select(PUBLIC_ARTIFACT_LIST_FIELDS)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean<PublicArtifactListItem[]>()
      .exec();

    const hasMore = result.length > limit;
    return { data: result.slice(0, limit), hasMore };
  }

  /**
   * One newest-first page of the live artifacts a user owns, for the public list. Shares are left to
   * the by-id read. Content and sharing fields are not loaded.
   */
  async listOwnedBeforeId(userId: string, { beforeId, limit }: { beforeId?: string; limit: number }) {
    return this.pageBeforeId({ userId, deletedAt: null }, { beforeId, limit });
  }

  /**
   * One newest-first page of the live artifacts a user owns that match a text search, for the public
   * search. Pages are keyset on `_id` like listOwnedBeforeId, so they never overlap. Unlike
   * listOwnedBeforeId, a `$text` query cannot use the {userId, deletedAt, _id} index for the sort. The text
   * index is global, not compounded with userId, so each page matches every user's hits for the term before
   * the owner, deleted and `_id` filters trim them: cost grows with the whole collection.
   */
  async searchOwnedBeforeId(
    userId: string,
    searchTerm: string,
    { type, beforeId, limit }: { type?: string; beforeId?: string; limit: number }
  ) {
    return this.pageBeforeId(
      { userId, deletedAt: null, $text: { $search: searchTerm }, ...(type !== undefined && { type }) },
      { beforeId, limit }
    );
  }

  // Implement artifact-specific methods
  async findByType(type: string, filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, type, deletedAt: null });
  }

  async findByUser(userId: string, filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, userId, deletedAt: null });
  }

  async findByProject(projectId: string, filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, projectId, deletedAt: null });
  }

  async findBySession(sessionId: string, filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, sessionId, deletedAt: null });
  }

  async findActive(filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, deletedAt: null });
  }

  async findByStatus(status: string, filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, status, deletedAt: null });
  }

  async findByVisibility(visibility: string, filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, visibility, deletedAt: null });
  }

  // Defaults to live rows only. `includeDeleted` is an explicit opt-in because this used to write
  // `deletedAt: null` after spreading the caller's filter, which silently overrode a caller that
  // had deliberately left it off - so a text search ignored an includeDeleted request.
  async searchByText(searchTerm: string, filter: Record<string, unknown> = {}, includeDeleted = false) {
    return this.find({
      ...filter,
      ...(includeDeleted ? {} : { deletedAt: null }),
      $text: { $search: searchTerm },
    });
  }

  async findDuplicatesByHash(contentHash: string) {
    return this.find({ contentHash, deletedAt: null });
  }

  async findByUserWithAccess(userId: string, accessType: 'read' | 'write' | 'delete' = 'read') {
    const accessField = `permissions.can${accessType.charAt(0).toUpperCase() + accessType.slice(1)}`;
    return this.findActive({
      $or: [{ userId }, { [accessField]: userId }, { visibility: 'public' }, { 'permissions.isPublic': true }],
    });
  }

  async softDelete(id: string): Promise<boolean> {
    const result = await this.update({
      id,
      deletedAt: new Date(),
      status: 'deleted',
      updatedAt: new Date(),
    } as any);
    return !!result;
  }

  async restore(id: string): Promise<boolean> {
    const result = await this.update({
      id,
      deletedAt: null,
      status: 'draft',
      updatedAt: new Date(),
    } as any);
    return !!result;
  }

  async findDeleted(filter: Record<string, unknown> = {}) {
    return this.find({ ...filter, deletedAt: { $ne: null } });
  }

  /**
   * The artifacts a set of agent runs produced, keyed by the Quest each run
   * wrote. Projected and batched: QuestMaster v5 calls this once per graph read
   * to attach a node's artifacts, so it must not be an N+1 and must not drag
   * `content` (which is the whole artifact body) across for a chip label.
   *
   * Scoped to `userId` because `sourceQuestId` is caller-supplied on the public
   * create endpoint: without it, another user with update access to the quest's
   * session could have their own artifact joined onto that quest's node. A run's
   * artifacts are always written under the run's user (see persistAgentArtifacts).
   */
  async findByQuestIds(
    questIds: string[],
    userId: string
  ): Promise<Array<{ id: string; type: string; title: string; sourceQuestId: string }>> {
    if (!questIds.length) return [];
    // A JS caller omitting userId would otherwise query `userId: undefined`, which strictQuery can strip.
    if (!userId) throw new Error('findByQuestIds requires a userId');
    return this.model
      .find(
        { sourceQuestId: { $in: questIds }, userId, deletedAt: null },
        { _id: 0, id: 1, type: 1, title: 1, sourceQuestId: 1 }
      )
      .sort({ createdAt: 1 })
      .lean<Array<{ id: string; type: string; title: string; sourceQuestId: string }>>();
  }
}

export const artifactRepository = new ArtifactRepository(Artifact);
export default Artifact;

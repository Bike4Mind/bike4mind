import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import {
  IProject,
  IProjectDocument,
  IProjectMethods,
  IProjectRepository,
  IUserDocument,
  HTTPError,
  HttpStatus,
  Permission,
} from '@bike4mind/common';
import { softDeletePlugin } from '../../utils/mongo';
import BaseRepository, { convertId } from '@bike4mind/db-core';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';
import { organizationContentPolicyPlugin } from '../../utils/organizationSharingPolicy';
import {
  ShareableDocumentSchema,
  ShareableDocumentRepository,
  readAccessArms,
  updateAccessArms,
} from './SharableDocumentModel';

const ModelName = 'Project';
const referenceMatch = (id: string) => (/^[0-9a-f]{24}$/i.test(id) ? new RegExp(`^${id}$`, 'i') : id);

export interface IProjectModel extends Model<IProjectDocument, {}, IProjectMethods> {}

export class ProjectRepository extends BaseRepository<IProjectDocument> implements IProjectRepository {
  shareable: IProjectRepository['shareable'];

  constructor(
    private projectModel: IProjectModel,
    extensions: {
      shareable: IProjectRepository['shareable'];
    }
  ) {
    super(projectModel);
    this.projectModel = projectModel;
    this.shareable = extensions.shareable;
  }

  /**
   * Partial update that matches only while `user` still holds update access and the project is not
   * soft-deleted; mirrors SessionRepository.updateWithUpdateAccess.
   */
  async updateWithUpdateAccess(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    data: Partial<IProjectDocument> & { id: string }
  ): Promise<IProjectDocument | null> {
    const { id, ...updateData } = data;
    if (!mongoose.isObjectIdOrHexString(id)) return null;
    return this._plainUpdate(
      { _id: convertId(id), deletedAt: null, $or: updateAccessArms(user) },
      updateData as Record<string, unknown>
    );
  }

  async findByIdAndUserId(id: string, userId: string) {
    const result = await this.projectModel.findOne({ _id: id, userId });
    return result?.toJSON() ?? null;
  }

  async setOwnedGroupReadAccess(projectId: string, ownerId: string, groupId: string, enabled: boolean) {
    if (!mongoose.isObjectIdOrHexString(projectId)) return false;
    const scope = { _id: convertId(projectId), userId: ownerId, deletedAt: null };
    type StoredGroup = NonNullable<IProjectDocument['groups']>[number];
    for (let attempt = 0; attempt < 3; attempt++) {
      const project = await this.projectModel
        .findOne(scope)
        .select('groups')
        .lean<{ groups?: (StoredGroup | null)[] | null }>();
      if (!project) return false;
      const groups = project.groups ?? [];
      const present = groups.some(group => group?.groupId === groupId);
      if (Array.isArray(project.groups) && present === enabled) return true;
      const nextGroups = enabled
        ? [...groups, { groupId, permissions: [Permission.read] }]
        : groups.filter(group => group?.groupId !== groupId);
      // Literal on the left avoids Mongoose adding subdocument IDs to the snapshot comparison.
      const snapshot =
        project.groups === undefined
          ? { groups: { $exists: false } }
          : { $expr: { $eq: [{ $literal: project.groups }, '$groups'] } };
      const result = await this.projectModel.updateOne({ ...scope, ...snapshot }, { $set: { groups: nextGroups } });
      if (result.matchedCount === 1) return true;
    }
    throw new HTTPError(HttpStatus.Conflict, 'Project sharing changed. Please try again.');
  }

  async removeSession(sessionId: string) {
    const reference = referenceMatch(sessionId);
    await this.projectModel.updateMany({ sessionIds: reference }, { $pull: { sessionIds: reference } });
  }

  async pullSessionReferences(sessionIds: string[], scope: { projectId: string }) {
    if (sessionIds.length === 0 || !mongoose.isObjectIdOrHexString(scope.projectId)) return;
    const references = sessionIds.map(referenceMatch);
    await this.projectModel.updateOne(
      { _id: scope.projectId },
      { $pull: { sessionIds: { $in: references } } },
      { runValidators: true }
    );
  }

  async pullFileReferences(fileIds: string[], scope: { projectId: string } | { userIds: string[] }) {
    if (fileIds.length === 0) return;
    const references = fileIds.map(referenceMatch);
    const holdsAny = { $or: [{ fileIds: { $in: references } }, { 'systemPrompts.fileId': { $in: references } }] };
    const pull = { $pull: { fileIds: { $in: references }, systemPrompts: { fileId: { $in: references } } } };
    if ('projectId' in scope) {
      if (!mongoose.isObjectIdOrHexString(scope.projectId)) return;
      await this.projectModel.updateOne({ _id: scope.projectId, ...holdsAny }, pull);
      return;
    }
    if (scope.userIds.length === 0) return;
    // `deletedAt: null` on the owner arm is what lets the partial {userId, name} unique index serve
    // it; both $or arms must be indexed or the planner falls back to a collection scan.
    await this.projectModel.updateMany(
      {
        $and: [
          {
            $or: [
              { userId: { $in: scope.userIds }, deletedAt: null },
              { 'users.userId': { $in: scope.userIds }, deletedAt: null },
            ],
          },
          holdsAny,
        ],
      },
      pull
    );
  }

  async searchAccessible(
    userId: string,
    search: string,
    filters: {
      favorite?: boolean;
      scope?: Record<string, unknown>;
    },
    pagination: {
      page: number;
      limit: number;
    },
    orderBy: {
      by: string;
      direction: string;
    }
  ) {
    const queryConditions: Record<string, unknown> = {
      $or: [
        { userId }, // User is the owner
        // Membership rows store userId (sharingService pushShareable); path is users.userId, not users.id.
        { 'users.userId': userId }, // User is a member
      ],
      ...filters.scope,
      deletedAt: { $exists: false },
    };

    if (search) {
      queryConditions.$and = [
        {
          $or: [
            { name: { $regex: escapeRegex(search), $options: 'si' } },
            { description: { $regex: escapeRegex(search), $options: 'si' } },
          ],
        },
      ];
    }

    const query = this.projectModel.find(queryConditions);
    const total = await this.projectModel.countDocuments(queryConditions);

    query.skip((pagination.page - 1) * pagination.limit).limit(pagination.limit + 1);

    query.sort({ [orderBy.by]: orderBy.direction === 'asc' ? 1 : -1 });

    const result = await query.exec();

    const hasMore = result.length === pagination.limit + 1;
    if (hasMore) result.pop();

    return {
      data: result.map(doc => doc.toJSON()),
      hasMore,
      total,
    };
  }

  async listAccessibleAfterId(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    { afterId, limit }: { afterId?: string; limit: number }
  ) {
    // readAccessArms, not searchAccessible's CASL scope: that scope also reaches other owners'
    // isGlobalRead projects, which shareable.findAccessibleById (the by-id read) does not.
    const conditions: Record<string, unknown> = { $or: readAccessArms(user), deletedAt: null };

    if (afterId !== undefined) {
      if (!mongoose.isObjectIdOrHexString(afterId)) throw new Error(`Invalid project cursor id: ${afterId}`);
      conditions._id = { $gt: convertId(afterId) };
    }

    const result = await this.projectModel
      .find(conditions)
      .sort({ _id: 1 })
      .limit(limit + 1)
      .exec();

    const hasMore = result.length > limit;
    return { data: result.slice(0, limit).map(doc => doc.toJSON()), hasMore };
  }

  async findAccessibleReferencing(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    ref: { fileId: string } | { sessionId: string }
  ) {
    return this.findReferencing(user, ref, false);
  }

  async findParticipatingReferencing(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    ref: { fileId: string } | { sessionId: string }
  ) {
    return this.findReferencing(user, ref, true);
  }

  private async findReferencing(
    user: Pick<IUserDocument, 'id' | 'groups'>,
    ref: { fileId: string } | { sessionId: string },
    includeParticipants: boolean
  ) {
    const references =
      'fileId' in ref
        ? { $or: [{ fileIds: referenceMatch(ref.fileId) }, { 'systemPrompts.fileId': referenceMatch(ref.fileId) }] }
        : { sessionIds: referenceMatch(ref.sessionId) };
    const participants = [...readAccessArms(user), ...(includeParticipants ? [{ 'users.userId': user.id }] : [])];
    const result = await this.projectModel.find({ $and: [{ $or: participants }, references], deletedAt: null });
    return result.map(doc => doc.toJSON());
  }

  async findAllBySessionId(sessionId: string) {
    return this.projectModel.find({ sessionIds: referenceMatch(sessionId) });
  }
}

export const ProjectSchema = new Schema<IProject, IProjectModel, IProjectMethods>(
  {
    name: { type: String, required: true },
    // Optional: mongoose's `required` rejects '' too, and the create form no longer demands one.
    description: { type: String, default: '' },
    userId: { type: String, required: true },
    organizationId: { type: String, immutable: true },
    sessionIds: [{ type: String, required: true }],
    fileIds: [{ type: String, required: true }],
    systemPrompts: {
      type: [
        {
          fileId: { type: String, required: true },
          enabled: { type: Boolean, required: true },
        },
      ],
      default: [],
    },
    ...ShareableDocumentSchema,
  },
  {
    timestamps: { createdAt: true, updatedAt: true },
    virtuals: true,
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
  }
);

ProjectSchema.plugin(softDeletePlugin);
ProjectSchema.plugin(organizationContentPolicyPlugin);

// Optimized index for searchCollections query - projects collection
ProjectSchema.index({ userId: 1, deletedAt: 1, name: 'text', updatedAt: -1 });

// Membership arm of accessibility checks (gears status, shared-project lookups).
// Without it, the $or's users.userId clause forces a collection scan on every
// /api/gears/status poll (Mongo can only index-union an $or when EVERY clause
// is indexed).
ProjectSchema.index({ 'users.userId': 1 });

// Group-share arm of the same $or; the v1 list walks _id order and needs every arm indexed.
ProjectSchema.index({ 'groups.groupId': 1 });

// Which projects a chat is in: Explore suggestions ask it for the chats of an account's artifacts.
// Built by the "ensure project session ids index" migration.
ProjectSchema.index({ sessionIds: 1 });

// Unique constraint on project name per user (excluding soft-deleted projects).
// Keyed on `deletedAt: null` (not `$exists: false`, which Mongo rejects in a
// partial filter): softDeletePlugin defaults deletedAt to null on every live
// row, so this indexes live projects and lets a soft-deleted name be reused.
ProjectSchema.index(
  { userId: 1, name: 1 },
  {
    unique: true,
    partialFilterExpression: { deletedAt: null },
  }
);

export const Project: IProjectModel =
  (mongoose.models[ModelName] as unknown as IProjectModel) ?? model<IProject, IProjectModel>(ModelName, ProjectSchema);

export const projectRepository = new ProjectRepository(Project, {
  shareable: new ShareableDocumentRepository(Project),
});

export default Project;

import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Document, Model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import type { RepositoryPatch, RepositoryUpdateOptions } from '@bike4mind/common';

// mongoose 8.24 defaults Document's _id to ObjectId; this model keys on a
// string _id, so parametrize Document<string> to keep the interface assignable.
export interface IArtifactVersionDocument extends Document<string> {
  id: string;
  _id: string;
  artifactId: string;
  version: number;
  versionTag?: string;
  contentId: string;
  parentVersionId?: string;
  changes: string[];
  changeDescription?: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  isActive: boolean;
}

export type ArtifactVersionListItem = Pick<
  IArtifactVersionDocument,
  '_id' | 'version' | 'versionTag' | 'changeDescription' | 'createdAt'
>;

// Artifact Version schema - tracks all versions of an artifact
const ArtifactVersionSchema = new Schema(
  {
    artifactId: {
      type: String,
      required: true,
      index: true,
    },
    version: {
      type: Number,
      required: true,
      min: 1,
    },
    versionTag: {
      type: String,
      maxlength: 100,
    },
    contentId: {
      type: Schema.Types.ObjectId,
      ref: 'ArtifactContent',
      required: true,
    },
    parentVersionId: {
      type: Schema.Types.ObjectId,
      ref: 'ArtifactVersion',
    },
    changes: [
      {
        type: String,
        maxlength: 500,
      },
    ],
    changeDescription: {
      type: String,
      maxlength: 1000,
    },
    createdBy: {
      type: String,
      required: true,
      index: true,
    },
    superseded: { type: Boolean, select: false },
    isActive: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false }, // Only track creation time
    collection: 'artifact_versions',
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
  }
);

// Compound indexes
ArtifactVersionSchema.index({ artifactId: 1, version: 1 }, { unique: true }); // One version per artifact version number
ArtifactVersionSchema.index({ artifactId: 1, isActive: 1 }); // Current active version
ArtifactVersionSchema.index({ artifactId: 1, createdAt: -1 }); // Version history
ArtifactVersionSchema.index({ createdBy: 1, createdAt: -1 }); // User's versions

// Virtual to populate content
ArtifactVersionSchema.virtual('content', {
  ref: 'ArtifactContent',
  localField: 'contentId',
  foreignField: '_id',
  justOne: true,
});

// Virtual to populate parent version
ArtifactVersionSchema.virtual('parentVersion', {
  ref: 'ArtifactVersion',
  localField: 'parentVersionId',
  foreignField: '_id',
  justOne: true,
});

export const ArtifactVersion: Model<IArtifactVersionDocument> =
  (mongoose.models.ArtifactVersion as mongoose.Model<IArtifactVersionDocument>) ||
  model<IArtifactVersionDocument>('ArtifactVersion', ArtifactVersionSchema);

// Repository implementation
export class ArtifactVersionRepository extends BaseRepository<IArtifactVersionDocument> {
  constructor(model: Model<IArtifactVersionDocument>) {
    super(model);
  }

  // Override update to accept `id` or `_id`. Last-writer-wins like BaseRepository.update; no guarded
  // variant is exposed (no artifact-version caller opts in).
  update(
    data: Partial<IArtifactVersionDocument>,
    options?: RepositoryUpdateOptions<IArtifactVersionDocument>
  ): Promise<IArtifactVersionDocument | null>;
  update(
    data: RepositoryPatch<IArtifactVersionDocument>,
    options?: RepositoryUpdateOptions<IArtifactVersionDocument>
  ): Promise<IArtifactVersionDocument | null>;
  async update(
    data: Partial<IArtifactVersionDocument>,
    options?: RepositoryUpdateOptions<IArtifactVersionDocument>
  ): Promise<IArtifactVersionDocument | null> {
    if (!data.id && !data._id) {
      throw new Error('id or _id is required');
    }
    return this._plainUpdate<IArtifactVersionDocument>(
      { _id: data.id || data._id },
      data as Record<string, unknown>,
      options
    );
  }

  async activatePointerVersion(artifactId: string, pointer: { id: string; version: number }): Promise<void> {
    // Include inactive older rows: a delayed reconciler must never reactivate one after this pass.
    const retire = this.model.updateMany(
      { artifactId, version: { $lt: pointer.version }, superseded: { $ne: true } },
      { $set: { isActive: false, superseded: true } },
      { runValidators: true }
    );
    if (this._txn) retire.session(this._txn);
    await retire;
    const activate = this.model.updateOne(
      { artifactId, _id: pointer.id, version: pointer.version, superseded: { $ne: true } },
      { $set: { isActive: true } },
      { runValidators: true }
    );
    if (this._txn) activate.session(this._txn);
    await activate;
  }

  async findByArtifactId(artifactId: string) {
    return this.find({ artifactId }, { sort: { version: -1 } });
  }

  /** One page of an artifact's versions in version order, for the public versions list. */
  async listByArtifactAfterVersion(
    artifactId: string,
    { afterVersion, limit }: { afterVersion?: number; limit: number }
  ): Promise<{ data: ArtifactVersionListItem[]; hasMore: boolean }> {
    const result: ArtifactVersionListItem[] = await this.model
      .find({ artifactId, ...(afterVersion !== undefined && { version: { $gt: afterVersion } }) })
      .select('version versionTag changeDescription createdAt')
      .sort({ version: 1 })
      .limit(limit + 1)
      .lean()
      .exec();

    const hasMore = result.length > limit;
    return { data: result.slice(0, limit), hasMore };
  }

  async findActiveVersion(artifactId: string) {
    return this.findOne({ artifactId, isActive: true });
  }

  async findByVersion(artifactId: string, version: number) {
    return this.findOne({ artifactId, version });
  }

  async findByCreator(createdBy: string) {
    return this.find({ createdBy }, { sort: { createdAt: -1 } });
  }

  async getVersionHistory(artifactId: string) {
    return this.find({ artifactId }, { sort: { version: 1 } });
  }

  async setActiveVersion(artifactId: string, version: number) {
    // First, unset all active versions for this artifact
    await this.model.updateMany({ artifactId }, { isActive: false });

    // Then set the specified version as active
    return this.model.updateOne({ artifactId, version }, { isActive: true });
  }

  // Missing methods from interface
  async findByUser(userId: string) {
    return this.find({ createdBy: userId });
  }

  async createVersion(
    artifactId: string,
    version: number,
    contentId: string,
    createdBy: string,
    changes?: string[],
    changeDescription?: string,
    parentVersionId?: string
  ) {
    return this.create({
      artifactId,
      version,
      contentId,
      createdBy,
      changes: changes || [],
      changeDescription,
      parentVersionId,
      isActive: false,
    } as any);
  }

  async createOrUpdate(
    data: Omit<IArtifactVersionDocument, 'id' | '_id' | 'updatedAt' | 'createdAt'>
  ): Promise<IArtifactVersionDocument> {
    const result = await this.model.findOneAndUpdate(
      { artifactId: data.artifactId, version: data.version },
      { $set: data },
      { upsert: true, returnDocument: 'after' }
    );
    return result.toJSON() as unknown as IArtifactVersionDocument;
  }

  async getLatestVersion(artifactId: string) {
    const versions = await this.find({ artifactId });
    if (versions.length === 0) return 0;

    return Math.max(...versions.map(v => v.version));
  }
}

export const artifactVersionRepository = new ArtifactVersionRepository(ArtifactVersion);
export default ArtifactVersion;

import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import {
  InstalledAppSchema,
  type AppContentHash,
  type AppId,
  type InstalledApp,
  type InstalledAppState,
  type InstalledAppStatus,
} from '@bike4mind/common';

/**
 * The server's record of one installed app. Stored in the wire shape of `InstalledAppSchema`
 * (b4m-core/common/src/installedApps/installRecord.ts), so a read is a strict parse, not a mapping;
 * only the two top-level timestamps are Dates, for sorting. Written by installedAppService.
 */
export type IInstalledAppDocument = {
  _id: mongoose.Types.ObjectId;
  app_id: string;
  owner_id: string;
  organization_id: string | null;
  artifact_id: string;
  artifact_version: number;
  bundle_hash: string;
  name: string;
  description?: string;
  icon?: string;
  grants: unknown[];
  declined: unknown[];
  status: { state: InstalledAppState } & Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
};

/** States in which an install still occupies its artifact slot: one per owner and artifact. */
export const LIVE_INSTALLED_APP_STATES = ['active', 'disabled'] as const satisfies readonly InstalledAppState[];

const LIVE_INSTALL_INDEX = 'installed_app_owner_artifact_live';

// Actors and statuses are declared (not Mixed) so the paths that name a user are visible to
// queries, indexes and the data-subject registry (packages/server-utils/src/dataSubject/registry).
const actorSchema = new Schema({ kind: { type: String, required: true }, user_id: { type: String } }, { _id: false });

const statusSchema = new Schema(
  {
    state: { type: String, required: true },
    reason: { type: String },
    disabled_at: { type: String },
    disabled_by: { type: actorSchema },
    revoked_at: { type: String },
    revoked_by: { type: actorSchema },
  },
  { _id: false }
);

const grantSchema = new Schema(
  {
    capability: { type: Schema.Types.Mixed, required: true },
    granted_at: { type: String, required: true },
    granted_by: { type: actorSchema, required: true },
    bundle_hash: { type: String, required: true },
  },
  { _id: false }
);

const schema = new Schema<IInstalledAppDocument>(
  {
    app_id: { type: String, required: true, unique: true },
    owner_id: { type: String, required: true },
    organization_id: { type: String, default: null },
    artifact_id: { type: String, required: true },
    artifact_version: { type: Number, required: true },
    bundle_hash: { type: String, required: true },
    name: { type: String, required: true },
    description: { type: String },
    icon: { type: String },
    grants: { type: [grantSchema], default: [] },
    declined: { type: [Schema.Types.Mixed], default: [] },
    status: { type: statusSchema, required: true },
    created_at: { type: Date, required: true },
    updated_at: { type: Date, required: true },
  },
  { versionKey: false, minimize: false, collection: 'installed_apps' }
);

schema.index({ owner_id: 1, _id: -1 }, { name: 'installed_app_owner_newest' });
// Every owner's installs of one artifact, for retiring them when the artifact is deleted.
schema.index({ artifact_id: 1 }, { name: 'installed_app_artifact' });
// Enforces the contract's "already installed" rule under concurrent installs.
schema.index(
  { owner_id: 1, artifact_id: 1 },
  {
    unique: true,
    name: LIVE_INSTALL_INDEX,
    partialFilterExpression: { 'status.state': { $in: [...LIVE_INSTALLED_APP_STATES] } },
  }
);

export const InstalledAppModel =
  (mongoose.models.InstalledApp as mongoose.Model<IInstalledAppDocument> | undefined) ??
  mongoose.model<IInstalledAppDocument>('InstalledApp', schema);

type LeanInstalledApp = Omit<IInstalledAppDocument, '_id'> & { _id: unknown };

/** Strict parse: a stored record that no longer matches the contract fails loudly. */
function toInstalledApp(document: LeanInstalledApp): InstalledApp {
  return InstalledAppSchema.parse({
    app_id: document.app_id,
    owner_id: document.owner_id,
    organization_id: document.organization_id,
    artifact_id: document.artifact_id,
    artifact_version: document.artifact_version,
    bundle_hash: document.bundle_hash,
    name: document.name,
    ...(document.description === undefined ? {} : { description: document.description }),
    ...(document.icon === undefined ? {} : { icon: document.icon }),
    grants: document.grants,
    declined: document.declined,
    status: document.status,
    created_at: document.created_at.toISOString(),
    updated_at: document.updated_at.toISOString(),
  });
}

function isDuplicateKeyOn(error: unknown, indexName: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 11000 && typeof message === 'string' && message.includes(indexName);
}

/**
 * Which installs a status transition applies to: one install, or an owner's installs, optionally
 * only those of one organization scope (`null` is the owner's personal installs).
 */
export type InstalledAppTarget = { appId: AppId } | { ownerId: string; organizationId?: string | null };

/** A status an install may be in for a transition to apply; `reason` narrows a disabled or revoked state. */
export type InstalledAppStatusMatch = { state: InstalledAppState; reason?: string };

function targetFilter(target: InstalledAppTarget): Record<string, unknown> {
  if ('appId' in target) return { app_id: target.appId };
  if ('artifactId' in target) return { artifact_id: target.artifactId };
  return target.organizationId === undefined
    ? { owner_id: target.ownerId }
    : { owner_id: target.ownerId, organization_id: target.organizationId };
}

function statusMatchFilter(match: InstalledAppStatusMatch): Record<string, unknown> {
  return match.reason === undefined
    ? { 'status.state': match.state }
    : { 'status.state': match.state, 'status.reason': match.reason };
}

export type InstalledAppPage = { items: InstalledApp[]; nextAfterId: string | null };

export const installedAppRepository = {
  /** `duplicate` when the owner already has a live install of the artifact. */
  async insert(record: InstalledApp): Promise<'created' | 'duplicate'> {
    const parsed = InstalledAppSchema.parse(record);
    try {
      await InstalledAppModel.create({
        ...parsed,
        created_at: new Date(parsed.created_at),
        updated_at: new Date(parsed.updated_at),
      });
      return 'created';
    } catch (error) {
      if (isDuplicateKeyOn(error, LIVE_INSTALL_INDEX)) return 'duplicate';
      throw error;
    }
  },

  async findByAppId(appId: AppId): Promise<InstalledApp | null> {
    const document = await InstalledAppModel.findOne({ app_id: appId }).lean<LeanInstalledApp>();
    return document ? toInstalledApp(document) : null;
  },

  async findLiveByOwnerAndArtifact(ownerId: string, artifactId: string): Promise<InstalledApp | null> {
    const document = await InstalledAppModel.findOne({
      owner_id: ownerId,
      artifact_id: artifactId,
      'status.state': { $in: [...LIVE_INSTALLED_APP_STATES] },
    }).lean<LeanInstalledApp>();
    return document ? toInstalledApp(document) : null;
  },

  /** Newest first. `afterId` is the `nextAfterId` of the previous page. */
  async listByOwner(ownerId: string, page: { afterId?: string; limit: number }): Promise<InstalledAppPage> {
    if (page.afterId !== undefined && !mongoose.isValidObjectId(page.afterId)) {
      throw new Error('Invalid installed-app page cursor');
    }
    const filter =
      page.afterId === undefined
        ? { owner_id: ownerId }
        : { owner_id: ownerId, _id: { $lt: new mongoose.Types.ObjectId(page.afterId) } };
    const documents = await InstalledAppModel.find(filter)
      .sort({ _id: -1 })
      .limit(page.limit + 1)
      .lean<LeanInstalledApp[]>();
    const pageDocuments = documents.slice(0, page.limit);
    const last = pageDocuments.at(-1);
    return {
      items: pageDocuments.map(toInstalledApp),
      nextAfterId: documents.length > page.limit && last ? String(last._id) : null,
    };
  },

  /**
   * Moves every targeted install that is in any of the `from` statuses to `to`, in one conditional
   * update per record, so a concurrent transition is never overwritten and never slips between two
   * checks. Returns how many records changed.
   */
  async transitionStatus(
    target: InstalledAppTarget,
    from: readonly InstalledAppStatusMatch[],
    to: InstalledAppStatus,
    at: Date
  ): Promise<number> {
    if (from.length === 0) return 0;
    const result = await InstalledAppModel.updateMany(
      { ...targetFilter(target), $or: from.map(statusMatchFilter) },
      { $set: { status: to, updated_at: at } },
      { runValidators: true }
    );
    return result.modifiedCount;
  },

  /** How many of the owner's installs are live (active or disabled). */
  async countLiveByOwner(ownerId: string): Promise<number> {
    return InstalledAppModel.countDocuments({
      owner_id: ownerId,
      'status.state': { $in: [...LIVE_INSTALLED_APP_STATES] },
    });
  },

  /** Whether the owner has a live install pinning this artifact version. */
  async hasLivePin(ownerId: string, artifactId: string, artifactVersion: number): Promise<boolean> {
    const found = await InstalledAppModel.exists({
      owner_id: ownerId,
      artifact_id: artifactId,
      artifact_version: artifactVersion,
      'status.state': { $in: [...LIVE_INSTALLED_APP_STATES] },
    });
    return found !== null;
  },

  /** The organization scopes (`null` for personal) the owner has live installs in. */
  async liveOrganizationScopes(ownerId: string): Promise<(string | null)[]> {
    const scopes: unknown[] = await InstalledAppModel.distinct('organization_id', {
      owner_id: ownerId,
      'status.state': { $in: [...LIVE_INSTALLED_APP_STATES] },
    });
    return scopes.map(scope => (typeof scope === 'string' ? scope : null));
  },

  /** Deletes the owner's revoked installs beyond the `keep` most recently changed. Returns how many it deleted. */
  async pruneRevoked(ownerId: string, keep: number): Promise<number> {
    const stale = await InstalledAppModel.find({ owner_id: ownerId, 'status.state': 'revoked' })
      .sort({ updated_at: -1, _id: -1 })
      .skip(keep)
      .select({ _id: 1 })
      .lean<{ _id: mongoose.Types.ObjectId }[]>();
    if (stale.length === 0) return 0;
    const result = await InstalledAppModel.deleteMany({
      _id: { $in: stale.map(document => document._id) },
      'status.state': 'revoked',
    });
    return result.deletedCount;
  },

  /**
   * Moves the install, and the bundle hash its grants and declines record, from `fromHash` to
   * `toHash`, only while it still pins `fromHash`. Whether it changed.
   */
  async repinBundle(appId: AppId, fromHash: AppContentHash, toHash: AppContentHash, at: Date): Promise<boolean> {
    const result = await InstalledAppModel.updateOne(
      { app_id: appId, bundle_hash: fromHash },
      {
        $set: {
          bundle_hash: toHash,
          'grants.$[].bundle_hash': toHash,
          'declined.$[].bundle_hash': toHash,
          updated_at: at,
        },
      },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  },

  /** Deletes one install record outright. Whether there was one. */
  async deleteByAppId(appId: AppId): Promise<boolean> {
    const result = await InstalledAppModel.deleteOne({ app_id: appId });
    return result.deletedCount === 1;
  },
};

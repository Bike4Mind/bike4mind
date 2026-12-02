import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import {
  InstalledAppSchema,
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
    grants: { type: [grantSchema], default: [] },
    declined: { type: [Schema.Types.Mixed], default: [] },
    status: { type: statusSchema, required: true },
    created_at: { type: Date, required: true },
    updated_at: { type: Date, required: true },
  },
  { versionKey: false, minimize: false, collection: 'installed_apps' }
);

schema.index({ owner_id: 1, _id: -1 }, { name: 'installed_app_owner_newest' });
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

/** Which installs a status transition applies to. */
export type InstalledAppTarget = { appId: AppId } | { ownerId: string };

/** The status an install must be in for a transition to apply; `reason` narrows a disabled or revoked state. */
export type InstalledAppStatusMatch = { state: InstalledAppState; reason?: string };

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
   * Moves every targeted install in status `from` to `to`, atomically per record, so a concurrent
   * transition never overwrites another. Returns how many records changed.
   */
  async transitionStatus(
    target: InstalledAppTarget,
    from: InstalledAppStatusMatch,
    to: InstalledAppStatus,
    at: Date
  ): Promise<number> {
    const targetFilter = 'appId' in target ? { app_id: target.appId } : { owner_id: target.ownerId };
    const statusFilter = from.reason === undefined ? {} : { 'status.reason': from.reason };
    const result = await InstalledAppModel.updateMany(
      { ...targetFilter, 'status.state': from.state, ...statusFilter },
      { $set: { status: to, updated_at: at } },
      { runValidators: true }
    );
    return result.modifiedCount;
  },
};

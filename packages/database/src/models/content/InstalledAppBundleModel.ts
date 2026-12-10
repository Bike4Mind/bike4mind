import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';
import {
  APP_BUNDLE_FORMAT_VERSION,
  AppBundleFileSchema,
  AppBundlePathSchema,
  AppContentHashSchema,
  AppManifestSchema,
} from '@bike4mind/common';

/**
 * The built bundle of one artifact version for one owner: its content hash, the hashed content
 * (manifest and file entries), which files are shared runtime scripts, the generation whose storage
 * prefix holds its owner files, and its state. Bundles are never shared across owners, because their
 * content is the owner's artifact content and follows the owner's data lifecycle; the content hash
 * identifies and verifies the bundle. One record per source, and every write below is a
 * single-document conditional update: the record is the lock between a build and a release of the
 * same source (installedAppService bundle.ts). Deleted when no live install of the owner pins it and
 * on the owner's erasure. The file bytes live in object storage (installedAppService bundle.ts keys).
 */
export type IInstalledAppBundleDocument = {
  _id: mongoose.Types.ObjectId;
  owner_id: string;
  artifact_id: string;
  artifact_version: number;
  hash: string;
  format_version: number;
  manifest: Record<string, unknown>;
  files: unknown[];
  runtime_paths: string[];
  generation: string;
  state: AppBundleState;
  created_at: Date;
};

const SOURCE_INDEX = 'installed_app_bundle_owner_source';
const APP_BUNDLE_STATES = ['ready', 'releasing'] as const;

/** `releasing`: a release has claimed the record and may be deleting its files; it is never served. */
export type AppBundleState = (typeof APP_BUNDLE_STATES)[number];

const schema = new Schema<IInstalledAppBundleDocument>(
  {
    owner_id: { type: String, required: true },
    artifact_id: { type: String, required: true },
    artifact_version: { type: Number, required: true },
    hash: { type: String, required: true },
    format_version: { type: Number, required: true },
    manifest: { type: Schema.Types.Mixed, required: true },
    files: { type: [Schema.Types.Mixed], required: true },
    runtime_paths: { type: [String], default: [] },
    generation: { type: String, required: true },
    state: { type: String, enum: APP_BUNDLE_STATES, required: true },
    created_at: { type: Date, required: true },
  },
  { versionKey: false, minimize: false, collection: 'installed_app_bundles' }
);

schema.index({ owner_id: 1, artifact_id: 1, artifact_version: 1 }, { unique: true, name: SOURCE_INDEX });
// Every owner's bundles of one artifact, oldest first, for releasing them when the artifact is deleted.
schema.index({ artifact_id: 1, _id: 1 }, { name: 'installed_app_bundle_artifact' });

export const InstalledAppBundleModel =
  (mongoose.models.InstalledAppBundle as mongoose.Model<IInstalledAppBundleDocument> | undefined) ??
  mongoose.model<IInstalledAppBundleDocument>('InstalledAppBundle', schema);

const StoredBundleSchema = z.object({
  hash: AppContentHashSchema,
  content: z.object({ manifest: AppManifestSchema, files: z.array(AppBundleFileSchema).min(1) }),
  runtimePaths: z.array(AppBundlePathSchema),
  generation: z.string().regex(/^[A-Za-z0-9_-]+$/),
});

/** A stored bundle as installedAppService reads and writes it. */
export type StoredAppBundle = z.infer<typeof StoredBundleSchema>;

export type AppBundleRecord = StoredAppBundle & { state: AppBundleState };

/** The state and generation a conditional update requires the record to still have. */
export type AppBundleExpectation = { generation: string; state: AppBundleState };

/** Which owner's bundle of which artifact version. */
export type AppBundleSource = { ownerId: string; artifactId: string; artifactVersion: number };

const sourceFilter = (source: AppBundleSource) => ({
  owner_id: source.ownerId,
  artifact_id: source.artifactId,
  artifact_version: source.artifactVersion,
});

const expectationFilter = (source: AppBundleSource, expected: AppBundleExpectation) => ({
  ...sourceFilter(source),
  generation: expected.generation,
  state: expected.state,
});

function toRecord(document: IInstalledAppBundleDocument): AppBundleRecord {
  const bundle = StoredBundleSchema.parse({
    hash: document.hash,
    content: { manifest: document.manifest, files: document.files },
    runtimePaths: document.runtime_paths,
    generation: document.generation,
  });
  return { ...bundle, state: z.enum(APP_BUNDLE_STATES).parse(document.state) };
}

/** Every field of a ready record of `bundle`, for an insert or a replacement. */
function readyFields(source: AppBundleSource, bundle: StoredAppBundle, at: Date) {
  const parsed = StoredBundleSchema.parse(bundle);
  return {
    ...sourceFilter(source),
    hash: parsed.hash,
    format_version: APP_BUNDLE_FORMAT_VERSION,
    manifest: parsed.content.manifest,
    files: parsed.content.files,
    runtime_paths: parsed.runtimePaths,
    generation: parsed.generation,
    state: 'ready' as const,
    created_at: at,
  };
}

/** A duplicate key on the one-record-per-source index; any other duplicate is not ours to absorb. */
function isSourceDuplicate(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message, keyPattern } = error as { code?: unknown; message?: unknown; keyPattern?: unknown };
  if (code !== 11000) return false;
  if (typeof message === 'string' && message.includes(SOURCE_INDEX)) return true;
  if (typeof keyPattern !== 'object' || keyPattern === null) return false;
  const keys = Object.keys(keyPattern).sort();
  return keys.join(',') === 'artifact_id,artifact_version,owner_id';
}

export const installedAppBundleRepository = {
  /** The owner's bundle record of an artifact version, in either state; not re-verified here (see getBundle). */
  async findBySource(source: AppBundleSource): Promise<AppBundleRecord | null> {
    const document = await InstalledAppBundleModel.findOne({
      ...sourceFilter(source),
      format_version: APP_BUNDLE_FORMAT_VERSION,
    })
      .lean<IInstalledAppBundleDocument>()
      .exec();
    return document ? toRecord(document) : null;
  },

  /** Stores the bundle as ready unless the source has a record. Whether this call stored it. */
  async insertIfAbsent(source: AppBundleSource, bundle: StoredAppBundle, at: Date): Promise<boolean> {
    const fields = readyFields(source, bundle, at);
    try {
      const result = await InstalledAppBundleModel.updateOne(
        sourceFilter(source),
        { $setOnInsert: fields },
        { upsert: true, runValidators: true }
      );
      return result.upsertedCount === 1;
    } catch (error) {
      // Two concurrent upserts of one source: the loser hits the unique index after the winner stored.
      if (isSourceDuplicate(error)) return false;
      throw error;
    }
  },

  /**
   * Swaps a ready record of `bundle` in for a record of the source stored in an older bundle format
   * (which findBySource does not return). Null when there was none; otherwise the generation it held,
   * null when that record predates generations.
   */
  async supersedeOutdated(
    source: AppBundleSource,
    bundle: StoredAppBundle,
    at: Date
  ): Promise<{ supersededGeneration: string | null } | null> {
    const previous = await InstalledAppBundleModel.findOneAndUpdate(
      { ...sourceFilter(source), format_version: { $ne: APP_BUNDLE_FORMAT_VERSION } },
      { $set: readyFields(source, bundle, at) },
      { runValidators: true, projection: { generation: 1 } }
    )
      .lean<Pick<IInstalledAppBundleDocument, 'generation'>>()
      .exec();
    if (!previous) return null;
    return { supersededGeneration: typeof previous.generation === 'string' ? previous.generation : null };
  },

  /** Replaces the source's record with a ready record of `bundle`, only while it still matches `expected`. */
  async replace(
    source: AppBundleSource,
    expected: AppBundleExpectation,
    bundle: StoredAppBundle,
    at: Date
  ): Promise<boolean> {
    const result = await InstalledAppBundleModel.updateOne(
      expectationFilter(source, expected),
      { $set: readyFields(source, bundle, at) },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  },

  /** ready -> releasing, only for this generation. */
  async claim(source: AppBundleSource, generation: string): Promise<boolean> {
    const result = await InstalledAppBundleModel.updateOne(
      expectationFilter(source, { generation, state: 'ready' }),
      { $set: { state: 'releasing' } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  },

  /** Deletes the record only while it is this generation and releasing. */
  async deleteClaimed(source: AppBundleSource, generation: string): Promise<boolean> {
    const result = await InstalledAppBundleModel.deleteOne(
      expectationFilter(source, { generation, state: 'releasing' })
    );
    return result.deletedCount === 1;
  },

  /** One page of the sources (any owner, version or bundle format) that have a bundle of the artifact. */
  async listSourcesByArtifact(
    artifactId: string,
    page: { afterId?: string; limit: number }
  ): Promise<{ sources: AppBundleSource[]; nextAfterId: string | null }> {
    const documents = await InstalledAppBundleModel.find(
      { artifact_id: artifactId, ...(page.afterId ? { _id: { $gt: new mongoose.Types.ObjectId(page.afterId) } } : {}) },
      { owner_id: 1, artifact_id: 1, artifact_version: 1 }
    )
      .sort({ _id: 1 })
      .limit(page.limit)
      .lean<Pick<IInstalledAppBundleDocument, '_id' | 'owner_id' | 'artifact_id' | 'artifact_version'>[]>()
      .exec();
    const last = documents.at(-1);
    return {
      sources: documents.map(document => ({
        ownerId: document.owner_id,
        artifactId: document.artifact_id,
        artifactVersion: document.artifact_version,
      })),
      nextAfterId: documents.length === page.limit && last ? last._id.toString() : null,
    };
  },
};

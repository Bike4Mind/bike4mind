import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';
import {
  APP_BUNDLE_FORMAT_VERSION,
  AppBundleFileSchema,
  AppBundlePathSchema,
  AppContentHashSchema,
  AppManifestSchema,
  type AppContentHash,
} from '@bike4mind/common';

/**
 * The built bundle of one artifact version for one owner: its content hash, the hashed content
 * (manifest and file entries) and which files are shared runtime scripts. Bundles are never shared
 * across owners, because their content is the owner's artifact content and follows the owner's data
 * lifecycle; the content hash identifies and verifies the bundle. Deleted when no live install of the
 * owner pins it (installedAppService releaseBundle) and on the owner's erasure. The file bytes live
 * in object storage (installedAppService bundle.ts keys).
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
  created_at: Date;
};

const SOURCE_INDEX = 'installed_app_bundle_owner_source';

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
    created_at: { type: Date, required: true },
  },
  { versionKey: false, minimize: false, collection: 'installed_app_bundles' }
);

schema.index({ owner_id: 1, artifact_id: 1, artifact_version: 1 }, { unique: true, name: SOURCE_INDEX });
// Finds the owner's other bundles that list a file, before that file's bytes are deleted.
schema.index({ owner_id: 1, 'files.hash': 1 }, { name: 'installed_app_bundle_owner_file' });

export const InstalledAppBundleModel =
  (mongoose.models.InstalledAppBundle as mongoose.Model<IInstalledAppBundleDocument> | undefined) ??
  mongoose.model<IInstalledAppBundleDocument>('InstalledAppBundle', schema);

const StoredBundleSchema = z.object({
  hash: AppContentHashSchema,
  content: z.object({ manifest: AppManifestSchema, files: z.array(AppBundleFileSchema).min(1) }),
  runtimePaths: z.array(AppBundlePathSchema),
});

/** A stored bundle as installedAppService reads it. */
export type StoredAppBundle = z.infer<typeof StoredBundleSchema>;

/** Which owner's bundle of which artifact version. */
export type AppBundleSource = { ownerId: string; artifactId: string; artifactVersion: number };

const sourceFilter = (source: AppBundleSource) => ({
  owner_id: source.ownerId,
  artifact_id: source.artifactId,
  artifact_version: source.artifactVersion,
});

function toStoredBundle(document: IInstalledAppBundleDocument): StoredAppBundle {
  return StoredBundleSchema.parse({
    hash: document.hash,
    content: { manifest: document.manifest, files: document.files },
    runtimePaths: document.runtime_paths,
  });
}

export const installedAppBundleRepository = {
  /** The owner's stored bundle of an artifact version; it is not re-verified here (see getBundle). */
  async findBySource(source: AppBundleSource): Promise<StoredAppBundle | null> {
    const document = await InstalledAppBundleModel.findOne({
      ...sourceFilter(source),
      format_version: APP_BUNDLE_FORMAT_VERSION,
    })
      .lean<IInstalledAppBundleDocument>()
      .exec();
    return document ? toStoredBundle(document) : null;
  },

  /** Stores the bundle unless the owner already has one for the version. Safe under concurrent calls. */
  async insertIfAbsent(source: AppBundleSource, bundle: StoredAppBundle, at: Date): Promise<void> {
    const parsed = StoredBundleSchema.parse(bundle);
    try {
      await InstalledAppBundleModel.updateOne(
        sourceFilter(source),
        {
          $setOnInsert: {
            ...sourceFilter(source),
            hash: parsed.hash,
            format_version: APP_BUNDLE_FORMAT_VERSION,
            manifest: parsed.content.manifest,
            files: parsed.content.files,
            runtime_paths: parsed.runtimePaths,
            created_at: at,
          },
        },
        { upsert: true, runValidators: true }
      );
    } catch (error) {
      // Two concurrent upserts of one source: the loser hits the unique index after the winner
      // stored the same version's bundle, so there is nothing left to do.
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000) return;
      throw error;
    }
  },

  /** Deletes the owner's bundle of a version and returns what it held, or null if there was none. */
  async deleteBySource(source: AppBundleSource): Promise<StoredAppBundle | null> {
    const document = await InstalledAppBundleModel.findOneAndDelete(sourceFilter(source))
      .lean<IInstalledAppBundleDocument>()
      .exec();
    return document ? toStoredBundle(document) : null;
  },

  /** Whether any of the owner's remaining bundles lists a file with this hash. */
  async ownerReferencesFile(ownerId: string, fileHash: AppContentHash): Promise<boolean> {
    return (await InstalledAppBundleModel.exists({ owner_id: ownerId, 'files.hash': fileHash })) !== null;
  },
};

import '../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';
import {
  APP_BUNDLE_FORMAT_VERSION,
  AppBundleFileSchema,
  AppManifestSchema,
  type AppBundleContent,
  type AppContentHash,
} from '@bike4mind/common';

/**
 * The hashed content of an app bundle (manifest and file entries), stored once per content hash
 * however many installs or artifacts produce it. Immutable: written only on first insert. The
 * file bytes live in object storage, keyed by their own hashes (installedAppService bundle store).
 */
export type IInstalledAppBundleDocument = {
  _id: mongoose.Types.ObjectId;
  hash: string;
  format_version: number;
  manifest: Record<string, unknown>;
  files: unknown[];
  created_at: Date;
};

const schema = new Schema<IInstalledAppBundleDocument>(
  {
    hash: { type: String, required: true, unique: true },
    format_version: { type: Number, required: true },
    manifest: { type: Schema.Types.Mixed, required: true },
    files: { type: [Schema.Types.Mixed], required: true },
    created_at: { type: Date, required: true },
  },
  { versionKey: false, minimize: false, collection: 'installed_app_bundles' }
);

export const InstalledAppBundleModel =
  (mongoose.models.InstalledAppBundle as mongoose.Model<IInstalledAppBundleDocument> | undefined) ??
  mongoose.model<IInstalledAppBundleDocument>('InstalledAppBundle', schema);

const StoredBundleContentSchema = z.object({
  manifest: AppManifestSchema,
  files: z.array(AppBundleFileSchema).min(1),
});

export const installedAppBundleRepository = {
  /** The stored content for a hash; it is not re-verified here (see installedAppService getBundle). */
  async findContentByHash(hash: AppContentHash): Promise<AppBundleContent | null> {
    const document = await InstalledAppBundleModel.findOne({ hash, format_version: APP_BUNDLE_FORMAT_VERSION })
      .lean<IInstalledAppBundleDocument>()
      .exec();
    if (!document) return null;
    return StoredBundleContentSchema.parse({ manifest: document.manifest, files: document.files });
  },

  /** Stores the content under its hash unless it is already there. Safe under concurrent calls. */
  async insertIfAbsent(hash: AppContentHash, content: AppBundleContent, at: Date): Promise<void> {
    const parsed = StoredBundleContentSchema.parse(content);
    try {
      await InstalledAppBundleModel.updateOne(
        { hash },
        {
          $setOnInsert: {
            hash,
            format_version: APP_BUNDLE_FORMAT_VERSION,
            manifest: parsed.manifest,
            files: parsed.files,
            created_at: at,
          },
        },
        { upsert: true, runValidators: true }
      );
    } catch (error) {
      // Two concurrent upserts of the same hash: the loser's insert hits the unique index, and the
      // winner wrote identical content, so there is nothing left to do.
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 11000) return;
      throw error;
    }
  },
};

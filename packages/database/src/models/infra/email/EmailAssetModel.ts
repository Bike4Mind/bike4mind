import '../../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import {
  EMAIL_ASSET_ACTORS,
  EMAIL_ASSET_CONTENT_TYPES,
  EMAIL_ASSET_PRODUCT_RE,
  type EmailAssetActor,
  type EmailAssetContentType,
} from '@bike4mind/common';

/**
 * One image in the email image library. The S3 object at `key` is written before this record and deleted only
 * once `purgingAt` is set, so only a purging record can point at a missing object; `sha256` is unique so
 * identical bytes resolve to one record.
 */
export type IEmailAsset = {
  _id: mongoose.Types.ObjectId;
  sha256: string;
  key: string;
  contentType: EmailAssetContentType;
  bytes: number;
  width: number;
  height: number;
  products: string[];
  originalName: string | null;
  uploadedBy: string;
  actor: EmailAssetActor;
  /** Set when hidden from the library; the object keeps serving because sent mail points at it. */
  hiddenAt: Date | null;
  /** Set while a permanent delete is in progress; blocks dedupe reuse and restore. */
  purgingAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export type EmailAssetInput = Omit<IEmailAsset, '_id' | 'hiddenAt' | 'purgingAt' | 'createdAt' | 'updatedAt'>;

const schema = new Schema<IEmailAsset>(
  {
    sha256: { type: String, required: true, unique: true },
    key: { type: String, required: true, unique: true },
    contentType: { type: String, enum: EMAIL_ASSET_CONTENT_TYPES, required: true },
    bytes: { type: Number, required: true },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    products: {
      type: [String],
      default: [],
      validate: {
        validator: (values: string[]) => values.every(v => EMAIL_ASSET_PRODUCT_RE.test(v)),
        message: 'Invalid product tag',
      },
    },
    originalName: { type: String, maxlength: 255, default: null },
    uploadedBy: { type: String, required: true },
    actor: { type: String, enum: EMAIL_ASSET_ACTORS, required: true },
    hiddenAt: { type: Date, default: null },
    purgingAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// The filtered list matches products then sorts on _id; the unfiltered list needs its own _id-sorted index.
schema.index({ hiddenAt: 1, products: 1, _id: -1 });
schema.index({ hiddenAt: 1, _id: -1 });

export const EmailAsset =
  (mongoose.models.EmailAsset as mongoose.Model<IEmailAsset> | undefined) ??
  mongoose.model<IEmailAsset>('EmailAsset', schema);

export const emailAssetRepository = {
  async create(input: EmailAssetInput): Promise<IEmailAsset> {
    const doc = await EmailAsset.create(input);
    return doc.toObject();
  },

  async findById(id: string): Promise<IEmailAsset | null> {
    return EmailAsset.findById(id).lean<IEmailAsset>();
  },

  async findBySha256(sha256: string): Promise<IEmailAsset | null> {
    return EmailAsset.findOne({ sha256 }).lean<IEmailAsset>();
  },

  /** Re-surface an existing image for a repeat upload: un-hide it and add the tag. Null while it is being purged. */
  async reuseExisting(id: string, product?: string): Promise<IEmailAsset | null> {
    return EmailAsset.findOneAndUpdate(
      { _id: id, purgingAt: null },
      { $set: { hiddenAt: null }, ...(product ? { $addToSet: { products: product } } : {}) },
      { returnDocument: 'after', runValidators: true }
    ).lean<IEmailAsset>();
  },

  /** Visible images, newest first. `cursor` is the last `_id` of the previous page. */
  async list(options: {
    product?: string;
    cursor?: string;
    limit: number;
  }): Promise<{ items: IEmailAsset[]; nextCursor: string | null }> {
    const filter: Record<string, unknown> = { hiddenAt: null };
    if (options.product) filter.products = options.product;
    if (options.cursor) filter._id = { $lt: new mongoose.Types.ObjectId(options.cursor) };
    const docs = await EmailAsset.find(filter)
      .sort({ _id: -1 })
      .limit(options.limit + 1)
      .lean<IEmailAsset[]>();
    const items = docs.slice(0, options.limit);
    const nextCursor = docs.length > options.limit ? String(items[items.length - 1]._id) : null;
    return { items, nextCursor };
  },

  async listProducts(): Promise<string[]> {
    const products = (await EmailAsset.distinct('products', { hiddenAt: null })) as string[];
    return products.sort();
  },

  /** Idempotent: a repeat hide keeps the first hiddenAt. */
  async hide(id: string): Promise<IEmailAsset | null> {
    await EmailAsset.updateOne(
      { _id: id, hiddenAt: null },
      { $set: { hiddenAt: new Date() } },
      { runValidators: true }
    );
    return EmailAsset.findById(id).lean<IEmailAsset>();
  },

  async restore(id: string): Promise<IEmailAsset | null> {
    return EmailAsset.findOneAndUpdate(
      { _id: id, purgingAt: null },
      { $set: { hiddenAt: null } },
      { returnDocument: 'after', runValidators: true }
    ).lean<IEmailAsset>();
  },

  /**
   * Hides and marks as being purged in one write, so the image drops out of the list and cannot be reused or
   * restored while its object is deleted. Returns the record as it was before, or null when it does not exist.
   */
  async markPurging(id: string, at: Date): Promise<IEmailAsset | null> {
    return EmailAsset.findOneAndUpdate(
      { _id: id },
      { $set: { hiddenAt: at, purgingAt: at } },
      { returnDocument: 'before', runValidators: true }
    ).lean<IEmailAsset>();
  },

  /** Undoes markPurging(id, at) when nothing was deleted yet; a no-op once another purge has re-marked it. */
  async releasePurge(id: string, at: Date, previous: Pick<IEmailAsset, 'hiddenAt' | 'purgingAt'>): Promise<void> {
    await EmailAsset.updateOne(
      { _id: id, purgingAt: at },
      { $set: { hiddenAt: previous.hiddenAt, purgingAt: previous.purgingAt } },
      { runValidators: true }
    );
  },

  /** Deletes the record only while it is purging, so a purge never removes a record that was released. */
  async deletePurging(id: string): Promise<boolean> {
    const result = await EmailAsset.deleteOne({ _id: id, purgingAt: { $ne: null } });
    return result.deletedCount === 1;
  },
};

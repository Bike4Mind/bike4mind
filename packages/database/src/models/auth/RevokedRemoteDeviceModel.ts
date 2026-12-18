import '../../registerMongoosePlugins';
import mongoose, { Schema, Types, type Document, type Model } from 'mongoose';

/**
 * The account's remote-access deny list: a device (phone or Desktop install, by the UUID it chose
 * at key creation, stored lowercase) removed from the account. Relay ticket minting refuses a
 * listed device. Permanent: a device that pairs again creates a new key and id.
 *
 * The server can only deny with this; a machine's own device list is what grants access.
 */
export type IRevokedRemoteDevice = {
  userId: Types.ObjectId;
  deviceId: string;
  revokedAt: Date;
};

export type IRevokedRemoteDeviceDocument = IRevokedRemoteDevice & Document & { id: string };

const revokedRemoteDeviceSchema = new Schema<IRevokedRemoteDeviceDocument>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, required: true },
    revokedAt: { type: Date, required: true },
  },
  { toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

// One row per device per account; serves the mint-time lookup and the list.
revokedRemoteDeviceSchema.index({ userId: 1, deviceId: 1 }, { unique: true });

const modelName = 'RevokedRemoteDevice';

export const RevokedRemoteDeviceModel: Model<IRevokedRemoteDeviceDocument> =
  (mongoose.models[modelName] as Model<IRevokedRemoteDeviceDocument> | undefined) ??
  mongoose.model<IRevokedRemoteDeviceDocument>(modelName, revokedRemoteDeviceSchema, 'revokedremotedevices');

const toObjectId = (userId: string): Types.ObjectId | null =>
  mongoose.isObjectIdOrHexString(userId) ? new Types.ObjectId(userId) : null;

export class RevokedRemoteDeviceRepository {
  /** Idempotent: revoking again keeps the first `revokedAt`. */
  async revoke(userId: string, deviceId: string): Promise<void> {
    const ownerId = toObjectId(userId);
    if (!ownerId) throw new Error('RevokedRemoteDeviceRepository.revoke: userId is not an ObjectId');
    try {
      await RevokedRemoteDeviceModel.updateOne(
        { userId: ownerId, deviceId },
        { $setOnInsert: { userId: ownerId, deviceId, revokedAt: new Date() } },
        { upsert: true, runValidators: true }
      ).exec();
    } catch (error) {
      // Two concurrent first revokes race on the upsert; the loser's duplicate key means the row exists.
      if ((error as { code?: unknown }).code !== 11000) throw error;
    }
  }

  async isRevoked(userId: string, deviceId: string): Promise<boolean> {
    const ownerId = toObjectId(userId);
    // An owner that cannot exist cannot be granted anything either: fail closed.
    if (!ownerId) return true;
    return (await RevokedRemoteDeviceModel.exists({ userId: ownerId, deviceId }).exec()) !== null;
  }

  /** Newest first. */
  async listForUser(userId: string): Promise<IRevokedRemoteDeviceDocument[]> {
    const ownerId = toObjectId(userId);
    if (!ownerId) return [];
    return RevokedRemoteDeviceModel.find({ userId: ownerId }).sort({ revokedAt: -1 }).exec();
  }
}

export const revokedRemoteDeviceRepository = new RevokedRemoteDeviceRepository();

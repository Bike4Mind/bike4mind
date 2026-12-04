import '../../registerMongoosePlugins';
import mongoose, { Schema, Types, type Document, type Model } from 'mongoose';
import { REMOTE_HOST_PLATFORMS, type RemoteHostPlatform } from '@bike4mind/common';

/** How many machines one account may register; a new `hostId` beyond it is refused. */
export const MAX_REMOTE_HOSTS_PER_USER = 100;

/**
 * A machine running the host daemon, registered by the daemon itself (`PUT /api/v1/remote-hosts/{hostId}`).
 * The registry says which machines an account owns, which is what relay ticket minting checks; it is
 * never a source of trust for keys. `publicKey` is informational: clients pin a host key only from the
 * host itself (secure-channel handshake or a Desktop introduction).
 *
 * `hostId` is the daemon's own UUID, stored lowercase; it is unique per account, not globally, so a
 * cloned home directory under another account cannot take over this account's row.
 */
export type IRemoteHost = {
  userId: Types.ObjectId;
  hostId: string;
  name: string;
  platform: RemoteHostPlatform;
  hostVersion: string;
  /** Whether phone access is on for the machine; relay tickets for it are refused while false. */
  relayEnabled: boolean;
  /** X25519 static key, unpadded base64url. */
  publicKey?: string;
  lastSeenAt: Date;
};

export type IRemoteHostDocument = IRemoteHost & Document & { id: string; createdAt: Date; updatedAt: Date };

export type RemoteHostRegistration = Omit<IRemoteHost, 'userId' | 'lastSeenAt'> & { userId: string };

export type RemoteHostRegisterResult = { outcome: 'registered' } | { outcome: 'limitReached' };

const remoteHostSchema = new Schema<IRemoteHostDocument>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    hostId: { type: String, required: true },
    name: { type: String, required: true },
    platform: { type: String, enum: REMOTE_HOST_PLATFORMS, required: true },
    hostVersion: { type: String, required: true },
    relayEnabled: { type: Boolean, required: true },
    publicKey: { type: String },
    lastSeenAt: { type: Date, required: true },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

// One row per machine per account; also serves every per-account lookup and the list.
remoteHostSchema.index({ userId: 1, hostId: 1 }, { unique: true });

const modelName = 'RemoteHost';

export const RemoteHostModel: Model<IRemoteHostDocument> =
  (mongoose.models[modelName] as Model<IRemoteHostDocument> | undefined) ??
  mongoose.model<IRemoteHostDocument>(modelName, remoteHostSchema, 'remotehosts');

const toObjectId = (userId: string): Types.ObjectId | null =>
  mongoose.isObjectIdOrHexString(userId) ? new Types.ObjectId(userId) : null;

export class RemoteHostRepository {
  /**
   * Idempotent register keyed on (userId, hostId). Refreshes every field and `lastSeenAt`; a
   * `publicKey` absent from the input is cleared, so the row never shows a key the host dropped.
   * A new machine past MAX_REMOTE_HOSTS_PER_USER is refused; refreshing an existing one never is.
   * The count is a soft cap: two first registrations racing at the limit can both land.
   */
  async register(input: RemoteHostRegistration): Promise<RemoteHostRegisterResult> {
    const userId = toObjectId(input.userId);
    if (!userId) throw new Error('RemoteHostRepository.register: userId is not an ObjectId');
    const { hostId, publicKey, ...fields } = input;
    const filter = { userId, hostId };

    const exists = await RemoteHostModel.exists(filter).exec();
    if (!exists && (await RemoteHostModel.countDocuments({ userId }).exec()) >= MAX_REMOTE_HOSTS_PER_USER) {
      return { outcome: 'limitReached' };
    }

    const write = () =>
      RemoteHostModel.updateOne(
        filter,
        {
          $set: { ...fields, userId, lastSeenAt: new Date(), ...(publicKey !== undefined && { publicKey }) },
          ...(publicKey === undefined && { $unset: { publicKey: '' } }),
        },
        { upsert: true, runValidators: true }
      ).exec();
    try {
      await write();
    } catch (error) {
      // Two concurrent first registers race on the upsert; the loser's duplicate key means the row
      // now exists, so its write lands as a plain update.
      if ((error as { code?: unknown }).code !== 11000) throw error;
      await write();
    }
    return { outcome: 'registered' };
  }

  async findForUser(userId: string, hostId: string): Promise<IRemoteHostDocument | null> {
    const ownerId = toObjectId(userId);
    if (!ownerId) return null;
    return RemoteHostModel.findOne({ userId: ownerId, hostId }).exec();
  }

  /** Most recently seen first. Bounded by MAX_REMOTE_HOSTS_PER_USER. */
  async listForUser(userId: string): Promise<IRemoteHostDocument[]> {
    const ownerId = toObjectId(userId);
    if (!ownerId) return [];
    return RemoteHostModel.find({ userId: ownerId }).sort({ lastSeenAt: -1 }).exec();
  }

  /** Returns whether a row was removed; an unknown machine is not an error. */
  async removeForUser(userId: string, hostId: string): Promise<boolean> {
    const ownerId = toObjectId(userId);
    if (!ownerId) return false;
    const result = await RemoteHostModel.deleteOne({ userId: ownerId, hostId }).exec();
    return result.deletedCount > 0;
  }
}

export const remoteHostRepository = new RemoteHostRepository();

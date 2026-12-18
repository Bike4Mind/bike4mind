import '../../registerMongoosePlugins';
import mongoose, { Schema, Types } from 'mongoose';
import {
  DEFAULT_INVITER_ADDRESS_BUDGET,
  grantPackageDay,
  type IPackageInviterAssignment,
  type IPackageInviterAssignmentDocument,
} from '@bike4mind/common';

const PackageInviterAssignmentSchema = new Schema<IPackageInviterAssignment>(
  {
    userId: { type: String, required: true },
    grantPackageId: { type: String, required: true },
    pendingCap: { type: Number, required: true, min: 1 },
    addressBudget: { type: Number, default: DEFAULT_INVITER_ADDRESS_BUDGET, min: 1 },
    addressesDay: { type: String, default: null },
    addressesToday: { type: Number, default: 0 },
    grantedBy: { type: String, required: true },
    revokedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

PackageInviterAssignmentSchema.index({ userId: 1, grantPackageId: 1 }, { unique: true });
PackageInviterAssignmentSchema.index({ grantPackageId: 1 });

export const PackageInviterAssignment: mongoose.Model<IPackageInviterAssignment> =
  (mongoose.models.PackageInviterAssignment as mongoose.Model<IPackageInviterAssignment> | undefined) ??
  mongoose.model<IPackageInviterAssignment>('PackageInviterAssignment', PackageInviterAssignmentSchema);

const toDocument = (doc: IPackageInviterAssignment & { _id: unknown }): IPackageInviterAssignmentDocument => {
  const { _id, ...rest } = doc as IPackageInviterAssignment & { _id: unknown; __v?: number };
  delete (rest as { __v?: number }).__v;
  return { ...rest, id: String(_id) };
};

export class PackageInviterAssignmentRepository {
  async findById(id: string) {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await PackageInviterAssignment.findById(id).lean();
    return doc ? toDocument(doc) : null;
  }

  async findForUser(userId: string, grantPackageId: string) {
    const doc = await PackageInviterAssignment.findOne({ userId, grantPackageId }).lean();
    return doc ? toDocument(doc) : null;
  }

  /** The assignment only while it is live: not revoked. */
  async findLive(userId: string, grantPackageId: string) {
    const doc = await PackageInviterAssignment.findOne({ userId, grantPackageId, revokedAt: null }).lean();
    return doc ? toDocument(doc) : null;
  }

  async listLiveForUser(userId: string) {
    const docs = await PackageInviterAssignment.find({ userId, revokedAt: null }).sort({ createdAt: 1 }).lean();
    return docs.map(toDocument);
  }

  async list(filter: { userId?: string; grantPackageId?: string; includeRevoked?: boolean }, limit = 200) {
    const query: Record<string, unknown> = {};
    if (filter.userId) query.userId = filter.userId;
    if (filter.grantPackageId) query.grantPackageId = filter.grantPackageId;
    if (!filter.includeRevoked) query.revokedAt = null;
    const docs = await PackageInviterAssignment.find(query).sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
    return docs.map(toDocument);
  }

  /**
   * Creates the assignment, or revives a revoked one with the new cap. Returns null when a live
   * assignment already exists, so a repeat assign never silently rewrites a cap.
   */
  async assign(input: {
    userId: string;
    grantPackageId: string;
    pendingCap: number;
    addressBudget?: number;
    grantedBy: string;
  }) {
    const { userId, grantPackageId, addressBudget, ...rest } = input;
    const revived = await PackageInviterAssignment.findOneAndUpdate(
      { userId, grantPackageId, revokedAt: { $ne: null } },
      { $set: { ...rest, ...(addressBudget ? { addressBudget } : {}), revokedAt: null } },
      { returnDocument: 'after', runValidators: true }
    ).lean();
    if (revived) return toDocument(revived);
    try {
      const [doc] = await PackageInviterAssignment.create([{ userId, grantPackageId, addressBudget, ...rest }]);
      return toDocument(doc.toObject());
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 11000) return null;
      throw error;
    }
  }

  async updateLimits(id: string, patch: { pendingCap?: number; addressBudget?: number }) {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await PackageInviterAssignment.findOneAndUpdate(
      { _id: id, revokedAt: null },
      { $set: patch },
      { returnDocument: 'after', runValidators: true }
    ).lean();
    return doc ? toDocument(doc) : null;
  }

  async revoke(id: string, now: Date = new Date()) {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await PackageInviterAssignment.findOneAndUpdate(
      { _id: id, revokedAt: null },
      { $set: { revokedAt: now } },
      { returnDocument: 'after', runValidators: true }
    ).lean();
    return doc ? toDocument(doc) : null;
  }

  /**
   * Charges `count` addresses to the assignment's UTC-day budget, all or nothing. The day counter is
   * reset by a conditional write first, so two senders crossing midnight cannot both keep yesterday's count.
   */
  async reserveAddresses(id: string, count: number, now: Date = new Date()): Promise<boolean> {
    const day = grantPackageDay(now);
    await PackageInviterAssignment.updateOne(
      { _id: id, addressesDay: { $ne: day } },
      { $set: { addressesDay: day, addressesToday: 0 } },
      { runValidators: true }
    );
    const charged = await PackageInviterAssignment.updateOne(
      {
        _id: id,
        addressesDay: day,
        $expr: { $lte: [{ $add: ['$addressesToday', count] }, '$addressBudget'] },
      },
      { $inc: { addressesToday: count } },
      { runValidators: true }
    );
    return charged.modifiedCount === 1;
  }

  async countByGrantPackage(grantPackageId: string) {
    return PackageInviterAssignment.countDocuments({ grantPackageId, revokedAt: null });
  }
}

export const packageInviterAssignmentRepository = new PackageInviterAssignmentRepository();

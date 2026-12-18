import '../../registerMongoosePlugins';
import mongoose, { Schema, model, Types } from 'mongoose';
import {
  grantPackageDay,
  isGrantPackageExpired,
  type CreateGrantPackageInput,
  type GrantPackageHeadroom,
  type GrantPackageReservation,
  type PaginatedResponse,
  type UpdateGrantPackageInput,
  type IGrantPackage,
  type IGrantPackageDocument,
  type IGrantPackageRepository,
} from '@bike4mind/common';
import { User } from '../auth/UserModel';
import { RegistrationInvite } from '../auth/RegistrationInviteModel';
import { PartnerSignupRule } from '../auth/PartnerSignupRuleModel';
import { PackageInviterAssignment } from '../auth/PackageInviterAssignmentModel';

const GrantPackageSchema = new Schema<IGrantPackage>(
  {
    name: { type: String, required: true, trim: true },
    credits: { type: Number, required: true, min: 0 },
    storageMb: { type: Number, default: null },
    tags: { type: [String], default: [] },
    entitlements: { type: [String], default: [] },
    totalCap: { type: Number, default: null },
    dailyCap: { type: Number, default: null },
    redeemedTotal: { type: Number, default: 0 },
    capHits: { type: Number, default: 0 },
    lastCapHitAt: { type: Date, default: null },
    active: { type: Boolean, default: true },
    expiresAt: { type: Date, default: null },
    createdBy: { type: String, required: true },
    reason: { type: String, default: null },
    landingPath: { type: String, default: null },
    inviterDefaultPendingCap: { type: Number, default: null, min: 1 },
    legacy: { type: Boolean, default: false },
  },
  { timestamps: true }
);

GrantPackageSchema.index({ active: 1, createdAt: -1 });

export const GrantPackage: mongoose.Model<IGrantPackage> =
  (mongoose.models.GrantPackage as mongoose.Model<IGrantPackage> | undefined) ??
  model<IGrantPackage>('GrantPackage', GrantPackageSchema);

export interface IGrantPackageRedemption {
  packageId: string;
  userId: string;
  day: string;
  /** Whether this redemption was counted against the day's cap, so a release only undoes what it took. */
  dayCounted: boolean;
}

const GrantPackageRedemptionSchema = new Schema<IGrantPackageRedemption>(
  {
    packageId: { type: String, required: true },
    userId: { type: String, required: true },
    day: { type: String, required: true },
    dayCounted: { type: Boolean, required: true },
  },
  { timestamps: true }
);

GrantPackageRedemptionSchema.index({ packageId: 1, userId: 1 }, { unique: true });

export const GrantPackageRedemption: mongoose.Model<IGrantPackageRedemption> =
  (mongoose.models.GrantPackageRedemption as mongoose.Model<IGrantPackageRedemption> | undefined) ??
  model<IGrantPackageRedemption>('GrantPackageRedemption', GrantPackageRedemptionSchema);

export interface IGrantPackageDayCount {
  packageId: string;
  day: string;
  count: number;
}

const GrantPackageDayCountSchema = new Schema<IGrantPackageDayCount>(
  {
    packageId: { type: String, required: true },
    day: { type: String, required: true },
    count: { type: Number, default: 0 },
  },
  { timestamps: true }
);

GrantPackageDayCountSchema.index({ packageId: 1, day: 1 }, { unique: true });

export const GrantPackageDayCount: mongoose.Model<IGrantPackageDayCount> =
  (mongoose.models.GrantPackageDayCount as mongoose.Model<IGrantPackageDayCount> | undefined) ??
  model<IGrantPackageDayCount>('GrantPackageDayCount', GrantPackageDayCountSchema);

const toDocument = (doc: IGrantPackage & { _id: unknown }): IGrantPackageDocument => {
  const { _id, ...rest } = doc as IGrantPackage & { _id: unknown; __v?: number };
  delete (rest as { __v?: number }).__v;
  return { ...rest, id: String(_id) };
};

export interface GrantPackageReferenceCounts {
  redemptions: number;
  invites: number;
  partnerRules: number;
  assignments: number;
  users: number;
}

export class GrantPackageRepository implements IGrantPackageRepository {
  async findById(id: string): Promise<IGrantPackageDocument | null> {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await GrantPackage.findById(id).lean();
    return doc ? toDocument(doc) : null;
  }

  /** Newest first, each with how many redemptions today's daily cap has counted. */
  async listPackages({
    page,
    limit,
    status = 'all',
    now = new Date(),
  }: {
    page: number;
    limit: number;
    status?: 'active' | 'inactive' | 'all';
    now?: Date;
  }): Promise<PaginatedResponse<IGrantPackageDocument & { redeemedToday: number }>> {
    // The stored flag only: an active package past its expiry still lists as active.
    const filter = status === 'all' ? {} : { active: status === 'active' };
    const [docs, total] = await Promise.all([
      GrantPackage.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      GrantPackage.countDocuments(filter),
    ]);
    const ids = docs.map(doc => String(doc._id));
    const dayCounts = await GrantPackageDayCount.find({ packageId: { $in: ids }, day: grantPackageDay(now) }).lean();
    const today = new Map(dayCounts.map(row => [row.packageId, row.count]));
    return {
      data: docs.map(doc => ({ ...toDocument(doc), redeemedToday: today.get(String(doc._id)) ?? 0 })),
      meta: { currentPage: page, totalPages: Math.ceil(total / limit), total },
    };
  }

  async create(input: CreateGrantPackageInput & { createdBy: string; reason?: string | null }) {
    const [doc] = await GrantPackage.create([input]);
    return toDocument(doc.toObject());
  }

  async updatePackage(id: string, patch: UpdateGrantPackageInput & { reason?: string | null }) {
    if (!Types.ObjectId.isValid(id)) return null;
    const doc = await GrantPackage.findByIdAndUpdate(
      id,
      { $set: patch },
      { returnDocument: 'after', runValidators: true }
    ).lean();
    return doc ? toDocument(doc) : null;
  }

  /** Everything that still points at the package. Revoked assignments and invites of any status count. */
  async referenceCounts(id: string): Promise<GrantPackageReferenceCounts> {
    const [redemptions, invites, partnerRules, assignments, users] = await Promise.all([
      GrantPackageRedemption.countDocuments({ packageId: id }),
      RegistrationInvite.countDocuments({ grantPackageId: id }),
      PartnerSignupRule.countDocuments({ grantPackageId: id }),
      PackageInviterAssignment.countDocuments({ grantPackageId: id }),
      User.countDocuments({ grantPackageId: id }),
    ]);
    return { redemptions, invites, partnerRules, assignments, users };
  }

  /** Removes the package and its day counts only; the caller has checked `referenceCounts` first. */
  async deletePackage(id: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(id)) return false;
    const result = await GrantPackage.deleteOne({ _id: id });
    if (result.deletedCount !== 1) return false;
    await GrantPackageDayCount.deleteMany({ packageId: id });
    return true;
  }

  /** Test teardown: the package plus every row that references it, and the stamp on users. */
  async deletePackageCascade(id: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(id)) return false;
    await Promise.all([
      GrantPackageRedemption.deleteMany({ packageId: id }),
      RegistrationInvite.deleteMany({ grantPackageId: id }),
      PartnerSignupRule.deleteMany({ grantPackageId: id }),
      PackageInviterAssignment.deleteMany({ grantPackageId: id }),
      User.updateMany({ grantPackageId: id }, { $set: { grantPackageId: null } }, { runValidators: true }),
    ]);
    return this.deletePackage(id);
  }

  async reserveRedemption(packageId: string, userId: string, now: Date = new Date()): Promise<GrantPackageReservation> {
    if (!Types.ObjectId.isValid(packageId)) return { outcome: 'refused', reason: 'inactive' };
    if (await GrantPackageRedemption.exists({ packageId, userId })) {
      return { outcome: 'already', release: async () => {} };
    }
    const pkg = await GrantPackage.findById(packageId).lean();
    if (!pkg || !pkg.active) return { outcome: 'refused', reason: 'inactive' };
    if (isGrantPackageExpired(pkg, now)) return { outcome: 'refused', reason: 'expired' };

    const day = grantPackageDay(now);
    const dayCounted = pkg.dailyCap !== null && pkg.dailyCap !== undefined;
    if (dayCounted) {
      // Upsert first, then a conditional $inc: a conditional upsert would raise a duplicate-key
      // error at the cap, and that error aborts the caller's transaction.
      await GrantPackageDayCount.updateOne({ packageId, day }, { $setOnInsert: { count: 0 } }, { upsert: true });
      const counted = await GrantPackageDayCount.updateOne(
        { packageId, day, count: { $lt: pkg.dailyCap } },
        { $inc: { count: 1 } }
      );
      if (counted.modifiedCount !== 1) {
        await this.recordCapHit(packageId, now);
        return { outcome: 'refused', reason: 'daily_cap' };
      }
    }

    // Active and expiry are re-checked here so a deactivation or expiry edit racing the read above still refuses.
    const counted = await GrantPackage.updateOne(
      {
        _id: packageId,
        active: true,
        $and: [
          { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
          { $or: [{ totalCap: null }, { $expr: { $lt: ['$redeemedTotal', '$totalCap'] } }] },
        ],
      },
      { $inc: { redeemedTotal: 1 } }
    );
    if (counted.modifiedCount !== 1) {
      if (dayCounted) await GrantPackageDayCount.updateOne({ packageId, day }, { $inc: { count: -1 } });
      const current = await GrantPackage.findById(packageId).lean();
      if (!current || !current.active) return { outcome: 'refused', reason: 'inactive' };
      if (isGrantPackageExpired(current, now)) return { outcome: 'refused', reason: 'expired' };
      await this.recordCapHit(packageId, now);
      return { outcome: 'refused', reason: 'total_cap' };
    }

    try {
      await GrantPackageRedemption.create([{ packageId, userId, day, dayCounted }]);
    } catch (error) {
      // Hand back the counts this call took. On a duplicate row a concurrent reserve for this same
      // user (outside a transaction) won; on any other error the rethrow must not leak the counters.
      // Best-effort: inside an aborted transaction these writes fail and the rollback covers them.
      const isDuplicate = (error as { code?: unknown } | null)?.code === 11000;
      try {
        await GrantPackage.updateOne({ _id: packageId, redeemedTotal: { $gt: 0 } }, { $inc: { redeemedTotal: -1 } });
        if (dayCounted) {
          await GrantPackageDayCount.updateOne({ packageId, day, count: { $gt: 0 } }, { $inc: { count: -1 } });
        }
      } catch (undoError) {
        if (isDuplicate) throw undoError;
      }
      if (!isDuplicate) throw error;
      return { outcome: 'already', release: async () => {} };
    }
    return { outcome: 'reserved', release: () => this.releaseRedemption(packageId, userId) };
  }

  /** Whether the next redemption would clear the caps, judged like reserveRedemption but without writing. */
  async getHeadroom(packageId: string, now: Date = new Date()): Promise<GrantPackageHeadroom> {
    if (!Types.ObjectId.isValid(packageId)) return { open: false, reason: 'missing' };
    const pkg = await GrantPackage.findById(packageId).lean();
    if (!pkg) return { open: false, reason: 'missing' };
    if (!pkg.active) return { open: false, reason: 'inactive' };
    if (isGrantPackageExpired(pkg, now)) return { open: false, reason: 'expired' };
    if (pkg.totalCap != null && pkg.redeemedTotal >= pkg.totalCap) return { open: false, reason: 'total_cap' };
    if (pkg.dailyCap != null) {
      const today = await GrantPackageDayCount.findOne({ packageId, day: grantPackageDay(now) }).lean();
      if ((today?.count ?? 0) >= pkg.dailyCap) return { open: false, reason: 'daily_cap' };
    }
    return { open: true };
  }

  async releaseRedemption(packageId: string, userId: string): Promise<void> {
    const row = await GrantPackageRedemption.findOneAndDelete({ packageId, userId }).lean();
    if (!row) return;
    await GrantPackage.updateOne({ _id: packageId, redeemedTotal: { $gt: 0 } }, { $inc: { redeemedTotal: -1 } });
    if (row.dayCounted) {
      await GrantPackageDayCount.updateOne({ packageId, day: row.day, count: { $gt: 0 } }, { $inc: { count: -1 } });
    }
  }

  async isInboxClaimed(canonicalEmail: string): Promise<boolean> {
    return Boolean(await User.exists({ freeCreditClaimEmail: canonicalEmail }));
  }

  // An explicit null session opts out of the ambient transaction: the refused signup rolls back,
  // and the admin still needs to see that the cap was hit.
  private async recordCapHit(packageId: string, now: Date): Promise<void> {
    await GrantPackage.updateOne(
      { _id: packageId },
      { $inc: { capHits: 1 }, $set: { lastCapHitAt: now } },
      // mongoose types `session` without null; the runtime checks only that the key is present.
      { session: null as unknown as undefined }
    );
  }
}

export const grantPackageRepository = new GrantPackageRepository();

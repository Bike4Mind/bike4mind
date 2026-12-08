import '../../registerMongoosePlugins';
import {
  IRegInviteDocument,
  IRegistrationInvite,
  IRegistrationInviteRepository,
  RegInviteSource,
  RegInviteStatusType,
} from '@bike4mind/common';
import mongoose from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import { User } from './UserModel';

interface IRegistrationInviteModel extends mongoose.Model<IRegInviteDocument> {}

export class RegistrationInviteRepository
  extends BaseRepository<IRegInviteDocument>
  implements IRegistrationInviteRepository
{
  constructor(protected model: IRegistrationInviteModel) {
    super(model);
    this.model = model;
  }

  async findByCode(code: string) {
    return this.model.findOne({ code });
  }

  async claimUnused(inviteId: string, usedAt: Date): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: inviteId, used: null },
      { $set: { used: usedAt, status: RegInviteStatusType.used } }
    );
    return result.modifiedCount === 1;
  }

  async releaseClaim(inviteId: string, usedAt: Date, status: RegInviteStatusType): Promise<void> {
    await this.model.updateOne(
      { _id: inviteId, used: usedAt, usedbyId: null },
      { $unset: { used: 1 }, $set: { status } }
    );
  }

  /** Marks the code open unless an admin closed it; conditional so a close racing a signup holds. */
  async reopenUnlessClosed(inviteId: string): Promise<void> {
    await this.model.updateOne(
      { _id: inviteId, status: { $ne: RegInviteStatusType.used } },
      { $set: { status: RegInviteStatusType.open } }
    );
  }
  /** Closes an open invite the way an admin close does; false when it was already used, closed or claimed. */
  async closeIfOpen(inviteId: string, closedAt: Date, options: { cancelled?: boolean } = {}): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: inviteId, status: RegInviteStatusType.open, used: null },
      {
        $set: {
          used: closedAt,
          status: RegInviteStatusType.used,
          ...(options.cancelled ? { cancelledAt: closedAt } : {}),
        },
      },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /**
   * A user's open, unexpired, unredeemed delegated invites for one package. Admin sends made on the
   * inviter's behalf and addresses that have since created an account do not count. `throughId`
   * keeps only invites created at or before that one, which ranks a fresh invite among the rest.
   */
  async countPendingDelegated(
    userId: string,
    grantPackageId: string,
    now: Date = new Date(),
    throughId?: string
  ): Promise<number> {
    const rows = await this.model
      .find({
        userId,
        grantPackageId,
        source: RegInviteSource.delegated,
        sentByAdminId: null,
        status: RegInviteStatusType.open,
        used: null,
        expiresAt: { $gt: now },
        ...(throughId ? { _id: { $lte: throughId } } : {}),
      })
      .select('email')
      .lean<Array<{ email?: string }>>();
    const emails = rows.map(row => row.email).filter((email): email is string => Boolean(email));
    if (emails.length === 0) return rows.length;
    const joined = new Set(
      (
        await User.find({ email: { $in: emails } })
          .collation({ locale: 'en', strength: 2 })
          .select('email')
          .lean<Array<{ email: string }>>()
      ).map(u => u.email.toLowerCase())
    );
    return rows.filter(row => !row.email || !joined.has(row.email)).length;
  }

  /** Delegated invites from one inviter for one package that a new account has since redeemed. */
  async countRedeemedDelegated(userId: string, grantPackageId: string): Promise<number> {
    return this.model.countDocuments({
      userId,
      grantPackageId,
      source: RegInviteSource.delegated,
      usedbyId: { $exists: true, $ne: null },
    });
  }

  async createMany(invites: Omit<IRegInviteDocument, 'id'>[]) {
    return this.model.insertMany(invites);
  }
  async deleteByIds(ids: string[]) {
    await this.model.deleteMany({ _id: { $in: ids } });
  }
  async findAll() {
    const result = await this.model.find({});
    return result.map(r => r.toJSON());
  }

  async formatRegInvites(updates: Partial<IRegistrationInvite>, ids: string[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inviteParams: { $set: any; $unset: any } = { $set: updates, $unset: { used: 1 } };
    if (!updates.status) {
      inviteParams.$set = updates;
      delete inviteParams.$unset;
    } else {
      if (updates.status === RegInviteStatusType.used) {
        inviteParams.$set['used'] = new Date();
        delete inviteParams.$unset;
      }
    }

    await this.model.updateMany({ _id: { $in: ids } }, inviteParams);
    const updatedInvites = await this.find({ _id: { $in: ids } });

    return updatedInvites;
  }

  /** Newest codes linked to a grant package, at most `limit`, plus whether more exist. */
  async listByGrantPackage(grantPackageId: string, limit: number) {
    const rows = await this.model
      .find({ grantPackageId })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1);
    return { data: rows.slice(0, limit).map(row => row.toJSON()), truncated: rows.length > limit };
  }

  /**
   * Per-package code counts for the grant packages admin list. A code is active while register()
   * in b4m-core/services/src/userService/register.ts would still accept it (see resolveRegistrationInvite):
   * not past expiresAt, no used date unless unlimited-use, and status not used (an admin-closed code).
   * nextExpiry is the soonest expiry among active codes that carry one.
   */
  async usageByGrantPackage(ids: string[], now: Date = new Date()) {
    const usage = new Map<string, { codes: number; activeCodes: number; nextExpiry: Date | null }>();
    if (ids.length === 0) return usage;

    const active = {
      $and: [
        { $or: [{ $eq: [{ $ifNull: ['$expiresAt', null] }, null] }, { $gte: ['$expiresAt', now] }] },
        { $or: [{ $eq: [{ $ifNull: ['$used', null] }, null] }, { $eq: ['$unlimitedUse', true] }] },
        { $ne: ['$status', RegInviteStatusType.used] },
      ],
    };
    const rows = await this.model.aggregate<{
      _id: string;
      codes: number;
      activeCodes: number;
      nextExpiry: Date | null;
    }>([
      { $match: { grantPackageId: { $in: ids } } },
      {
        $group: {
          _id: '$grantPackageId',
          codes: { $sum: 1 },
          activeCodes: { $sum: { $cond: [active, 1, 0] } },
          // $min skips null, so codes without an expiry (or inactive ones) never win.
          nextExpiry: { $min: { $cond: [active, { $ifNull: ['$expiresAt', null] }, null] } },
        },
      },
    ]);
    for (const row of rows) {
      usage.set(row._id, { codes: row.codes, activeCodes: row.activeCodes, nextExpiry: row.nextExpiry ?? null });
    }
    return usage;
  }
}

const RegistrationInviteSchema = new mongoose.Schema<IRegInviteDocument>(
  {
    status: {
      type: String,
      required: true,
    },
    userId: {
      type: String,
      required: true,
      unique: false,
    },
    usedbyId: {
      type: String,
      required: false,
      unique: false,
    },
    code: {
      type: String,
      required: true,
      unique: true,
    },
    email: {
      type: String,
      required: false,
      // No unique constraint - DocumentDB doesn't handle sparse indexes like MongoDB.
      // Email uniqueness is handled at application level when needed.
    },
    title: {
      type: String,
      required: false,
    },
    description: {
      type: String,
      required: false,
    },
    expiresAt: {
      type: Date,
      required: false,
    },
    used: {
      type: Date,
      required: false,
    },
    source: {
      type: String,
      enum: Object.values(RegInviteSource),
      required: false,
    },
    unlimitedUse: {
      type: Boolean,
      required: false,
      default: false,
    },
    usageHistory: {
      type: [
        {
          userId: { type: String, required: true },
          usedAt: { type: Date, required: true },
        },
      ],
      required: false,
      default: [],
    },
    tags: {
      type: [String],
      required: false,
      default: [],
    },
    startingCredits: {
      type: Number,
      required: false,
    },
    startingStorage: {
      type: Number,
      required: false,
    },
    grantPackageId: {
      type: String,
      required: false,
    },
    landingPath: {
      type: String,
      required: false,
    },
    sentByAdminId: {
      type: String,
      required: false,
    },
    cancelledAt: {
      type: Date,
      required: false,
    },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
    },
    toObject: {
      virtuals: true,
    },
  }
);

// No index on email field - DocumentDB doesn't properly support sparse unique indexes.
// The 'code' field ensures uniqueness for each invite.

// Plain indexes only: the DocumentDB limitation above is about sparse unique ones.
RegistrationInviteSchema.index({ grantPackageId: 1 });
RegistrationInviteSchema.index({ userId: 1, source: 1, createdAt: -1 });
RegistrationInviteSchema.index({ email: 1 });

export const RegistrationInvite =
  (mongoose.models.RegistrationInvite as IRegistrationInviteModel) ??
  mongoose.model<IRegInviteDocument, IRegistrationInviteModel>('RegistrationInvite', RegistrationInviteSchema);

export const registrationInviteRepository = new RegistrationInviteRepository(RegistrationInvite);

import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, Types } from 'mongoose';
import { IMongoDocument } from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';

const ModelName = 'BillingMismatch';

/**
 * `drift`: row and Stripe disagree. `orphan_stripe`: live in Stripe, no row. `orphan_mongo`: row, gone from Stripe.
 * `duplicate_live`: a second live Stripe subscription for the same customer and plan; `fields` names the one it duplicates.
 */
export const BILLING_MISMATCH_KINDS = ['drift', 'orphan_stripe', 'orphan_mongo', 'duplicate_live'] as const;
export type BillingMismatchKind = (typeof BILLING_MISMATCH_KINDS)[number];
export type BillingMismatchStatus = 'open' | 'resolved';
export type BillingMismatchResolvedBy = 'reconciliation' | 'sync';

/** Values are display strings (dates as ISO, absent as null) so the shape is the same for every field. */
export interface BillingMismatchField {
  field: string;
  mongo: string | null;
  stripe: string | null;
}

/**
 * Written by apps/workers/src/cron/subscriptionReconciliation.ts, one row per Stripe subscription id,
 * and resolved either by a later run that no longer reproduces it or by Sync from Stripe. A separate
 * collection rather than a flag on Subscription: the webhook worker rewrites that row on every update.
 */
export interface IBillingMismatchDocument extends IMongoDocument {
  stripeSubscriptionId: string;
  kind: BillingMismatchKind;
  /** Null for `orphan_stripe`, and for a `duplicate_live` that has no row. */
  subscriptionRowId: string | null;
  ownerType: string | null;
  ownerId: string | null;
  /** Set on `duplicate_live`, whose row may be missing; the other kinds reach the customer through the row or Stripe. */
  stripeCustomerId?: string | null;
  fields: BillingMismatchField[];
  stripeStatus: string | null;
  status: BillingMismatchStatus;
  firstSeenAt: Date;
  lastSeenAt: Date;
  resolvedAt: Date | null;
  resolvedBy: BillingMismatchResolvedBy | null;
  createdAt: Date;
  updatedAt: Date;
}

export type BillingMismatchFinding = Pick<
  IBillingMismatchDocument,
  | 'stripeSubscriptionId'
  | 'kind'
  | 'subscriptionRowId'
  | 'ownerType'
  | 'ownerId'
  | 'fields'
  | 'stripeStatus'
  | 'stripeCustomerId'
>;

type IBillingMismatchModel = Model<IBillingMismatchDocument>;

const ROWLESS = {
  $or: [{ kind: 'orphan_stripe' }, { kind: 'duplicate_live', subscriptionRowId: null }],
};

const BillingMismatchSchema = new Schema<IBillingMismatchDocument>(
  {
    stripeSubscriptionId: { type: String, required: true, unique: true },
    kind: { type: String, required: true, enum: [...BILLING_MISMATCH_KINDS] },
    subscriptionRowId: { type: Schema.Types.ObjectId, default: null },
    ownerType: { type: String, default: null },
    ownerId: { type: String, default: null },
    stripeCustomerId: { type: String, default: null },
    fields: {
      type: [
        new Schema(
          {
            field: { type: String, required: true },
            mongo: { type: String, default: null },
            stripe: { type: String, default: null },
          },
          { _id: false }
        ),
      ],
      default: [],
    },
    stripeStatus: { type: String, default: null },
    status: { type: String, required: true, enum: ['open', 'resolved'], default: 'open' },
    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: String, enum: ['reconciliation', 'sync', null], default: null },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

BillingMismatchSchema.index({ status: 1, subscriptionRowId: 1 });

export const BillingMismatchModel: IBillingMismatchModel =
  (mongoose.models[ModelName] as IBillingMismatchModel) ||
  mongoose.model<IBillingMismatchDocument>(ModelName, BillingMismatchSchema);

export class BillingMismatchRepository extends BaseRepository<IBillingMismatchDocument> {
  constructor(private mismatchModel: IBillingMismatchModel) {
    super(mismatchModel);
  }

  /**
   * Records a finding as open. A finding already open keeps its `firstSeenAt`; a resolved one reopens
   * fresh. Returns true when this call opened it (new, reopened, or an open finding of another kind turned
   * duplicate), false when it was already open. An open `duplicate_live` outranks any other kind and is only refreshed by one, unless `replaceDuplicate`:
   * only a run that read the customer's every subscription can tell the duplicate is gone.
   */
  async upsertOpen(
    finding: BillingMismatchFinding,
    now: Date,
    { replaceDuplicate = false }: { replaceDuplicate?: boolean } = {}
  ): Promise<boolean> {
    if (finding.kind !== 'duplicate_live' && !replaceDuplicate) {
      const duplicate = await this.mismatchModel.updateOne(
        { stripeSubscriptionId: finding.stripeSubscriptionId, status: 'open', kind: 'duplicate_live' },
        { $set: { lastSeenAt: now } },
        { runValidators: true }
      );
      if (duplicate.matchedCount > 0) return false;
    }
    const seen = {
      ...finding,
      // Cleared explicitly, so a finding that stops being a duplicate does not keep the duplicate's customer.
      stripeCustomerId: finding.stripeCustomerId ?? null,
      status: 'open' as const,
      lastSeenAt: now,
      resolvedAt: null,
      resolvedBy: null,
    };
    if (finding.kind === 'duplicate_live') {
      // An open drift or orphan finding turning into a duplicate is news, so it counts as opened.
      const upgraded = await this.mismatchModel.updateOne(
        { stripeSubscriptionId: finding.stripeSubscriptionId, status: 'open', kind: { $ne: 'duplicate_live' } },
        { $set: seen },
        { runValidators: true }
      );
      if (upgraded.matchedCount > 0) return true;
    }
    const updated = await this.mismatchModel.updateOne(
      { stripeSubscriptionId: finding.stripeSubscriptionId, status: 'open' },
      { $set: seen }
    );
    if (updated.matchedCount > 0) return false;
    await this.mismatchModel.updateOne(
      { stripeSubscriptionId: finding.stripeSubscriptionId },
      { $set: { ...seen, firstSeenAt: now } },
      { upsert: true }
    );
    return true;
  }

  /**
   * Resolves open findings a run no longer reproduces: those on a `coveredIds` subscription it
   * examined and did not re-flag (`seenIds`). With `completeListing`, an open `orphan_stripe` is also
   * covered: the full listing no longer shows it. Findings the run did not cover are left open, and so
   * is every `duplicate_live` on a partial listing: its pair may sit in the part the run never read.
   */
  async resolveMissing(args: {
    coveredIds: string[];
    seenIds: string[];
    completeListing: boolean;
    now: Date;
  }): Promise<number> {
    const { coveredIds, seenIds, completeListing, now } = args;
    const covered: Record<string, unknown>[] = [{ stripeSubscriptionId: { $in: coveredIds } }];
    if (completeListing) covered.push({ kind: 'orphan_stripe' });
    const result = await this.mismatchModel.updateMany(
      {
        status: 'open',
        $or: covered,
        stripeSubscriptionId: { $nin: seenIds },
        ...(completeListing ? {} : { kind: { $ne: 'duplicate_live' } }),
      },
      { $set: { status: 'resolved', resolvedAt: now, resolvedBy: 'reconciliation' } }
    );
    return result.modifiedCount;
  }

  /** Subscription ids of open findings other than `orphan_stripe`, minus `exclude`: the ones a run still has to re-check. */
  async listOpenRowFindingIds(exclude: string[]): Promise<string[]> {
    const found = await this.mismatchModel
      .find({ status: 'open', kind: { $ne: 'orphan_stripe' } }, { stripeSubscriptionId: 1 })
      .lean<Pick<IBillingMismatchDocument, 'stripeSubscriptionId'>[]>();
    // Filtered here, not with $nin: the open set is small, `exclude` is every subscription the run visited.
    const skip = new Set(exclude);
    return found.map(f => f.stripeSubscriptionId).filter(id => !skip.has(id));
  }

  /** Sync rewrites the row from Stripe, which cannot undo a duplicate, so an open `duplicate_live` stays open. */
  async resolveForSubscription(subscriptionRowId: string, by: BillingMismatchResolvedBy, now = new Date()) {
    await this.mismatchModel.updateMany(
      {
        subscriptionRowId: new Types.ObjectId(subscriptionRowId),
        status: 'open',
        kind: { $ne: 'duplicate_live' },
      },
      { $set: { status: 'resolved', resolvedAt: now, resolvedBy: by } }
    );
  }

  /** Row ids with an open finding, at most `cap`; `truncated` when there are more. */
  async openSubscriptionRowIds(cap: number): Promise<{ ids: string[]; truncated: boolean }> {
    const rows = await this.mismatchModel
      .find({ status: 'open', subscriptionRowId: { $ne: null } }, { subscriptionRowId: 1 })
      .sort({ _id: 1 })
      .limit(cap + 1)
      .lean<Pick<IBillingMismatchDocument, 'subscriptionRowId'>[]>();
    return { ids: rows.slice(0, cap).map(row => String(row.subscriptionRowId)), truncated: rows.length > cap };
  }

  /** `orphanStripe` counts every open finding with no row (see ROWLESS), which the row-based views cannot show. */
  async openCounts(): Promise<{ open: number; orphanStripe: number; lastSeenAt: Date | null }> {
    const [open, orphanStripe, latest] = await Promise.all([
      this.mismatchModel.countDocuments({ status: 'open' }),
      this.mismatchModel.countDocuments({ status: 'open', ...ROWLESS }),
      this.mismatchModel
        .findOne({ status: 'open' }, { lastSeenAt: 1 })
        .sort({ lastSeenAt: -1 })
        .lean<Pick<IBillingMismatchDocument, 'lastSeenAt'>>(),
    ]);
    return { open, orphanStripe, lastSeenAt: latest?.lastSeenAt ?? null };
  }

  /** Open findings with no row: every `orphan_stripe`, plus a `duplicate_live` whose subscription has no row. */
  async listOpenOrphanStripe(limit: number): Promise<IBillingMismatchDocument[]> {
    return this.mismatchModel
      .find({ status: 'open', ...ROWLESS })
      .sort({ firstSeenAt: 1 })
      .limit(limit)
      .lean<IBillingMismatchDocument[]>();
  }

  async findOpenBySubscriptionRowId(subscriptionRowId: string): Promise<IBillingMismatchDocument | null> {
    return this.mismatchModel
      .findOne({ subscriptionRowId: new Types.ObjectId(subscriptionRowId), status: 'open' })
      .lean<IBillingMismatchDocument>();
  }

  async findByStripeSubscriptionId(stripeSubscriptionId: string): Promise<IBillingMismatchDocument | null> {
    return this.mismatchModel.findOne({ stripeSubscriptionId }).lean<IBillingMismatchDocument>();
  }
}

export const billingMismatchRepository = new BillingMismatchRepository(BillingMismatchModel);

import mongoose from 'mongoose';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';
import {
  BILLED_SUBSCRIPTION_STATUSES,
  ISubscription,
  ISubscriptionRepository,
  PLAN_STORAGE_GRANTING_STATUSES,
  SubscriptionOwnerType,
  SubscriptionSource,
  TERMINAL_SUBSCRIPTION_STATUSES,
  pickDisplayedSubscription,
  resolveSubscriptionSource,
} from '../lib/subscriptions/types';
import BaseRepository from '@bike4mind/db-core';
import { IMongoDocument } from '@bike4mind/common';

// One campaign touch (see SubscriptionAcquisition). Subdocument with no _id: it is a value.
const TouchSchema = new mongoose.Schema(
  {
    source: { type: String, required: true },
    medium: { type: String, required: false },
    campaign: { type: String, required: false },
    content: { type: String, required: false },
  },
  { _id: false }
);

const SubscriptionSchema = new mongoose.Schema<ISubscription>(
  {
    ownerType: {
      type: String,
      enum: SubscriptionOwnerType,
      required: true,
    },
    ownerId: {
      type: String,
      required: true,
    },
    // Required: every row carries a unique subscriptionId. Stripe-managed
    // rows use the Stripe sub id; admin_grant rows use a sentinel of the form
    // `admin_grant_<uuid>` so the non-sparse unique index below has a real
    // value to enforce uniqueness on. DocumentDB does not honour sparse on a
    // unique index - missing values are treated as null and collide - so we
    // never leave this field unset.
    subscriptionId: {
      type: String,
      required: true,
    },
    priceId: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      required: true,
    },
    source: {
      type: String,
      enum: Object.values(SubscriptionSource),
      required: true,
      default: SubscriptionSource.Stripe,
    },
    grantedBy: {
      type: String,
      required: false,
    },
    grantedReason: {
      type: String,
      required: false,
    },
    canceledAt: {
      type: Date,
      default: null,
    },
    periodStartsAt: {
      type: Date,
      required: true,
    },
    periodEndsAt: {
      type: Date,
      required: true,
    },
    quantity: {
      type: Number,
      required: true,
    },
    customCreditsPerCycle: {
      type: Number,
      required: false,
    },
    paymentFailureNotifiedInvoiceIds: {
      type: [String],
      default: undefined,
    },
    nonPaymentCancelNotifiedAt: {
      type: Date,
      required: false,
    },
    billingNoticeKeys: {
      type: [String],
      default: undefined,
    },
    acquisition: {
      type: new mongoose.Schema(
        {
          firstTouch: { type: TouchSchema, required: false },
          lastTouch: { type: TouchSchema, required: false },
        },
        { _id: false }
      ),
      required: false,
    },
    // Stripe mirror (stripeMirrorFields in @bike4mind/server-utils/lib/subscriptions/stripeMirror).
    unitAmount: { type: Number, required: false },
    currency: { type: String, required: false },
    interval: { type: String, required: false },
    intervalCount: { type: Number, required: false },
    cancelAtPeriodEnd: { type: Boolean, required: false },
    cancelAt: { type: Date, required: false },
    endedAt: { type: Date, required: false },
    trialEndsAt: { type: Date, required: false },
    stripeCustomerId: { type: String, required: false },
    lastSyncedAt: { type: Date, required: false },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// Unique on subscriptionId. Non-sparse because DocumentDB ignores `sparse` on
// unique indexes (missing values are treated as null and collide). Every row
// - Stripe-managed or admin_grant - must write a real, unique subscriptionId.
SubscriptionSchema.index({ subscriptionId: 1 }, { unique: true });

// Add compound indexes for frequently used queries
SubscriptionSchema.index({ ownerType: 1, ownerId: 1, status: 1 }); // For findActiveSubscriptionsByOwner
SubscriptionSchema.index({ priceId: 1, ownerType: 1, ownerId: 1, status: 1 }); // For findByPriceIdAndOwner
SubscriptionSchema.index({ periodEndsAt: 1, status: 1 }); // For subscription expiry queries
// Admin grants listing in /api/admin/organizations/grants - small cardinality query
SubscriptionSchema.index({ ownerType: 1, source: 1, status: 1 });
// Admin subscriptions list sorts, each with an _id tiebreak (server/admin/subscriptionsList). Keep in sync
// with SUBSCRIPTION_ADMIN_LIST_INDEXES in packages/scripts/migrate/migrations/20260921236200_*.
SubscriptionSchema.index({ createdAt: -1, _id: -1 });
SubscriptionSchema.index({ periodEndsAt: 1, _id: 1 });
SubscriptionSchema.index({ status: 1, createdAt: -1, _id: -1 });
// Admin subscriptions list views (renewing soon, canceling). Built in deployed stages by the
// 20260921236300_ensure-subscription-mirror-indexes migration; keep the two in sync.
SubscriptionSchema.index({ source: 1, status: 1, periodEndsAt: 1 });
SubscriptionSchema.index({ cancelAtPeriodEnd: 1, status: 1 });

// The database root registers this plugin globally, but only models compiled after the root loads
// get it; applied here so lean({ virtuals: true }) keeps `id` on routes that never load the root.
SubscriptionSchema.plugin(mongooseLeanVirtuals);

// Invoices remembered per row for the payment-failed claim. Only invoices still inside Stripe's
// retry window can fire again, so a short history is enough and keeps the row bounded.
const PAYMENT_FAILURE_NOTICE_HISTORY = 12;

export const Subscription =
  mongoose.models.Subscription || mongoose.model<ISubscription>('Subscription', SubscriptionSchema);

export type ReconciliationSubscriptionRow = Pick<
  ISubscription,
  | 'ownerType'
  | 'ownerId'
  | 'subscriptionId'
  | 'source'
  | 'status'
  | 'priceId'
  | 'quantity'
  | 'periodEndsAt'
  | 'cancelAtPeriodEnd'
  | 'unitAmount'
> &
  Pick<IMongoDocument, 'id' | 'updatedAt'>;

class SubscriptionRepository extends BaseRepository<ISubscription & IMongoDocument> implements ISubscriptionRepository {
  constructor(model: mongoose.Model<ISubscription & IMongoDocument>) {
    super(model);
  }

  findByStripeSubscriptionId(subscriptionId: string): Promise<(ISubscription & IMongoDocument) | null> {
    // Defensive guard: callers occasionally pass an undefined Stripe id (e.g.
    // an unflipped admin_grant). Without this, `findOne({ subscriptionId:
    // undefined })` would match the first row in the collection.
    if (!subscriptionId) return Promise.resolve(null);
    return this.model
      .findOne({
        subscriptionId,
      })
      .lean({ virtuals: true });
  }

  findActiveSubscriptionsByOwner(
    ownerType: SubscriptionOwnerType,
    ownerId: string
  ): Promise<(ISubscription & IMongoDocument)[]> {
    return this.model
      .find({
        ownerType,
        ownerId,
        status: 'active',
      })
      .lean({ virtuals: true });
  }

  /**
   * Whether the user still has an active or trialing subscription other than `excludeSubscriptionId`
   * (any source, admin grants included). An ended subscription must not take away a storage allowance
   * another live subscription still grants.
   */
  async hasOtherGrantingUserSubscription(userId: string, excludeSubscriptionId: string): Promise<boolean> {
    const row = await this.model.exists({
      ownerType: SubscriptionOwnerType.User,
      ownerId: userId,
      status: { $in: [...PLAN_STORAGE_GRANTING_STATUSES] },
      subscriptionId: { $ne: excludeSubscriptionId },
    });
    return row !== null;
  }

  /** Active subscriptions of any of `ownerIds`, in one `$in` read on the {ownerType, ownerId, status} index. */
  findActiveSubscriptionsByOwners(
    ownerType: SubscriptionOwnerType,
    ownerIds: readonly string[]
  ): Promise<(ISubscription & IMongoDocument)[]> {
    if (ownerIds.length === 0) return Promise.resolve([]);
    return this.model
      .find({
        ownerType,
        ownerId: { $in: [...ownerIds] },
        status: 'active',
      })
      .lean({ virtuals: true });
  }

  /**
   * Which of `ownerIds` ever had a subscription Stripe billed, a lapsed one included, in one `$in` read. Admin
   * grants are left out, and so are the statuses that come before a first payment and a subscription that
   * ended inside its trial.
   */
  async findOwnersWithBilledSubscription(
    ownerType: SubscriptionOwnerType,
    ownerIds: readonly string[]
  ): Promise<Set<string>> {
    if (ownerIds.length === 0) return new Set();
    const rows = await this.model
      .find({ ownerType, ownerId: { $in: [...ownerIds] }, status: { $in: [...BILLED_SUBSCRIPTION_STATUSES] } })
      .select('ownerId source subscriptionId endedAt trialEndsAt')
      .lean();
    return new Set(
      rows
        .filter(
          row =>
            resolveSubscriptionSource(row) === SubscriptionSource.Stripe &&
            !(row.endedAt && row.trialEndsAt && row.endedAt <= row.trialEndsAt)
        )
        .map(row => row.ownerId)
    );
  }

  async hasLapsedSubscriptionsByOwners(
    ownerType: SubscriptionOwnerType,
    ownerIds: readonly string[]
  ): Promise<boolean> {
    if (ownerIds.length === 0) return false;
    return !!(await this.model.exists({
      ownerType,
      ownerId: { $in: [...ownerIds] },
      status: { $in: ['canceled', 'past_due', 'unpaid', 'paused'] },
    }));
  }

  /**
   * Same read as findActiveSubscriptionsByOwner minus the active-only predicate: a
   * deny-list on the terminal states, so a `past_due` owner still sees the subscription
   * that Stripe is dunning (and can act on it). Unordered on purpose - callers pick the
   * displayed row with `pickDisplayedSubscription`.
   */
  findNonTerminalSubscriptionsByOwner(
    ownerType: SubscriptionOwnerType,
    ownerId: string
  ): Promise<(ISubscription & IMongoDocument)[]> {
    return this.model
      .find({
        ownerType,
        ownerId,
        status: { $nin: [...TERMINAL_SUBSCRIPTION_STATUSES] },
      })
      .lean({ virtuals: true });
  }

  findByPriceIdAndOwner(
    priceId: string,
    ownerType: SubscriptionOwnerType,
    ownerId: string,
    status: ISubscription['status'] = 'active'
  ): Promise<ISubscription | null> {
    return this.model
      .findOne({
        priceId,
        ownerType,
        ownerId,
        status,
      })
      .lean({ virtuals: true });
  }

  updateByStripeSubscriptionId(subscriptionId: string, data: Partial<ISubscription>): Promise<ISubscription | null> {
    // Same guard as findByStripeSubscriptionId: never run a filter with an
    // undefined subscriptionId, which would match every admin_grant row.
    if (!subscriptionId) return Promise.resolve(null);
    return this.model
      .findOneAndUpdate(
        {
          subscriptionId,
        },
        data,
        {
          returnDocument: 'after',
        }
      )
      .lean({ virtuals: true });
  }

  /** Removes the admin credit override, so the subscription grants its plan's own rate again. */
  clearCustomCreditsPerCycle(subscriptionId: string): Promise<ISubscription | null> {
    if (!subscriptionId) return Promise.resolve(null);
    return this.model
      .findOneAndUpdate({ subscriptionId }, { $unset: { customCreditsPerCycle: 1 } }, { returnDocument: 'after' })
      .lean({ virtuals: true });
  }

  /**
   * The same write as updateByStripeSubscriptionId, resolving to the row as it stood just before
   * it. The pre-image comes from the write itself, so a caller comparing before and after sees
   * exactly the change this write made, even with another update to the row in flight; a separate
   * read first could see a state another write has already replaced. Null when there is no row, or when
   * `expectedUpdatedAt` is given and the row no longer carries that `updatedAt` (nothing is written).
   */
  updateByStripeSubscriptionIdReturningBefore(
    subscriptionId: string,
    data: Partial<ISubscription>,
    expectedUpdatedAt?: Date
  ): Promise<ISubscription | null> {
    if (!subscriptionId) return Promise.resolve(null);
    const filter = expectedUpdatedAt ? { subscriptionId, updatedAt: expectedUpdatedAt } : { subscriptionId };
    return this.model.findOneAndUpdate(filter, data, { returnDocument: 'before' }).lean({ virtuals: true });
  }

  /**
   * Every non-terminal Stripe-sourced row, for the nightly reconciliation to match against Stripe's
   * own listing. Admin grants have no Stripe subscription and are left out.
   */
  async findNonTerminalStripeRows(): Promise<ReconciliationSubscriptionRow[]> {
    // Legacy rows carry no source or an empty one, which SubscriptionSource does not type.
    const legacyStripe: Record<string, unknown> = {
      source: { $in: [null, ''] },
      subscriptionId: { $not: /^admin_granted_/ },
    };
    const rows = await this.model
      .find({
        status: { $nin: [...TERMINAL_SUBSCRIPTION_STATUSES] },
        subscriptionId: { $exists: true, $nin: ['', null] },
        $or: [{ source: SubscriptionSource.Stripe }, legacyStripe],
      })
      .select(
        'ownerType ownerId subscriptionId source status priceId quantity periodEndsAt cancelAtPeriodEnd unitAmount updatedAt'
      )
      .lean({ virtuals: true });
    return rows.filter(row => row.subscriptionId && resolveSubscriptionSource(row) === SubscriptionSource.Stripe);
  }

  /** Rows for the given Stripe subscription ids in any status, so the reconciliation can tell a terminal row from no row. */
  async findBySubscriptionIds(subscriptionIds: string[]): Promise<(ISubscription & IMongoDocument)[]> {
    if (subscriptionIds.length === 0) return [];
    return this.model.find({ subscriptionId: { $in: subscriptionIds } }).lean({ virtuals: true });
  }

  markPastDue(subscriptionId: string): Promise<ISubscription | null> {
    if (!subscriptionId) return Promise.resolve(null);
    return this.model
      .findOneAndUpdate(
        { subscriptionId, status: { $nin: [...TERMINAL_SUBSCRIPTION_STATUSES] } },
        { status: 'past_due' },
        { returnDocument: 'after' }
      )
      .lean({ virtuals: true });
  }

  async claimPaymentFailureNotice(subscriptionId: string, invoiceId: string): Promise<boolean> {
    if (!subscriptionId) return false;
    // On an array, `$ne` matches only when no element equals invoiceId, including an unset field.
    const { modifiedCount } = await this.model.updateOne(
      { subscriptionId, paymentFailureNotifiedInvoiceIds: { $ne: invoiceId } },
      { $push: { paymentFailureNotifiedInvoiceIds: { $each: [invoiceId], $slice: -PAYMENT_FAILURE_NOTICE_HISTORY } } }
    );
    return modifiedCount === 1;
  }

  async releasePaymentFailureNotice(subscriptionId: string, invoiceId: string): Promise<void> {
    if (!subscriptionId) return;
    await this.model.updateOne({ subscriptionId }, { $pull: { paymentFailureNotifiedInvoiceIds: invoiceId } });
  }

  async claimNonPaymentCancelNotice(subscriptionId: string): Promise<boolean> {
    if (!subscriptionId) return false;
    // `null` matches both an unset field and an explicit null.
    const { modifiedCount } = await this.model.updateOne(
      { subscriptionId, nonPaymentCancelNotifiedAt: null },
      { $set: { nonPaymentCancelNotifiedAt: new Date() } }
    );
    return modifiedCount === 1;
  }

  async releaseNonPaymentCancelNotice(subscriptionId: string): Promise<void> {
    if (!subscriptionId) return;
    await this.model.updateOne({ subscriptionId }, { $unset: { nonPaymentCancelNotifiedAt: '' } });
  }

  async claimBillingNotice(subscriptionId: string, key: string): Promise<boolean> {
    if (!subscriptionId) return false;
    const { modifiedCount } = await this.model.updateOne(
      { subscriptionId, billingNoticeKeys: { $ne: key } },
      { $push: { billingNoticeKeys: { $each: [key], $slice: -PAYMENT_FAILURE_NOTICE_HISTORY } } },
      { runValidators: true }
    );
    return modifiedCount === 1;
  }

  async releaseBillingNotice(subscriptionId: string, key: string): Promise<void> {
    if (!subscriptionId) return;
    await this.model.updateOne({ subscriptionId }, { $pull: { billingNoticeKeys: key } }, { runValidators: true });
  }

  /**
   * Find all subscriptions with owner details (User or Organization)
   * @param search Optional search term for owner email or name
   * @param page Page number (1-indexed)
   * @param limit Number of items per page
   * @param ownerType Optional filter by owner type
   * @returns Object containing subscriptions array and pagination metadata
   */
  async findWithOwnerDetails(
    search?: string,
    page = 1,
    limit = 10,
    ownerType?: SubscriptionOwnerType
  ): Promise<{
    subscriptions: ISubscription[];
    pagination: { total: number; page: number; limit: number; totalPages: number };
  }> {
    const skip = (page - 1) * limit;

    const pipeline: any[] = [];

    // Filter by ownerType if specified
    if (ownerType) {
      pipeline.push({
        $match: { ownerType },
      });
    }

    // Lookup owner details based on ownerType
    pipeline.push({
      $lookup: {
        from: 'users',
        let: {
          // $convert, not $toObjectId: ownerId is a plain string, so one malformed row would
          // abort the whole aggregation. onError: null leaves that row's owner unjoined.
          ownerId: { $convert: { input: '$ownerId', to: 'objectId', onError: null } },
          ownerType: '$ownerType',
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [{ $eq: ['$$ownerType', 'User'] }, { $eq: ['$_id', '$$ownerId'] }],
              },
            },
          },
        ],
        as: 'userOwner',
      },
    });

    pipeline.push({
      $lookup: {
        from: 'organizations',
        let: {
          ownerId: { $convert: { input: '$ownerId', to: 'objectId', onError: null } },
          ownerType: '$ownerType',
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [{ $eq: ['$$ownerType', 'Organization'] }, { $eq: ['$_id', '$$ownerId'] }],
              },
            },
          },
        ],
        as: 'orgOwner',
      },
    });

    // Combine owner details into single field
    pipeline.push({
      $addFields: {
        owner: {
          $cond: {
            if: { $eq: ['$ownerType', 'User'] },
            then: { $arrayElemAt: ['$userOwner', 0] },
            else: { $arrayElemAt: ['$orgOwner', 0] },
          },
        },
      },
    });

    pipeline.push({
      $project: {
        _id: 1,
        ownerType: 1,
        ownerId: 1,
        subscriptionId: 1,
        priceId: 1,
        status: 1,
        source: 1,
        grantedBy: 1,
        grantedReason: 1,
        canceledAt: 1,
        periodStartsAt: 1,
        periodEndsAt: 1,
        quantity: 1,
        customCreditsPerCycle: 1,
        acquisition: 1,
        createdAt: 1,
        updatedAt: 1,
        'owner.username': 1,
        'owner.name': 1,
        'owner.email': 1,
        'owner._id': 1,
      },
    });

    // Add id virtual (Mongoose default: converts _id to string)
    pipeline.push({
      $addFields: {
        id: { $toString: '$_id' },
      },
    });

    // Add search filter if provided
    if (search && search.trim() !== '') {
      const MAX_SEARCH_LENGTH = 100;
      const safeSearch = search.slice(0, MAX_SEARCH_LENGTH);
      const searchRegex = new RegExp(safeSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      pipeline.splice(pipeline.length - 1, 0, {
        $match: {
          $or: [{ 'owner.email': { $regex: searchRegex } }, { 'owner.name': { $regex: searchRegex } }],
        },
      });
    }

    const results = await this.model.aggregate([
      ...pipeline,
      {
        $facet: {
          metadata: [{ $count: 'total' }],
          data: [{ $skip: skip }, { $limit: limit }],
        },
      },
    ]);

    const subscriptions = results[0].data || [];
    const total = results[0].metadata[0]?.total || 0;

    return {
      subscriptions,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // Convenience methods for user subscriptions
  findActiveUserSubscriptions(userId: string): Promise<(ISubscription & IMongoDocument)[]> {
    return this.findActiveSubscriptionsByOwner(SubscriptionOwnerType.User, userId);
  }

  /**
   * Find the user subscription to cancel for `priceId` - anything except the two
   * terminal states. Deliberately a deny-list: `findActiveUserSubscriptions` only
   * returns `status: 'active'`, which hides the past_due subscription of the very
   * user trying to stop dunning. A status Stripe adds later should reach the
   * cancel attempt (Stripe rejects it, the user gets a real error) rather than
   * silently 400 the user who wants out.
   *
   * Precedence, highest first:
   *   1. a Stripe-managed row at this price;
   *   2. an active row over a stale delinquent one - a re-subscribe after a failed
   *      renewal leaves the old row behind (nothing blocks the second checkout),
   *      and cancelling that one would leave the live subscription billing;
   *   3. newest first - `findOne` returns whatever the query plan picked, and that
   *      is not an ordering anything can rely on.
   *
   * The admin grant is only returned when nothing Stripe-managed matches, so the
   * route can still reject it with a truthful 400.
   */
  async findCancelableUserSubscriptionByPriceId(
    priceId: string,
    userId: string
  ): Promise<(ISubscription & IMongoDocument) | null> {
    const candidates = await this.model
      .find({
        ownerType: SubscriptionOwnerType.User,
        ownerId: userId,
        priceId,
        status: { $nin: [...TERMINAL_SUBSCRIPTION_STATUSES] },
      })
      .sort({ createdAt: -1 })
      .lean({ virtuals: true });

    // A Stripe-managed row wins over an admin grant: the grant is not the thing
    // Stripe is dunning, and grant-subscription only refuses a comp when an
    // *active* row exists - so a support agent comping a delinquent user leaves
    // an active grant beside the real past_due row at the same price. Returning
    // the grant would 400 the user while their card kept getting charged.
    const stripeManaged = candidates.filter(c => resolveSubscriptionSource(c) === SubscriptionSource.Stripe);
    const pool = stripeManaged.length ? stripeManaged : candidates;

    return pool.find(c => c.status === 'active') ?? pool[0] ?? null;
  }

  /**
   * Find the one user subscription a plan change should act on: any non-terminal
   * row, picked by `pickDisplayedSubscription`'s precedence (Stripe-managed
   * before admin grant, active before stale, newest first) - so the route mutates
   * provably the row the UI displays as the user's plan.
   *
   * Deliberately not `findActiveUserSubscriptions`: that is `status: 'active'`-only
   * and hides the trialing/past_due/paused rows Stripe still accepts a price change
   * on, which answered a legal request with a bare 400.
   */
  async findChangeableUserSubscription(userId: string): Promise<(ISubscription & IMongoDocument) | null> {
    const candidates = await this.model
      .find({
        ownerType: SubscriptionOwnerType.User,
        ownerId: userId,
        status: { $nin: [...TERMINAL_SUBSCRIPTION_STATUSES] },
      })
      .sort({ createdAt: -1 })
      .lean({ virtuals: true });

    return pickDisplayedSubscription(candidates) ?? null;
  }

  /**
   * Find ALL user subscriptions (active, canceled, past)
   * Used by /api/subscriptions/own to display subscription history
   */
  findAllUserSubscriptions(userId: string): Promise<(ISubscription & IMongoDocument)[]> {
    return this.model
      .find({
        ownerType: SubscriptionOwnerType.User,
        ownerId: userId,
      })
      .lean({ virtuals: true });
  }

  findUserSubscriptionByPriceId(
    priceId: string,
    userId: string,
    status: ISubscription['status'] = 'active'
  ): Promise<ISubscription | null> {
    return this.findByPriceIdAndOwner(priceId, SubscriptionOwnerType.User, userId, status);
  }

  /**
   * Atomic flip of an admin_grant subscription to source='stripe'. Returns
   * the post-update document on success, or null if the row was already
   * flipped by another writer (we lost the race - caller should treat as
   * a no-op rather than re-write). Required because two webhook deliveries
   * for the same conversion could otherwise both flip the same row.
   */
  flipAdminGrantToStripe(adminGrantId: string, data: Partial<ISubscription>): Promise<ISubscription | null> {
    return this.model
      .findOneAndUpdate(
        { _id: new mongoose.Types.ObjectId(adminGrantId), source: SubscriptionSource.AdminGrant },
        { $set: data },
        { returnDocument: 'after' }
      )
      .lean({ virtuals: true });
  }

  findUserSubscriptionById(subscriptionId: string): Promise<ISubscription | null> {
    if (!subscriptionId) return Promise.resolve(null);
    return this.model
      .findOne({
        subscriptionId,
        ownerType: SubscriptionOwnerType.User,
      })
      .lean({ virtuals: true });
  }

  /**
   * Get subscription statistics
   * @param ownerType Optional filter by owner type (User or Organization). If not provided, returns stats for all subscriptions.
   * @returns Object containing counts for total, active, expiring this month, and canceled subscriptions
   */
  async getSubscriptionStats(ownerType?: SubscriptionOwnerType) {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

    // Base pipeline to filter by ownerType if specified
    const basePipeline = ownerType ? [{ $match: { ownerType } }] : [];

    const stats = await this.model.aggregate([
      ...basePipeline,
      {
        $facet: {
          // Total subscriptions
          total: [{ $count: 'count' }],

          // Active subscriptions
          // NOTE: "live subscriber" here = `status: 'active'` on User-owned subs.
          // This exact definition is mirrored (hand-transcribed, raw collection)
          // by the Overwatch product-stats self-report cron in the premium
          // overlay, which cannot import this model. If the live-status set ever
          // changes (e.g. counting `trialing`), update that mirror in the same
          // change or the dashboard's subscriber count silently diverges.
          active: [{ $match: { status: 'active' } }, { $count: 'count' }],

          // Subscriptions expiring this month
          expiringThisMonth: [
            {
              $match: {
                status: 'active',
                periodEndsAt: { $gte: startOfMonth, $lte: endOfMonth },
              },
            },
            { $count: 'count' },
          ],

          // Canceled subscriptions
          canceled: [{ $match: { canceledAt: { $ne: null } } }, { $count: 'count' }],
        },
      },
    ]);

    // Handle case where counts might be null (no documents)
    const result = stats[0] || {};
    return {
      total: result.total?.[0]?.count || 0,
      active: result.active?.[0]?.count || 0,
      expiringThisMonth: result.expiringThisMonth?.[0]?.count || 0,
      canceled: result.canceled?.[0]?.count || 0,
    };
  }
}

export const subscriptionRepository = new SubscriptionRepository(Subscription);

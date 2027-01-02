import '../../registerMongoosePlugins';
import mongoose, { Document, Model, model, Schema } from 'mongoose';

export type PaymentAttemptKind = 'credits' | 'subscription';
export type PaymentAttemptOutcome = 'started' | 'succeeded' | 'failed';

/**
 * One card payment (a Stripe payment intent) as the payment-risk alert sees it. The start-payment
 * route stamps the network it came from; the Stripe webhook adds every card fingerprint that tried
 * to pay and the final outcome. Holds no raw IP and no card details: the IP is a keyed HMAC
 * (hashSignupNetwork) and a card fingerprint is Stripe's opaque per-card id.
 *
 * It also keeps the visit a payment started in for the `purchase` event (the client's
 * billingEventDetails.ts); a subscription Checkout gets a visit-only row (recordCheckoutStart).
 */
export interface IPaymentAttemptDocument extends Document {
  /** The Stripe payment intent id, or a Checkout session id (`cs_...`) on a recordCheckoutStart row. */
  paymentIntentId: string;
  userId: string;
  kind: PaymentAttemptKind;
  /** Minor units (cents). */
  amount: number | null;
  currency: string | null;
  cardFingerprints: string[];
  outcome: PaymentAttemptOutcome;
  /** When the first `succeeded` outcome arrived; a redelivery never moves it. Absent until then, and on older rows. */
  succeededAt?: Date;
  /** Stripe Radar `outcome.risk_level` of the latest charge, when Stripe reported one. */
  riskLevel: string | null;
  /** Stripe Radar blocked a charge on this intent (`outcome.type === 'blocked'`). */
  radarBlocked: boolean;
  ipHash: string | null;
  /** Started from a datacenter ASN or a WAF anonymous-IP address; null when unknown. */
  hostingNetwork: boolean | null;
  /** The browser visit the payment started in (readVisitId); never sent to Stripe. Null if none. */
  visitId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type PaymentAttempt = Pick<
  IPaymentAttemptDocument,
  | 'paymentIntentId'
  | 'userId'
  | 'kind'
  | 'amount'
  | 'currency'
  | 'cardFingerprints'
  | 'outcome'
  | 'riskLevel'
  | 'radarBlocked'
  | 'ipHash'
  | 'hostingNetwork'
  | 'createdAt'
>;

/** 90 days: longer than any card window, long enough to link accounts that share a card. */
export const PAYMENT_ATTEMPT_RETENTION_SECONDS = 90 * 24 * 60 * 60;

/** Radar risk levels that count as flagged; must stay in sync with ALERTING_RISK_LEVELS in the client's paymentRisk.ts. */
const FLAGGED_RISK_LEVELS = ['elevated', 'highest'];

// A bigger result set is reported as unknown (null), never as a low count.
const MAX_COUNTED_ROWS = 1_000;

const PaymentAttemptSchema = new Schema<IPaymentAttemptDocument>(
  {
    paymentIntentId: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    kind: { type: String, enum: ['credits', 'subscription'], required: true },
    amount: { type: Number, default: null },
    currency: { type: String, default: null },
    cardFingerprints: { type: [String], default: [] },
    outcome: { type: String, enum: ['started', 'succeeded', 'failed'], required: true },
    // No default: recordOutcome's $min would keep a null.
    succeededAt: { type: Date },
    riskLevel: { type: String, default: null },
    radarBlocked: { type: Boolean, default: false },
    ipHash: { type: String, default: null },
    hostingNetwork: { type: Boolean, default: null },
    visitId: { type: String, default: null },
  },
  { timestamps: true, versionKey: false }
);

PaymentAttemptSchema.index({ createdAt: 1 }, { expireAfterSeconds: PAYMENT_ATTEMPT_RETENTION_SECONDS });
PaymentAttemptSchema.index({ cardFingerprints: 1 });
PaymentAttemptSchema.index({ userId: 1, createdAt: 1 });
PaymentAttemptSchema.index({ ipHash: 1, createdAt: 1 });

export const PaymentAttemptModel: Model<IPaymentAttemptDocument> =
  (mongoose.models.PaymentAttempt as unknown as Model<IPaymentAttemptDocument>) ??
  model<IPaymentAttemptDocument>('PaymentAttempt', PaymentAttemptSchema);

const toAttempt = (doc: IPaymentAttemptDocument | Record<string, unknown>): PaymentAttempt => {
  const row = doc as unknown as PaymentAttempt;
  return {
    paymentIntentId: row.paymentIntentId,
    userId: row.userId,
    kind: row.kind,
    amount: row.amount ?? null,
    currency: row.currency ?? null,
    cardFingerprints: row.cardFingerprints ?? [],
    outcome: row.outcome,
    riskLevel: row.riskLevel ?? null,
    radarBlocked: row.radarBlocked ?? false,
    ipHash: row.ipHash ?? null,
    hostingNetwork: row.hostingNetwork ?? null,
    createdAt: row.createdAt,
  };
};

/** Counts over payment attempts started since a point in time. Holds no user ids or card fingerprints. */
export type PaymentAttemptWindowSummary = {
  attempts: number;
  succeeded: number;
  failed: number;
  radarBlocked: number;
  /** Radar risk level elevated or highest. */
  elevatedRisk: number;
  hostingNetwork: number;
  distinctCards: number;
};

class PaymentAttemptRepository {
  /** Records where a payment started. Idempotent per payment intent; never overwrites a later outcome. */
  async recordStart(input: {
    paymentIntentId: string;
    userId: string;
    kind: PaymentAttemptKind;
    amount: number;
    currency: string;
    ipHash: string | null;
    hostingNetwork: boolean | null;
    visitId?: string | null;
  }): Promise<void> {
    const { paymentIntentId, visitId, ...fields } = input;
    await PaymentAttemptModel.updateOne(
      { paymentIntentId },
      { $setOnInsert: { ...fields, visitId: visitId ?? null, outcome: 'started', cardFingerprints: [] } },
      { upsert: true }
    );
  }

  /**
   * Keyed on the Checkout session id, since the payment intent does not exist until the customer
   * pays. Holds no amount, card or network, so the risk checks see nothing on it.
   */
  async recordCheckoutStart(input: { checkoutSessionId: string; userId: string; visitId: string }): Promise<void> {
    await PaymentAttemptModel.updateOne(
      { paymentIntentId: input.checkoutSessionId },
      {
        $setOnInsert: {
          userId: input.userId,
          kind: 'subscription',
          amount: null,
          currency: null,
          ipHash: null,
          hostingNetwork: null,
          visitId: input.visitId,
          outcome: 'started',
          cardFingerprints: [],
        },
      },
      { upsert: true }
    );
  }

  /** The visit recorded for this payment intent or Checkout session; null when none was. */
  async findVisitId(paymentIntentId: string): Promise<string | null> {
    const row = await PaymentAttemptModel.findOne({ paymentIntentId })
      .select({ visitId: 1, _id: 0 })
      .maxTimeMS(2000)
      .lean();
    return row?.visitId ?? null;
  }

  /** The account that started this payment intent; null when no attempt was recorded for it. */
  async findUserId(paymentIntentId: string): Promise<string | null> {
    const row = await PaymentAttemptModel.findOne({ paymentIntentId })
      .select({ userId: 1, _id: 0 })
      .maxTimeMS(2000)
      .lean();
    return row?.userId ?? null;
  }

  /**
   * Adds a Stripe-reported outcome to the attempt, creating it when start-payment never saw it
   * (a Checkout subscription). `changed` is false when the update added nothing new (same outcome,
   * no new card): a Stripe redelivery, which must not alert a second time.
   */
  async recordOutcome(input: {
    paymentIntentId: string;
    userId: string;
    kind: PaymentAttemptKind;
    amount: number | null;
    currency: string | null;
    outcome: Exclude<PaymentAttemptOutcome, 'started'>;
    cardFingerprint: string | null;
    riskLevel: string | null;
    radarBlocked?: boolean;
    hostingNetwork: boolean | null;
  }): Promise<{ attempt: PaymentAttempt; changed: boolean }> {
    const {
      paymentIntentId,
      cardFingerprint,
      outcome,
      riskLevel,
      radarBlocked,
      userId,
      kind,
      amount,
      currency,
      hostingNetwork,
    } = input;
    // The pre-image says what this delivery added; the second read returns the merged row.
    const before = await PaymentAttemptModel.findOneAndUpdate(
      { paymentIntentId },
      {
        $set: {
          outcome,
          ...(riskLevel !== null && { riskLevel }),
          ...(amount !== null && { amount, currency }),
          // Sticky: a later successful retry on the same intent does not erase that Radar blocked it.
          ...(radarBlocked && { radarBlocked: true }),
        },
        // Sets the field when it is absent and otherwise keeps the earlier time.
        ...(outcome === 'succeeded' && { $min: { succeededAt: new Date() } }),
        $setOnInsert: { userId, kind, ipHash: null, hostingNetwork },
        ...(cardFingerprint && { $addToSet: { cardFingerprints: cardFingerprint } }),
      },
      { upsert: true, returnDocument: 'before' }
    ).lean();
    const after = await PaymentAttemptModel.findOne({ paymentIntentId }).lean();
    if (!after) throw new Error(`PaymentAttempt upsert left no row for ${paymentIntentId}`);
    const changed =
      !before ||
      before.outcome !== outcome ||
      (cardFingerprint !== null && !(before.cardFingerprints ?? []).includes(cardFingerprint));
    return { attempt: toAttempt(after), changed };
  }

  /**
   * This account's attempts with this Radar risk level that succeeded at or before `succeededBefore`, newest
   * first. A row from before `succeededAt` existed counts from its last write, which is never earlier.
   */
  async findSettledByUser(
    userId: string,
    input: { riskLevel: string; succeededBefore: Date; limit: number }
  ): Promise<PaymentAttempt[]> {
    const rows = await PaymentAttemptModel.find({
      userId,
      outcome: 'succeeded',
      riskLevel: input.riskLevel,
      $or: [
        { succeededAt: { $lte: input.succeededBefore } },
        { succeededAt: { $exists: false }, updatedAt: { $lte: input.succeededBefore } },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(input.limit)
      .lean()
      .exec();
    return rows.map(toAttempt);
  }

  /** Which of `userIds` made a payment that succeeded and that Radar rated elevated or higher, within the retention. */
  async findUsersWithRiskyPayment(userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const found = await PaymentAttemptModel.distinct('userId', {
      userId: { $in: [...userIds] },
      outcome: 'succeeded',
      riskLevel: { $in: FLAGGED_RISK_LEVELS },
    }).maxTimeMS(2000);
    return new Set(found.map(String));
  }

  /** Distinct accounts that have used this card, successfully or not. Null when the scan is truncated. */
  async countAccountsForCard(cardFingerprint: string): Promise<number | null> {
    const userIds = await this.listAccountsForCard(cardFingerprint);
    return userIds?.length ?? null;
  }

  /** The distinct accounts that have used this card. Null when the scan is truncated. */
  async listAccountsForCard(cardFingerprint: string): Promise<string[] | null> {
    const userIds = await PaymentAttemptModel.distinct('userId', { cardFingerprints: cardFingerprint }).maxTimeMS(2000);
    return userIds.length > MAX_COUNTED_ROWS ? null : userIds.map(String);
  }

  /** Distinct cards tried by this account, and from this network, since `since`. Null = unknown. */
  async countRecentCards(input: {
    userId: string;
    ipHash: string | null;
    since: Date;
  }): Promise<{ userCards: number | null; networkCards: number | null }> {
    const count = async (filter: Record<string, unknown>): Promise<number | null> => {
      const rows = await PaymentAttemptModel.find({ ...filter, createdAt: { $gte: input.since } })
        .select({ cardFingerprints: 1, _id: 0 })
        .limit(MAX_COUNTED_ROWS + 1)
        .maxTimeMS(2000)
        .lean();
      if (rows.length > MAX_COUNTED_ROWS) return null;
      return new Set(rows.flatMap(row => row.cardFingerprints ?? [])).size;
    };
    const [userCards, networkCards] = await Promise.all([
      count({ userId: input.userId }),
      input.ipHash ? count({ ipHash: input.ipHash }) : null,
    ]);
    return { userCards, networkCards };
  }

  /** Radar-blocked attempts by this account, and from this network, since `since`. Null = unknown. */
  async countRadarBlocked(input: {
    userId: string;
    ipHash: string | null;
    since: Date;
  }): Promise<{ account: number; network: number | null }> {
    const count = (filter: Record<string, unknown>) =>
      PaymentAttemptModel.countDocuments({ ...filter, radarBlocked: true, createdAt: { $gte: input.since } }).maxTimeMS(
        2000
      );
    const [account, network] = await Promise.all([
      count({ userId: input.userId }),
      input.ipHash ? count({ ipHash: input.ipHash }) : null,
    ]);
    return { account, network };
  }

  async summarizeWindow(since: Date): Promise<PaymentAttemptWindowSummary> {
    const countIf = (condition: unknown) => ({ $sum: { $cond: [condition, 1, 0] } });
    const [row] = await PaymentAttemptModel.aggregate<PaymentAttemptWindowSummary>([
      // A recordCheckoutStart row is visit-only; its real attempt arrives later under the payment intent id.
      { $match: { createdAt: { $gte: since }, paymentIntentId: { $not: /^cs_/ } } },
      {
        $group: {
          _id: null,
          attempts: { $sum: 1 },
          succeeded: countIf({ $eq: ['$outcome', 'succeeded'] }),
          failed: countIf({ $eq: ['$outcome', 'failed'] }),
          radarBlocked: countIf({ $eq: ['$radarBlocked', true] }),
          elevatedRisk: countIf({ $in: ['$riskLevel', FLAGGED_RISK_LEVELS] }),
          hostingNetwork: countIf({ $eq: ['$hostingNetwork', true] }),
          cards: { $addToSet: { $ifNull: ['$cardFingerprints', []] } },
        },
      },
      {
        $project: {
          _id: 0,
          attempts: 1,
          succeeded: 1,
          failed: 1,
          radarBlocked: 1,
          elevatedRisk: 1,
          hostingNetwork: 1,
          distinctCards: {
            $size: { $reduce: { input: '$cards', initialValue: [], in: { $setUnion: ['$$value', '$$this'] } } },
          },
        },
      },
    ]).option({ maxTimeMS: 5000 });
    return (
      row ?? {
        attempts: 0,
        succeeded: 0,
        failed: 0,
        radarBlocked: 0,
        elevatedRisk: 0,
        hostingNetwork: 0,
        distinctCards: 0,
      }
    );
  }

  /** The cards and payment networks this account has used, for linking it to other accounts. */
  async linkKeysForUser(userId: string): Promise<{ cardFingerprints: string[]; ipHashes: string[] }> {
    const rows = await PaymentAttemptModel.find({ userId })
      .select({ cardFingerprints: 1, ipHash: 1, _id: 0 })
      .limit(MAX_COUNTED_ROWS)
      .maxTimeMS(2000)
      .lean();
    return {
      cardFingerprints: [...new Set(rows.flatMap(row => row.cardFingerprints ?? []))],
      ipHashes: [...new Set(rows.map(row => row.ipHash).filter((hash): hash is string => Boolean(hash)))],
    };
  }

  /** Other accounts that used any of these cards, or paid from any of these networks. Capped at `limit` each. */
  async findLinkedUserIds(input: {
    userId: string;
    cardFingerprints: string[];
    ipHashes: string[];
    limit: number;
  }): Promise<{ byCard: string[]; byNetwork: string[] }> {
    const others = async (filter: Record<string, unknown>): Promise<string[]> => {
      const userIds: string[] = await PaymentAttemptModel.distinct('userId', {
        ...filter,
        userId: { $ne: input.userId },
      }).maxTimeMS(2000);
      return userIds.slice(0, input.limit);
    };
    const [byCard, byNetwork] = await Promise.all([
      input.cardFingerprints.length > 0 ? others({ cardFingerprints: { $in: input.cardFingerprints } }) : [],
      input.ipHashes.length > 0 ? others({ ipHash: { $in: input.ipHashes } }) : [],
    ]);
    return { byCard, byNetwork };
  }
}

export const paymentAttemptRepository = new PaymentAttemptRepository();

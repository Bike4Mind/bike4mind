import '../../registerMongoosePlugins';
import mongoose, { Document, Model, model, Schema, Types } from 'mongoose';
import {
  PAYMENT_REVIEW_SUBJECTS,
  type PaymentReviewItem,
  type PaymentReviewState,
  type PaymentReviewSubject,
} from '@bike4mind/common';

/**
 * One Stripe Radar review, keyed by its Stripe id (contract in b4m-core/common/src/schemas/paymentReview.ts).
 * `closedAt` is the state: null means open. Only recordClosed sets it and nothing clears it, so a
 * redelivered or late open never reopens a review.
 */
export interface IPaymentReviewDocument extends Document {
  stripeReviewId: string;
  chargeId: string | null;
  paymentIntentId: string | null;
  amount: number;
  currency: string;
  riskLevel: string | null;
  riskScore: number | null;
  openedReason: string;
  subject: PaymentReviewSubject;
  subjectId: string | null;
  openedAt: Date;
  closedAt: Date | null;
  closedReason: string | null;
  livemode: boolean;
  remindedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export const PaymentReviewSchema: Schema<IPaymentReviewDocument> = new Schema<IPaymentReviewDocument>(
  {
    stripeReviewId: { type: String, required: true, unique: true },
    chargeId: { type: String, default: null },
    paymentIntentId: { type: String, default: null },
    amount: { type: Number, required: true },
    currency: { type: String, required: true },
    riskLevel: { type: String, default: null },
    riskScore: { type: Number, default: null },
    openedReason: { type: String, required: true },
    subject: { type: String, enum: PAYMENT_REVIEW_SUBJECTS, required: true },
    subjectId: { type: String, default: null },
    openedAt: { type: Date, required: true },
    closedAt: { type: Date, default: null },
    closedReason: { type: String, default: null },
    livemode: { type: Boolean, required: true },
    remindedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false, collection: 'PaymentReview' }
);

PaymentReviewSchema.index({ closedAt: 1, openedAt: 1 });

export const PaymentReviewModel: Model<IPaymentReviewDocument> =
  (mongoose.models.PaymentReview as unknown as Model<IPaymentReviewDocument>) ??
  model<IPaymentReviewDocument>('PaymentReview', PaymentReviewSchema);

/** The review as Stripe describes it, plus whose payment it was. */
export type PaymentReviewFacts = Omit<PaymentReviewItem, 'id' | 'closedAt' | 'closedReason' | 'remindedAt'>;

export type PaymentReviewClose = { closedAt: Date; closedReason: string | null };

type LeanPaymentReview = Omit<IPaymentReviewDocument, keyof Document> & { _id: Types.ObjectId };

const toItem = (doc: LeanPaymentReview): PaymentReviewItem => ({
  id: doc._id.toString(),
  stripeReviewId: doc.stripeReviewId,
  chargeId: doc.chargeId ?? null,
  paymentIntentId: doc.paymentIntentId ?? null,
  amount: doc.amount,
  currency: doc.currency,
  riskLevel: doc.riskLevel ?? null,
  riskScore: doc.riskScore ?? null,
  openedReason: doc.openedReason,
  subject: doc.subject,
  subjectId: doc.subjectId ?? null,
  openedAt: doc.openedAt,
  closedAt: doc.closedAt ?? null,
  closedReason: doc.closedReason ?? null,
  livemode: doc.livemode,
  remindedAt: doc.remindedAt ?? null,
});

const OPEN: mongoose.QueryFilter<IPaymentReviewDocument> = { closedAt: null };

const isDuplicateKeyError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;

/**
 * Inserts the review unless it is already stored. Two first deliveries can race on the unique
 * stripeReviewId; the loser's insert fails on the row the winner wrote, which is the outcome it wanted.
 */
async function insertIfMissing(facts: PaymentReviewFacts): Promise<boolean> {
  try {
    const result = await PaymentReviewModel.updateOne(
      { stripeReviewId: facts.stripeReviewId },
      { $setOnInsert: { ...facts, closedAt: null, closedReason: null, remindedAt: null } },
      { upsert: true, runValidators: true }
    );
    return result.upsertedCount > 0;
  } catch (error) {
    if (isDuplicateKeyError(error)) return false;
    throw error;
  }
}

class PaymentReviewRepository {
  /** Records a new review; true when it was missing. An existing record, open or closed, is left as it is. */
  async recordOpened(facts: PaymentReviewFacts): Promise<boolean> {
    return insertIfMissing(facts);
  }

  /** Records a close, creating the record when its open was never seen. The first close wins. */
  async recordClosed(facts: PaymentReviewFacts, close: PaymentReviewClose): Promise<boolean> {
    await insertIfMissing(facts);
    return this.closeStored(facts.stripeReviewId, close);
  }

  /** Closes a stored open review; false when it is missing or already closed. */
  async closeStored(stripeReviewId: string, { closedAt, closedReason }: PaymentReviewClose): Promise<boolean> {
    const result = await PaymentReviewModel.updateOne(
      { stripeReviewId, ...OPEN },
      { $set: { closedAt, closedReason } },
      { runValidators: true }
    );
    return result.modifiedCount > 0;
  }

  async countOpen(options: { limit?: number } = {}): Promise<number> {
    return PaymentReviewModel.countDocuments(OPEN, { limit: options.limit }).exec();
  }

  /** Every stored open review's Stripe id. */
  async listOpenStripeIds(): Promise<string[]> {
    const docs = await PaymentReviewModel.find(OPEN).select('stripeReviewId').lean<LeanPaymentReview[]>();
    return docs.map(doc => doc.stripeReviewId);
  }

  /** Which of these Stripe ids are already stored, open or closed. */
  async findStoredStripeIds(stripeReviewIds: string[]): Promise<Set<string>> {
    const docs = await PaymentReviewModel.find({ stripeReviewId: { $in: stripeReviewIds } })
      .select('stripeReviewId')
      .lean<LeanPaymentReview[]>();
    return new Set(docs.map(doc => doc.stripeReviewId));
  }

  /**
   * Marks every open, never-reminded review opened before `openedBefore` as reminded and returns how
   * many this call marked. Each document is claimed by exactly one caller, so claiming before the post
   * is what keeps overlapping runs from reminding twice.
   */
  async claimReminders(input: { openedBefore: Date; remindedAt: Date }): Promise<number> {
    const result = await PaymentReviewModel.updateMany(
      { ...OPEN, remindedAt: null, openedAt: { $lt: input.openedBefore } },
      { $set: { remindedAt: input.remindedAt } },
      { runValidators: true }
    );
    return result.modifiedCount;
  }

  /** Undoes a claim whose message was never sent. */
  async releaseReminders(remindedAt: Date): Promise<void> {
    await PaymentReviewModel.updateMany({ remindedAt }, { $set: { remindedAt: null } }, { runValidators: true });
  }

  /**
   * Oldest first. Past `limit`, open reviews keep the oldest, which have waited longest, and any other
   * list keeps the newest. `truncated` is true when more than `limit` match.
   */
  async list(query: {
    state?: PaymentReviewState;
    limit: number;
  }): Promise<{ data: PaymentReviewItem[]; truncated: boolean }> {
    const filter = query.state === 'open' ? OPEN : query.state === 'closed' ? { closedAt: { $ne: null } } : {};
    const direction = query.state === 'open' ? 1 : -1;
    const docs = await PaymentReviewModel.find(filter)
      .sort({ openedAt: direction, _id: direction })
      .limit(query.limit + 1)
      .lean<LeanPaymentReview[]>();
    const items = docs.slice(0, query.limit).map(toItem);
    return { data: direction === 1 ? items : items.reverse(), truncated: docs.length > query.limit };
  }
}

export const paymentReviewRepository = new PaymentReviewRepository();

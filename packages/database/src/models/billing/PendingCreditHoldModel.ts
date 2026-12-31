import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import { CreditHolderType, type CreditHoldRecord } from '@bike4mind/common';

/** featureLabel of a chat turn's hold (packages/server-utils/src/billing/chatCreditHolds.ts). */
export const CHAT_CREDIT_HOLD_LABEL = 'chat turn';

/**
 * A request's reserved credits. Refund and sweep delete pending rows in the same transaction as the
 * balance increment. Settlement instead commits a receipt together with its refund, member usage and
 * ledger. A lost commit acknowledgement can then be reconciled without charging or refunding twice.
 * A chat turn's settlement commits only its balance move with the receipt; its ledger rows follow.
 *
 * expiresAt is never a TTL index. Only settledAt expires: those rows describe completed money movement.
 */
/** The completion run budget a hold also claimed (CompletionRunModel claimBudget). */
export type PendingCreditHoldRunClaim = { runId: string; credits: number };

export type PendingCreditHold = CreditHoldRecord & {
  id: string;
  /** Released together with the hold: by settlement, refund or the expired-hold sweep. */
  runClaim?: PendingCreditHoldRunClaim;
  /**
   * Names the one piece of work the hold pays for (an image generation's id), so a redelivered queue
   * message finds the hold its first delivery took instead of taking another. Cleared on settlement.
   */
  holdKey?: string;
  featureLabel: string;
  expiresAt: Date;
  settledAt?: Date;
  settledCredits?: number;
};

type PendingCreditHoldDocument = Omit<PendingCreditHold, 'id'> & { _id: mongoose.Types.ObjectId };

const PendingCreditHoldSchema = new Schema<PendingCreditHoldDocument>(
  {
    ownerId: { type: String, required: true },
    ownerType: {
      type: String,
      required: true,
      enum: [CreditHolderType.User, CreditHolderType.Organization],
    },
    userId: { type: String, required: true },
    organizationId: { type: String, default: null },
    reservedCredits: { type: Number, required: true },
    balanceAfterHold: { type: Number, required: true },
    featureLabel: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    settledAt: { type: Date },
    settledCredits: { type: Number },
    runClaim: {
      type: new Schema<PendingCreditHoldRunClaim>(
        { runId: { type: String, required: true }, credits: { type: Number, required: true } },
        { _id: false }
      ),
      required: false,
    },
    holdKey: { type: String },
  },
  { timestamps: true }
);

PendingCreditHoldSchema.index({ expiresAt: 1 });
// Serves findOutstandingForUser (the new-account spend cap). Built by the
// 20260921236900_ensure-pending-credit-hold-user-index migration.
PendingCreditHoldSchema.index({ userId: 1, createdAt: -1 });
// Serves the admin billing overview's outstanding holds per owner (an organization has no userId to
// filter on). Built by the 20260921239997_ensure-pending-credit-hold-owner-index migration.
PendingCreditHoldSchema.index({ ownerId: 1, ownerType: 1, settledAt: 1 });
// One outstanding hold per key; rows without a key are not indexed. Built by the
// 20261123163611_ensure-pending-credit-hold-key-index migration.
PendingCreditHoldSchema.index(
  { holdKey: 1 },
  { unique: true, partialFilterExpression: { holdKey: { $exists: true } } }
);
// Only completed settlements have this field: TTL never deletes an outstanding hold.
PendingCreditHoldSchema.index({ settledAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

type PendingCreditHoldModel = Model<PendingCreditHoldDocument>;

const toPendingCreditHold = (doc: PendingCreditHoldDocument): PendingCreditHold => ({
  id: doc._id.toString(),
  ownerId: doc.ownerId,
  ownerType: doc.ownerType,
  userId: doc.userId,
  organizationId: doc.organizationId ?? null,
  reservedCredits: doc.reservedCredits,
  balanceAfterHold: doc.balanceAfterHold,
  featureLabel: doc.featureLabel,
  expiresAt: doc.expiresAt,
  ...(doc.runClaim ? { runClaim: { runId: doc.runClaim.runId, credits: doc.runClaim.credits } } : {}),
  ...(doc.holdKey ? { holdKey: doc.holdKey } : {}),
  ...(doc.settledAt ? { settledAt: doc.settledAt, settledCredits: doc.settledCredits } : {}),
});

export class PendingCreditHoldRepository {
  constructor(private readonly model: PendingCreditHoldModel) {}

  async record(
    hold: CreditHoldRecord,
    featureLabel: string,
    expiresAt: Date,
    runClaim?: PendingCreditHoldRunClaim,
    holdKey?: string,
    /** Fixed by a caller that must find the row again even when the reply to this write is lost. */
    id?: string
  ): Promise<PendingCreditHold> {
    const doc = await this.model.create({
      ...hold,
      featureLabel,
      expiresAt,
      ...(runClaim && { runClaim }),
      ...(holdKey && { holdKey }),
      ...(id && { _id: id }),
    });
    return toPendingCreditHold(doc.toObject());
  }

  /**
   * Must share a transaction with settlement's balance, member usage and ledger writes. Chat turns share it
   * with the balance move only, and mark alone to keep a hold as the charge (chatCreditHolds.ts).
   */
  async markSettled(id: string, settledCredits: number): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, settledAt: { $exists: false } },
      { $set: { settledAt: new Date(), settledCredits }, $unset: { holdKey: 1 } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /**
   * markSettled that also resolves to the hold as stored, or null once it has settled or been released.
   * Its `runClaim` counts every committed top-up, even one whose acknowledgement the caller never saw.
   */
  async markSettledAndRead(id: string, settledCredits: number): Promise<PendingCreditHold | null> {
    const doc = await this.model
      .findOneAndUpdate(
        { _id: id, settledAt: { $exists: false } },
        { $set: { settledAt: new Date(), settledCredits }, $unset: { holdKey: 1 } },
        { returnDocument: 'after', runValidators: true }
      )
      .lean<PendingCreditHoldDocument>();
    return doc ? toPendingCreditHold(doc) : null;
  }

  /** Grows an outstanding hold's run claim; false once the hold has settled or been released. */
  async addRunClaimCredits(id: string, credits: number): Promise<boolean> {
    const result = await this.model.updateOne(
      { _id: id, settledAt: { $exists: false }, runClaim: { $exists: true } },
      { $inc: { 'runClaim.credits': credits } },
      { runValidators: true }
    );
    return result.modifiedCount === 1;
  }

  /** The unsettled hold taken under `holdKey`, if any. */
  async findOutstandingByKey(holdKey: string): Promise<PendingCreditHold | null> {
    const doc = await this.model.findOne({ holdKey, settledAt: { $exists: false } }).lean<PendingCreditHoldDocument>();
    return doc ? toPendingCreditHold(doc) : null;
  }

  /** Reconciles a committed settlement whose transaction acknowledgement was lost. */
  async findSettlement(id: string): Promise<number | null> {
    const doc = await this.model.findById(id).lean<PendingCreditHoldDocument>();
    return doc?.settledAt ? (doc.settledCredits ?? null) : null;
  }

  /** Atomically takes ownership of the hold; null means another caller already claimed it. */
  async claim(id: string): Promise<PendingCreditHold | null> {
    const doc = await this.model
      .findOneAndDelete({ _id: id, settledAt: { $exists: false } })
      .lean<PendingCreditHoldDocument>();
    return doc ? toPendingCreditHold(doc) : null;
  }

  /** Like claim, but only while the hold is still expired at `now`. */
  async claimExpired(id: string, now: Date): Promise<PendingCreditHold | null> {
    const doc = await this.model
      .findOneAndDelete({ _id: id, expiresAt: { $lte: now }, settledAt: { $exists: false } })
      .lean<PendingCreditHoldDocument>();
    return doc ? toPendingCreditHold(doc) : null;
  }

  /**
   * The user's own (not org-billed) holds created since `since` that have not settled yet. Chat turns are
   * left out: the new-account spend cap counts a turn once it settles, and a turn's own hold must not
   * count against the paid tools it runs.
   */
  async findOutstandingForUser(userId: string, since: Date): Promise<Array<{ at: Date; credits: number }>> {
    const docs = await this.model
      .find({
        userId,
        ownerType: CreditHolderType.User,
        featureLabel: { $ne: CHAT_CREDIT_HOLD_LABEL },
        createdAt: { $gte: since },
        settledAt: { $exists: false },
      })
      .select({ reservedCredits: 1, createdAt: 1 })
      .lean<Array<{ reservedCredits: number; createdAt: Date }>>();
    return docs.map(doc => ({ at: doc.createdAt, credits: doc.reservedCredits }));
  }

  /**
   * Credits of the user's own (not org-billed) `featureLabel` holds created since `since` that are neither
   * settled nor expired at `now`. Served by the { userId, createdAt } index.
   */
  async sumOutstandingForUser(userId: string, featureLabel: string, since: Date, now: Date): Promise<number> {
    const [result] = await this.model.aggregate<{ total: number }>([
      {
        $match: {
          userId,
          ownerType: CreditHolderType.User,
          createdAt: { $gte: since },
          featureLabel,
          settledAt: { $exists: false },
          expiresAt: { $gt: now },
        },
      },
      { $group: { _id: null, total: { $sum: '$reservedCredits' } } },
    ]);
    return result?.total ?? 0;
  }

  /** Oldest first, so a backlog drains in expiry order over successive sweeps. */
  async findExpired(now: Date, limit: number): Promise<PendingCreditHold[]> {
    const docs = await this.model
      .find({ expiresAt: { $lte: now }, settledAt: { $exists: false } })
      .sort({ expiresAt: 1 })
      .limit(limit)
      .lean<PendingCreditHoldDocument[]>();
    return docs.map(toPendingCreditHold);
  }
}

export const PendingCreditHoldModel =
  (mongoose.models['PendingCreditHold'] as unknown as PendingCreditHoldModel) ??
  model<PendingCreditHoldDocument>('PendingCreditHold', PendingCreditHoldSchema);
export const pendingCreditHoldRepository = new PendingCreditHoldRepository(PendingCreditHoldModel);

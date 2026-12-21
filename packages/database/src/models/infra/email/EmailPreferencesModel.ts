import '../../../registerMongoosePlugins';
import mongoose, { Model, model, Schema } from 'mongoose';
import {
  ClearGlobalUnsubscribeResult,
  ResubscribeLink,
  ResubscribeResult,
  IEmailPreferencesDocument,
  IEmailPreferencesRepository,
  EmailCategory,
  EmailSuppressionReason,
} from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { randomUUID } from 'crypto';

export interface IEmailPreferencesModel extends Model<IEmailPreferencesDocument> {}

const EmailPreferencesSchema = new Schema<IEmailPreferencesDocument, IEmailPreferencesModel>(
  {
    userId: { type: String, sparse: true },
    subscriberId: { type: String, sparse: true },
    email: { type: String, required: true, unique: true },
    unsubscribedCategories: [
      {
        type: String,
        enum: Object.values(EmailCategory),
      },
    ],
    globalUnsubscribe: { type: Boolean, default: false },
    unsubscribeToken: { type: String, required: true, unique: true },
    unsubscribedAt: { type: Date },
    unsubscribedViaAttemptId: { type: String },
    suppressedAt: { type: Date },
    suppressionReason: { type: String, enum: ['bounce', 'complaint'] satisfies EmailSuppressionReason[] },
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

// Indexes (email and unsubscribeToken unique indexes are defined inline in the schema)
// userId and subscriberId sparse indexes are also defined inline

/** Records when, and through which email link (if any), the latest unsubscribe was made. */
const unsubscribeStamp = (viaAttemptId: string | undefined) =>
  viaAttemptId
    ? { $set: { unsubscribedAt: new Date(), unsubscribedViaAttemptId: viaAttemptId } }
    : { $set: { unsubscribedAt: new Date() }, $unset: { unsubscribedViaAttemptId: 1 } };

/**
 * Filter clause letting an email link re-subscribe only when its email is newer than the latest unsubscribe, or that
 * same link made it. It sits in the update filter, so an unsubscribe landing just before the write still wins.
 * Mirrors canLinkResubscribe in b4m-core/common/src/utils/emailResubscribeLink.ts (must stay in sync).
 */
const linkMayResubscribe = (link: ResubscribeLink | undefined) =>
  link
    ? {
        $or: [
          { unsubscribedAt: { $exists: false } },
          { unsubscribedAt: { $lt: link.sentAt } },
          { unsubscribedViaAttemptId: link.attemptId },
        ],
      }
    : {};

export class EmailPreferencesRepository
  extends BaseRepository<IEmailPreferencesDocument>
  implements IEmailPreferencesRepository
{
  constructor(model: IEmailPreferencesModel) {
    super(model);
  }

  async findByEmail(email: string): Promise<IEmailPreferencesDocument | null> {
    const result = await this.model.findOne({ email: email.toLowerCase() });
    return result?.toJSON() ?? null;
  }

  async findByUnsubscribeToken(token: string): Promise<IEmailPreferencesDocument | null> {
    const result = await this.model.findOne({ unsubscribeToken: token });
    return result?.toJSON() ?? null;
  }

  async findOrCreate(email: string, userId?: string, subscriberId?: string): Promise<IEmailPreferencesDocument> {
    const normalizedEmail = email.toLowerCase();
    let prefs = await this.model.findOne({ email: normalizedEmail });

    if (!prefs) {
      prefs = await this.model.create({
        email: normalizedEmail,
        userId,
        subscriberId,
        unsubscribedCategories: [],
        globalUnsubscribe: false,
        unsubscribeToken: randomUUID(),
      });
    } else if ((userId && !prefs.userId) || (subscriberId && !prefs.subscriberId)) {
      // Update with user/subscriber ID if not already set
      const updates: Record<string, string> = {};
      if (userId && !prefs.userId) updates.userId = userId;
      if (subscriberId && !prefs.subscriberId) updates.subscriberId = subscriberId;
      prefs = await this.model.findByIdAndUpdate(prefs._id, updates, { returnDocument: 'after', runValidators: true });
    }

    return prefs!.toJSON();
  }

  async findGloballyUnsubscribedEmails(emails: string[]): Promise<string[]> {
    if (emails.length === 0) return [];
    const rows = await this.model
      .find({ email: { $in: [...new Set(emails.map(email => email.toLowerCase()))] }, globalUnsubscribe: true })
      .select('email')
      .lean();
    return rows.map(row => String(row.email));
  }

  async unsubscribeFromCategory(email: string, category: EmailCategory, viaAttemptId?: string): Promise<void> {
    const stamp = unsubscribeStamp(viaAttemptId);
    await this.model.findOneAndUpdate(
      { email: email.toLowerCase() },
      {
        ...stamp,
        $addToSet: { unsubscribedCategories: category },
        // Upserts skip validators, and unsubscribeToken is unique and not sparse: a missing one collides.
        $setOnInsert: { unsubscribeToken: randomUUID() },
      },
      { upsert: true, setDefaultsOnInsert: true, runValidators: true }
    );
  }

  async globalUnsubscribe(email: string, viaAttemptId?: string): Promise<void> {
    const normalizedEmail = email.toLowerCase();
    const stamp = unsubscribeStamp(viaAttemptId);
    await this.model.findOneAndUpdate(
      { email: normalizedEmail },
      { ...stamp, $set: { ...stamp.$set, globalUnsubscribe: true } },
      {
        upsert: true,
        setDefaultsOnInsert: true,
        runValidators: true,
      }
    );

    // Ensure token exists for upserted documents
    await this.model.findOneAndUpdate(
      { email: normalizedEmail, unsubscribeToken: { $exists: false } },
      { $set: { unsubscribeToken: randomUUID() } },
      { runValidators: true }
    );
  }

  /**
   * Suppression rides on globalUnsubscribe, so it takes effect where the audience is resolved (the
   * campaign orchestrator, the audience preview and recipient lists); attempts already queued are
   * not re-checked. suppressedAt/suppressionReason record why; the first reason is kept, and a
   * reader's own unsubscribedAt is never overwritten.
   */
  async suppress(email: string, reason: EmailSuppressionReason, at: Date): Promise<void> {
    const normalizedEmail = email.toLowerCase();
    await this.model.updateOne(
      { email: normalizedEmail },
      {
        $set: { globalUnsubscribe: true },
        $setOnInsert: { unsubscribedCategories: [], unsubscribeToken: randomUUID() },
      },
      { upsert: true, runValidators: true }
    );
    await this.model.updateOne(
      { email: normalizedEmail, suppressedAt: { $exists: false } },
      { $set: { suppressedAt: at, suppressionReason: reason } },
      { runValidators: true }
    );
    await this.model.updateOne(
      { email: normalizedEmail, unsubscribedAt: { $exists: false } },
      { $set: { unsubscribedAt: at } },
      { runValidators: true }
    );
  }

  async resubscribeToCategory(
    email: string,
    category: EmailCategory,
    link?: ResubscribeLink
  ): Promise<ResubscribeResult> {
    const normalizedEmail = email.toLowerCase();
    const result = await this.model.updateOne(
      { email: normalizedEmail, ...linkMayResubscribe(link) },
      { $pull: { unsubscribedCategories: category } },
      { runValidators: true }
    );
    if (result.matchedCount > 0 || !link) return { ok: true };
    // No row means nothing to undo; a row the filter skipped has a later unsubscribe this link did not make.
    return (await this.model.exists({ email: normalizedEmail })) ? { ok: false, reason: 'stale_link' } : { ok: true };
  }

  async clearGlobalUnsubscribe(email: string, link?: ResubscribeLink): Promise<ClearGlobalUnsubscribeResult> {
    const normalizedEmail = email.toLowerCase();
    // The suppressedAt and link guards are in the filter, so a suppression or unsubscribe that lands between read
    // and write still wins.
    const result = await this.model.updateOne(
      { email: normalizedEmail, suppressedAt: { $exists: false }, ...linkMayResubscribe(link) },
      { $set: { globalUnsubscribe: false } },
      { runValidators: true }
    );
    if (result.matchedCount > 0) return { ok: true };
    const row = await this.model.findOne({ email: normalizedEmail }).select('suppressedAt').lean();
    if (!row) return { ok: true };
    if (row.suppressedAt) return { ok: false, reason: 'suppressed' };
    return link ? { ok: false, reason: 'stale_link' } : { ok: true };
  }
}

export const EmailPreferences =
  (mongoose.models.EmailPreferences as unknown as IEmailPreferencesModel) ??
  model<IEmailPreferencesDocument, IEmailPreferencesModel>('EmailPreferences', EmailPreferencesSchema);

export const emailPreferencesRepository = new EmailPreferencesRepository(EmailPreferences);

export default EmailPreferences;

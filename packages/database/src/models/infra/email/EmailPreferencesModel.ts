import '../../../registerMongoosePlugins';
import mongoose, { HydratedDocument, Model, model, Schema, UpdateQuery } from 'mongoose';
import {
  ConflictError,
  IEmailPreferencesDocument,
  IEmailPreferencesRepository,
  EmailCategory,
  UserEditableEmailCategory,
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
      prefs = await this.model.findByIdAndUpdate(prefs._id, updates, { returnDocument: 'after' });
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

  async unsubscribeFromCategory(email: string, category: EmailCategory): Promise<void> {
    await this.model.findOneAndUpdate(
      { email: email.toLowerCase() },
      {
        $addToSet: { unsubscribedCategories: category },
        $set: { unsubscribedAt: new Date() },
      },
      { upsert: true, setDefaultsOnInsert: true }
    );
  }

  async setCategorySubscribed(
    email: string,
    userId: string,
    category: UserEditableEmailCategory,
    subscribed: boolean
  ): Promise<IEmailPreferencesDocument> {
    return this.upsertForUser(
      email,
      userId,
      subscribed
        ? { $pull: { unsubscribedCategories: category } }
        : { $addToSet: { unsubscribedCategories: category }, $set: { unsubscribedAt: new Date() } }
    );
  }

  async setGlobalUnsubscribe(email: string, userId: string, unsubscribed: boolean): Promise<IEmailPreferencesDocument> {
    if (unsubscribed) {
      return this.upsertForUser(email, userId, { $set: { globalUnsubscribe: true, unsubscribedAt: new Date() } });
    }
    // A bounce/complaint suppression (suppressedAt) rides on globalUnsubscribe and only the delivery
    // pipeline may lift it. It is not a declared path, so strict mode forbids it in an upsert filter.
    const normalizedEmail = email.toLowerCase();
    const existing = await this.model
      .findOne({ email: normalizedEmail })
      .select('suppressedAt')
      .lean<{ suppressedAt?: Date }>();
    if (!existing) {
      // Insert-only: a row that appeared meanwhile (possibly suppressed) is returned as it is.
      return this.upsertForUser(email, userId, {});
    }
    if (existing.suppressedAt) throw suppressedConflict();
    const updated = await this.model.findOneAndUpdate(
      { email: normalizedEmail, suppressedAt: { $exists: false } },
      { $set: { globalUnsubscribe: false } },
      { returnDocument: 'after', runValidators: true }
    );
    if (!updated) throw suppressedConflict();
    return this.backfillUserId(updated, normalizedEmail, userId);
  }

  // One atomic upsert so two first-time toggles cannot race into a duplicate-email insert.
  private async upsertForUser(
    email: string,
    userId: string,
    update: UpdateQuery<IEmailPreferencesDocument>
  ): Promise<IEmailPreferencesDocument> {
    const normalizedEmail = email.toLowerCase();
    const prefs = await this.model.findOneAndUpdate(
      { email: normalizedEmail },
      { ...update, $setOnInsert: { unsubscribeToken: randomUUID(), userId } },
      { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true }
    );
    return this.backfillUserId(prefs!, normalizedEmail, userId);
  }

  private async backfillUserId(
    prefs: HydratedDocument<IEmailPreferencesDocument>,
    normalizedEmail: string,
    userId: string
  ): Promise<IEmailPreferencesDocument> {
    if (prefs.userId) return prefs.toJSON();
    const updated = await this.model.findOneAndUpdate(
      { email: normalizedEmail, userId: { $exists: false } },
      { $set: { userId } },
      { returnDocument: 'after', runValidators: true }
    );
    return (updated ?? prefs).toJSON();
  }

  async globalUnsubscribe(email: string): Promise<void> {
    const normalizedEmail = email.toLowerCase();
    await this.model.findOneAndUpdate(
      { email: normalizedEmail },
      {
        $set: {
          globalUnsubscribe: true,
          unsubscribedAt: new Date(),
        },
      },
      {
        upsert: true,
        setDefaultsOnInsert: true,
      }
    );

    // Ensure token exists for upserted documents
    await this.model.findOneAndUpdate(
      { email: normalizedEmail, unsubscribeToken: { $exists: false } },
      { $set: { unsubscribeToken: randomUUID() } }
    );
  }
}

const suppressedConflict = () =>
  new ConflictError('Email to this address is suppressed after a bounce or complaint; contact support to restore it');

export const EmailPreferences =
  (mongoose.models.EmailPreferences as unknown as IEmailPreferencesModel) ??
  model<IEmailPreferencesDocument, IEmailPreferencesModel>('EmailPreferences', EmailPreferencesSchema);

export const emailPreferencesRepository = new EmailPreferencesRepository(EmailPreferences);

export default EmailPreferences;

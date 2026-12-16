import '../../../registerMongoosePlugins';
import mongoose, { Model, model, Schema } from 'mongoose';
import { IEmailPreferencesDocument, IEmailPreferencesRepository, EmailCategory } from '@bike4mind/common';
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

export const EmailPreferences =
  (mongoose.models.EmailPreferences as unknown as IEmailPreferencesModel) ??
  model<IEmailPreferencesDocument, IEmailPreferencesModel>('EmailPreferences', EmailPreferencesSchema);

export const emailPreferencesRepository = new EmailPreferencesRepository(EmailPreferences);

export default EmailPreferences;

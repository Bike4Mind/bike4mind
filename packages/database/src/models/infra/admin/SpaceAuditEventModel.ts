import '../../../registerMongoosePlugins';
import mongoose, { Schema } from 'mongoose';
import { z } from 'zod';
import { ISpaceAuditEvent, ISpaceAuditRepository, SPACE_AUDIT_ACTIONS, SpaceAuditEventInput } from '@bike4mind/common';

export const SPACE_AUDIT_LIST_MAX = 200;

const spaceAuditInputSchema = z
  .object({
    spaceId: z.string().min(1).max(128),
    actorUserId: z.string().min(1).max(128),
    action: z.enum(SPACE_AUDIT_ACTIONS),
    targetUserId: z.string().min(1).max(128).optional(),
    targetLinkId: z.string().min(1).max(128).optional(),
    oldRole: z.enum(['admin', 'member']).optional(),
    newRole: z.enum(['admin', 'member']).optional(),
    metadata: z.record(z.string(), z.union([z.string().max(256), z.number(), z.boolean()])).optional(),
  })
  .strict();

type SpaceAuditEventDoc = Omit<ISpaceAuditEvent, 'id'>;

const schema = new Schema<SpaceAuditEventDoc>(
  {
    spaceId: { type: String, required: true, immutable: true },
    actorUserId: { type: String, required: true, immutable: true },
    action: { type: String, enum: SPACE_AUDIT_ACTIONS, required: true, immutable: true },
    targetUserId: { type: String, immutable: true },
    targetLinkId: { type: String, immutable: true },
    oldRole: { type: String, enum: ['admin', 'member'], immutable: true },
    newRole: { type: String, enum: ['admin', 'member'], immutable: true },
    metadata: { type: Schema.Types.Mixed, immutable: true },
    createdAt: { type: Date, required: true, default: Date.now, immutable: true },
  },
  { versionKey: false, strict: 'throw' }
);

schema.index({ spaceId: 1, createdAt: -1, _id: -1 });
schema.index({ actorUserId: 1, _id: 1 }, { name: 'space_audit_actor_locators' });
schema.index(
  { targetUserId: 1, _id: 1 },
  { name: 'space_audit_target_locators', partialFilterExpression: { targetUserId: { $exists: true } } }
);
schema.pre(
  [
    'updateOne',
    'updateMany',
    'findOneAndUpdate',
    'replaceOne',
    'findOneAndReplace',
    'deleteOne',
    'deleteMany',
    'findOneAndDelete',
  ],
  function () {
    throw new Error('Space audit events are append-only');
  }
);
schema.pre('save', function () {
  if (!this.isNew) throw new Error('Space audit events are append-only');
});

export const SpaceAuditEventModel =
  (mongoose.models.SpaceAuditEvent as mongoose.Model<SpaceAuditEventDoc> | undefined) ??
  mongoose.model<SpaceAuditEventDoc>('SpaceAuditEvent', schema);

export class SpaceAuditRepository implements ISpaceAuditRepository {
  constructor(private readonly model: mongoose.Model<SpaceAuditEventDoc>) {}

  async record(event: SpaceAuditEventInput) {
    const parsed = spaceAuditInputSchema.parse(event);
    await this.model.create({ ...parsed, createdAt: new Date() });
  }

  async listBySpace(spaceId: string, { limit, before }: { limit: number; before?: { createdAt: Date; id: string } }) {
    const capped = Math.min(Math.max(Math.floor(limit), 1), SPACE_AUDIT_LIST_MAX);
    const docs = await this.model
      .find({
        spaceId,
        ...(before
          ? {
              $or: [
                { createdAt: { $lt: before.createdAt } },
                { createdAt: before.createdAt, _id: { $lt: new mongoose.Types.ObjectId(before.id) } },
              ],
            }
          : {}),
      })
      .sort({ createdAt: -1, _id: -1 })
      .limit(capped)
      .lean();
    return docs.map(({ _id, ...rest }) => ({ ...rest, id: String(_id) }) as ISpaceAuditEvent);
  }
}

export const spaceAuditRepository = new SpaceAuditRepository(SpaceAuditEventModel);

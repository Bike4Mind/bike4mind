import '../../registerMongoosePlugins';
import mongoose, { Model, Schema, model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';
import {
  IMongoDocument,
  ISpendAlert,
  ISpendAlertRepository,
  SPEND_ROLLUP_SCOPE_TYPES,
  SPEND_RULE_IDS,
  SpendAlertAutoPause,
  SpendAlertRecord,
  SpendAlertStatus,
} from '@bike4mind/common';

export type ISpendAlertDocument = ISpendAlert & IMongoDocument;

const ACTIVE_STATUSES: SpendAlertStatus[] = ['open', 'acknowledged'];

const SpendAlertSchema = new Schema<ISpendAlertDocument>(
  {
    rule: { type: String, required: true, enum: [...SPEND_RULE_IDS] },
    scopeType: { type: String, required: true, enum: [...SPEND_ROLLUP_SCOPE_TYPES] },
    scopeId: { type: String, required: true },
    openKey: { type: String },
    status: { type: String, required: true, enum: ['open', 'acknowledged', 'resolved'] },
    severity: { type: String, required: true, enum: ['warning', 'critical'] },
    openedAt: { type: Date, required: true },
    peakValue: { type: Number, required: true },
    lastValue: { type: Number, required: true },
    lastNotifiedValue: { type: Number },
    lastNotifiedAt: { type: Date },
    lastNotifiedSeverity: { type: String, enum: ['warning', 'critical'] },
    clearRuns: { type: Number, required: true, default: 0 },
    acknowledgedBy: { type: String },
    acknowledgedAt: { type: Date },
    resolvedAt: { type: Date },
    lastEvaluatedWindowEnd: { type: Date },
    context: { type: Schema.Types.Mixed, required: true, default: {} },
    autoPause: {
      type: new Schema(
        {
          mode: { type: String, required: true, enum: ['shadow', 'enforce'] },
          decidedAt: { type: Date, required: true },
          tier: { type: String, required: true },
          thresholdCredits: { type: Number, required: true },
          valueCredits: { type: Number, required: true },
          freezeId: { type: String },
        },
        { _id: false }
      ),
    },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

// Sparse so resolved incidents (openKey unset) never collide; this is what de-duplicates open incidents.
SpendAlertSchema.index({ openKey: 1 }, { unique: true, sparse: true });
SpendAlertSchema.index({ status: 1, openedAt: -1 });
SpendAlertSchema.index({ scopeType: 1, scopeId: 1, openedAt: -1 });

export type ISpendAlertModel = Model<ISpendAlertDocument>;

export class SpendAlertRepository extends BaseRepository<ISpendAlertDocument> implements ISpendAlertRepository {
  constructor(model: ISpendAlertModel) {
    super(model);
  }

  async findActive(): Promise<SpendAlertRecord[]> {
    const docs = await this.model.find({ status: { $in: ACTIVE_STATUSES } });
    return docs.map(doc => doc.toJSON() as SpendAlertRecord);
  }

  async applyEvaluation(
    { id, ...fields }: Partial<ISpendAlert> & { id: string; lastEvaluatedWindowEnd: Date },
    options: { unset?: (keyof ISpendAlert)[] } = {}
  ): Promise<boolean> {
    const unset = options.unset ?? [];
    const result = await this.model.updateOne(
      {
        _id: id,
        status: { $in: ACTIVE_STATUSES },
        $or: [
          { lastEvaluatedWindowEnd: { $exists: false } },
          { lastEvaluatedWindowEnd: { $lt: fields.lastEvaluatedWindowEnd } },
        ],
      },
      {
        $set: fields,
        ...(unset.length > 0 ? { $unset: Object.fromEntries(unset.map(field => [field, 1])) } : {}),
      }
    );
    return result.matchedCount === 1;
  }

  async recordAutoPause(id: string, autoPause: SpendAlertAutoPause): Promise<boolean> {
    // An enforce decision may replace a shadow one (the mode changed while the incident was open).
    const undecided =
      autoPause.mode === 'enforce'
        ? { 'autoPause.mode': { $ne: 'enforce' as const } }
        : { autoPause: { $exists: false } };
    const result = await this.model.updateOne(
      { _id: id, status: { $in: ACTIVE_STATUSES }, ...undecided },
      { $set: { autoPause } },
      { runValidators: true }
    );
    return result.matchedCount === 1;
  }
}

export const SpendAlert =
  (mongoose.models['SpendAlert'] as unknown as ISpendAlertModel) ??
  model<ISpendAlertDocument>('SpendAlert', SpendAlertSchema);
export const spendAlertRepository = new SpendAlertRepository(SpendAlert);

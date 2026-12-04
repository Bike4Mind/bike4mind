import '../../registerMongoosePlugins';
import mongoose, { Model, model, Schema } from 'mongoose';
import { IPartnerSignupRuleDocument, IPartnerSignupRuleRepository } from '@bike4mind/common';
import { normalizeSignupRuleDomain } from '@bike4mind/common';
import BaseRepository from '@bike4mind/db-core';
import { escapeRegex } from '@bike4mind/utils/escapeRegex';

export interface IPartnerSignupRuleModel extends Model<IPartnerSignupRuleDocument> {}

export class PartnerSignupRuleRepository
  extends BaseRepository<IPartnerSignupRuleDocument>
  implements IPartnerSignupRuleRepository
{
  constructor(model: IPartnerSignupRuleModel) {
    super(model);
  }

  async findByDomain(domain: string) {
    const result = await this.model.findOne({ domain: normalizeSignupRuleDomain(domain) });
    return result?.toJSON() ?? null;
  }

  async findActiveRules() {
    const results = await this.model.find({ enabled: true });
    return results.map(doc => doc.toJSON());
  }

  async listRules(options: { page: number; limit: number; search?: string }) {
    const { page, limit, search } = options;
    const skip = (page - 1) * limit;

    const query = {
      ...(search && {
        $or: [
          { domain: { $regex: escapeRegex(search), $options: 'i' } },
          { label: { $regex: escapeRegex(search), $options: 'i' } },
        ],
      }),
    };

    const [rules, total] = await Promise.all([
      this.model.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit),
      this.model.countDocuments(query),
    ]);

    return {
      data: rules.map(doc => doc.toJSON()),
      meta: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        total,
      },
    };
  }

  /** Newest rules linked to a grant package, at most `limit`, plus whether more exist. */
  async listByGrantPackage(grantPackageId: string, limit: number) {
    const rows = await this.model
      .find({ grantPackageId })
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1);
    return { data: rows.slice(0, limit).map(row => row.toJSON()), truncated: rows.length > limit };
  }

  async countByGrantPackage(ids: string[]) {
    const counts = new Map<string, { domains: number; enabledDomains: number }>();
    if (ids.length === 0) return counts;

    const rows = await this.model.aggregate<{ _id: string; domains: number; enabledDomains: number }>([
      { $match: { grantPackageId: { $in: ids } } },
      {
        $group: {
          _id: '$grantPackageId',
          domains: { $sum: 1 },
          enabledDomains: { $sum: { $cond: [{ $eq: ['$enabled', true] }, 1, 0] } },
        },
      },
    ]);
    for (const row of rows) counts.set(row._id, { domains: row.domains, enabledDomains: row.enabledDomains });
    return counts;
  }
}

export const PartnerSignupRuleSchema = new Schema<IPartnerSignupRuleDocument, IPartnerSignupRuleModel>(
  {
    // `set` normalizes at the model boundary so a direct write (migration, script)
    // is stored the same way the Zod-validated API path stores it - the domain is
    // the lookup key, so a case/whitespace drift would silently miss.
    domain: { type: String, required: true, unique: true, set: normalizeSignupRuleDomain },
    entitlements: { type: [String], default: [] },
    signupCredits: { type: Number, default: 0 },
    grantPackageId: { type: String, default: null },
    // Stored as a plain string id (like createdBy) so toJSON yields a string matching
    // IPartnerSignupRule.organizationId; existence is validated in the admin route, not here.
    organizationId: { type: String, default: null },
    tags: { type: [String], default: [] },
    subscription: {
      type: new Schema(
        { priceId: { type: String, required: true }, durationMonths: { type: Number, required: true } },
        { _id: false }
      ),
      default: null,
    },
    enabled: { type: Boolean, default: true },
    label: { type: String, default: null },
    notes: { type: String, default: null },
    createdBy: { type: String, default: null },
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

// Performance indexes (unique domain is declared on the field as a data constraint).
PartnerSignupRuleSchema.index({ enabled: 1 });
// Backs the org-delete cleanup sweep (updateMany by organizationId) and backfill lookups.
PartnerSignupRuleSchema.index({ organizationId: 1 });
PartnerSignupRuleSchema.index({ grantPackageId: 1 });

export const PartnerSignupRule =
  (mongoose.models.PartnerSignupRule as unknown as IPartnerSignupRuleModel) ??
  model<IPartnerSignupRuleDocument, IPartnerSignupRuleModel>('PartnerSignupRule', PartnerSignupRuleSchema);

export const partnerSignupRuleRepository = new PartnerSignupRuleRepository(PartnerSignupRule);

export default PartnerSignupRule;

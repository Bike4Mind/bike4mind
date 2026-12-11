import '../../registerMongoosePlugins';
import mongoose, { Model, model, Schema } from 'mongoose';
import {
  FEEDBACK_AI_AREAS,
  FEEDBACK_AI_SEVERITIES,
  FEEDBACK_CLIENT_PLATFORMS,
  FEEDBACK_ESCALATION_DEFAULT_HOURS,
  FEEDBACK_SUBJECTS,
  FeedbackType,
  type IFeedbackRoutingRuleDocument,
  type IFeedbackRoutingTeamDocument,
} from '@bike4mind/common';

// Admin-managed data that names who owns new feedback reports. See feedbackRouting.ts for how it is read.
const teamSchema = new Schema<IFeedbackRoutingTeamDocument>(
  {
    name: { type: String, required: true },
    members: [
      {
        _id: false,
        userId: { type: String, required: true },
        slackMemberId: { type: String, required: false },
        away: { type: Boolean, required: true, default: false },
        lastAssignedAt: { type: Date, required: false },
      },
    ],
    slackWebhookUrl: { type: String, required: false },
    // One triage team at most: the partial unique index below, plus the routing route clearing the old flag first.
    isTriage: { type: Boolean, required: true, default: false },
    escalationHours: {
      remind: { type: Number, required: true, default: FEEDBACK_ESCALATION_DEFAULT_HOURS.remind },
      team: { type: Number, required: true, default: FEEDBACK_ESCALATION_DEFAULT_HOURS.team },
      triage: { type: Number, required: true, default: FEEDBACK_ESCALATION_DEFAULT_HOURS.triage },
    },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

teamSchema.index(
  { isTriage: 1 },
  { name: 'feedbackRoutingTeam_isTriage', unique: true, partialFilterExpression: { isTriage: true } }
);

const ruleSchema = new Schema<IFeedbackRoutingRuleDocument>(
  {
    order: { type: Number, required: true },
    teamId: { type: String, required: true },
    enabled: { type: Boolean, required: true, default: true },
    aiArea: { type: [String], enum: FEEDBACK_AI_AREAS, default: undefined },
    aiSeverity: { type: [String], enum: FEEDBACK_AI_SEVERITIES, default: undefined },
    pathPrefix: { type: String, required: false },
    subject: { type: [String], enum: FEEDBACK_SUBJECTS, default: undefined },
    type: { type: [String], enum: Object.values(FeedbackType), default: undefined },
    platform: { type: [String], enum: FEEDBACK_CLIENT_PLATFORMS, default: undefined },
    organizationId: { type: [String], default: undefined },
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

ruleSchema.index({ enabled: 1, order: 1 }, { name: 'feedbackRoutingRule_enabled_order' });

export const FeedbackRoutingTeamModel: Model<IFeedbackRoutingTeamDocument> =
  mongoose.models.FeedbackRoutingTeam ?? model<IFeedbackRoutingTeamDocument>('FeedbackRoutingTeam', teamSchema);

export const FeedbackRoutingRuleModel: Model<IFeedbackRoutingRuleDocument> =
  mongoose.models.FeedbackRoutingRule ?? model<IFeedbackRoutingRuleDocument>('FeedbackRoutingRule', ruleSchema);

import '../../../registerMongoosePlugins';
import {
  ISlackChannelApiPostingUpdate,
  ISlackChannelAppReadUpdate,
  ISlackChannelConfig,
  ISlackChannelConfigDocument,
  ISlackChannelConfigRepository,
  IMongoDocument,
} from '@bike4mind/common';
import mongoose, { Schema, Model, model } from 'mongoose';
import BaseRepository from '@bike4mind/db-core';

/**
 * Per-channel AI model configuration for Slack.
 * Highest priority in the resolution chain: channel -> agent -> org -> system fallback.
 */
const SlackChannelConfigSchema = new Schema<ISlackChannelConfigDocument>(
  {
    channelId: { type: String, required: true },
    slackTeamId: { type: String, required: true },
    preferredModel: { type: String },
    temperature: { type: Number, min: 0, max: 2 },
    maxTokens: { type: Number, min: 1, max: 200000 },
    configuredBy: { type: String, required: true },
    githubOwner: { type: String },
    githubRepo: { type: String },
    apiPostEnabled: { type: Boolean, default: false },
    apiPostAllowedKeyIds: { type: [String], default: undefined },
    apiPostOrganizationId: { type: String },
    appReadEnabled: { type: Boolean, default: false },
    appReadOrganizationId: { type: String },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
  }
);

// One config per channel
SlackChannelConfigSchema.index({ channelId: 1 }, { unique: true, name: 'slack_channel_config_channel_id' });

// Lookup by workspace
SlackChannelConfigSchema.index({ slackTeamId: 1 }, { name: 'slack_channel_config_team_id' });

export interface ISlackChannelConfigModel extends Model<ISlackChannelConfigDocument & IMongoDocument> {}

export const SlackChannelConfig: ISlackChannelConfigModel =
  mongoose.models.SlackChannelConfig ??
  model<ISlackChannelConfigDocument>('SlackChannelConfig', SlackChannelConfigSchema);

class SlackChannelConfigRepository
  extends BaseRepository<ISlackChannelConfigDocument & IMongoDocument>
  implements ISlackChannelConfigRepository
{
  async findByChannelId(channelId: string): Promise<(ISlackChannelConfigDocument & IMongoDocument) | null> {
    return this.findOne({ channelId });
  }

  /**
   * The model-config write (Slack App Home). It never turns either opt-in on (it only resets
   * them when moving an un-opted channel). It may move a channel to another workspace (a shared channel configured from the other side) only
   * while both opt-ins are off: an opted-in channel stays with the granting workspace and the write
   * returns null, so one side of a shared channel can never silently end the other side's opt-in.
   */
  async upsertByChannelId(
    channelId: string,
    data: Partial<ISlackChannelConfig>
  ): Promise<(ISlackChannelConfigDocument & IMongoDocument) | null> {
    const {
      apiPostEnabled,
      apiPostAllowedKeyIds,
      apiPostOrganizationId,
      appReadEnabled,
      appReadOrganizationId,
      ...modelConfig
    } = data;
    const { slackTeamId } = modelConfig;
    if (slackTeamId) {
      await this.model.updateOne(
        { channelId, slackTeamId: { $ne: slackTeamId }, apiPostEnabled: { $ne: true }, appReadEnabled: { $ne: true } },
        {
          $set: { apiPostEnabled: false, apiPostAllowedKeyIds: [], appReadEnabled: false },
          $unset: { apiPostOrganizationId: '', appReadOrganizationId: '' },
        }
      );
    }
    // An opted-in config of another workspace misses the filter, and the upsert's insert then collides
    // with the unique channelId index instead of re-homing it.
    const filter = slackTeamId
      ? { channelId, $or: [{ slackTeamId }, { apiPostEnabled: { $ne: true }, appReadEnabled: { $ne: true } }] }
      : { channelId };
    try {
      const result = await this.model.findOneAndUpdate(
        filter,
        { $set: { ...modelConfig, channelId } },
        { upsert: true, returnDocument: 'after' }
      );
      return result as ISlackChannelConfigDocument & IMongoDocument;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return null;
      throw error;
    }
  }

  async findBySlackTeamId(slackTeamId: string): Promise<(ISlackChannelConfigDocument & IMongoDocument)[]> {
    return this.model.find({ slackTeamId }).sort({ updatedAt: -1 });
  }

  async removeModelConfigByChannelId(channelId: string, slackTeamId: string): Promise<boolean> {
    const deleted = await this.model.deleteOne({
      channelId,
      slackTeamId,
      apiPostEnabled: { $ne: true },
      appReadEnabled: { $ne: true },
    });
    if (deleted.deletedCount > 0) return true;
    const cleared = await this.model.updateOne(
      { channelId, slackTeamId, $or: [{ apiPostEnabled: true }, { appReadEnabled: true }] },
      {
        $unset: {
          preferredModel: '',
          preferredImageModel: '',
          temperature: '',
          maxTokens: '',
          githubOwner: '',
          githubRepo: '',
        },
      }
    );
    return cleared.matchedCount > 0;
  }

  async setApiPostingByChannelId(
    channelId: string,
    update: ISlackChannelApiPostingUpdate
  ): Promise<(ISlackChannelConfigDocument & IMongoDocument) | null> {
    const { slackTeamId, organizationId, apiPostEnabled, apiPostAllowedKeyIds, configuredBy } = update;
    try {
      // The filter pins slackTeamId, so a channel configured under another workspace misses it and the
      // upsert's insert then collides with the unique channelId index instead of re-homing that config.
      const result = await this.model.findOneAndUpdate(
        { channelId, slackTeamId },
        {
          $set: { apiPostEnabled, apiPostAllowedKeyIds, apiPostOrganizationId: organizationId },
          $setOnInsert: { channelId, slackTeamId, configuredBy },
        },
        { upsert: true, returnDocument: 'after' }
      );
      return result as ISlackChannelConfigDocument & IMongoDocument;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return null;
      throw error;
    }
  }

  async findApiPostEnabledBySlackTeamId(
    slackTeamId: string
  ): Promise<(ISlackChannelConfigDocument & IMongoDocument)[]> {
    return this.model.find({ slackTeamId, apiPostEnabled: true }).sort({ updatedAt: -1 });
  }

  async disableApiPostingByChannelId(channelId: string, slackTeamId: string) {
    return this.model.findOneAndUpdate(
      { channelId, slackTeamId, apiPostEnabled: true },
      { $set: { apiPostEnabled: false, apiPostAllowedKeyIds: [] }, $unset: { apiPostOrganizationId: '' } },
      { returnDocument: 'before' }
    );
  }

  async clearApiPostingBySlackTeamId(slackTeamId: string, keepOrganizationId?: string): Promise<string[]> {
    const filter = {
      slackTeamId,
      apiPostEnabled: true,
      ...(keepOrganizationId && { apiPostOrganizationId: { $ne: keepOrganizationId } }),
    };
    const candidates = await this.model.find(filter).select('channelId').lean();
    // One guarded update per channel, so the returned (audited) ids are exactly the ones turned off
    // here, even if an owner enables or disables a channel between the read and the writes.
    const cleared: string[] = [];
    for (const { channelId } of candidates) {
      const result = await this.model.updateOne(
        { ...filter, channelId },
        { $set: { apiPostEnabled: false, apiPostAllowedKeyIds: [] }, $unset: { apiPostOrganizationId: '' } }
      );
      if (result.modifiedCount > 0) cleared.push(channelId);
    }
    return cleared;
  }

  async setAppReadByChannelId(
    channelId: string,
    update: ISlackChannelAppReadUpdate
  ): Promise<(ISlackChannelConfigDocument & IMongoDocument) | null> {
    const { slackTeamId, organizationId, configuredBy } = update;
    try {
      // Pinned to slackTeamId like setApiPostingByChannelId: another workspace's config makes the insert
      // collide with the unique channelId index instead of being re-homed.
      const result = await this.model.findOneAndUpdate(
        { channelId, slackTeamId },
        {
          $set: { appReadEnabled: true, appReadOrganizationId: organizationId },
          $setOnInsert: { channelId, slackTeamId, configuredBy },
        },
        { upsert: true, returnDocument: 'after', runValidators: true }
      );
      return result as ISlackChannelConfigDocument & IMongoDocument;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return null;
      throw error;
    }
  }

  async findAppReadEnabledBySlackTeamId(
    slackTeamId: string
  ): Promise<(ISlackChannelConfigDocument & IMongoDocument)[]> {
    return this.model.find({ slackTeamId, appReadEnabled: true }).sort({ updatedAt: -1 });
  }

  async disableAppReadByChannelId(channelId: string, slackTeamId: string, organizationId: string) {
    return this.model.findOneAndUpdate(
      { channelId, slackTeamId, appReadEnabled: true, appReadOrganizationId: organizationId },
      { $set: { appReadEnabled: false }, $unset: { appReadOrganizationId: '' } },
      { returnDocument: 'before', runValidators: true }
    );
  }

  async clearAppReadBySlackTeamId(slackTeamId: string, keepOrganizationId?: string): Promise<string[]> {
    const filter = {
      slackTeamId,
      appReadEnabled: true,
      ...(keepOrganizationId && { appReadOrganizationId: { $ne: keepOrganizationId } }),
    };
    const candidates = await this.model.find(filter).select('channelId').lean();
    // Guarded per channel for the same reason as clearApiPostingBySlackTeamId: the audited ids are
    // exactly the ones turned off here.
    const cleared: string[] = [];
    for (const { channelId } of candidates) {
      const result = await this.model.updateOne(
        { ...filter, channelId },
        { $set: { appReadEnabled: false }, $unset: { appReadOrganizationId: '' } },
        { runValidators: true }
      );
      if (result.modifiedCount > 0) cleared.push(channelId);
    }
    return cleared;
  }
}

export const slackChannelConfigRepository = new SlackChannelConfigRepository(SlackChannelConfig);

export default SlackChannelConfig;

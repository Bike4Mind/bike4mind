import { IBaseRepository } from './BaseTypes';
import { IMongoDocument } from './common';
import { IModelConfig } from './ModelConfigTypes';

/**
 * Per-channel AI model configuration for Slack.
 *
 * Allows admins to override the default model, temperature, and max tokens
 * for a specific Slack channel. This is the highest-priority level in
 * the resolution chain: channel -> agent -> org -> system fallback.
 *
 * Also carries the channel's default GitHub repository (owner + repo),
 * used when a user creates an issue from Slack without naming a repo, and the
 * channel's opt-ins for posting through the public API (`POST /api/v1/slack/messages`) and for
 * in-app reading of its messages.
 */
export interface ISlackChannelConfig extends IModelConfig {
  channelId: string;
  slackTeamId: string;
  configuredBy: string;
  githubOwner?: string;
  githubRepo?: string;
  /**
   * Whether an API key with `slack:post` may post to this channel. Off unless an org owner turns it
   * on (`PUT /api/organizations/{id}/integrations/slack/channels`); absent on older documents, which
   * read as off.
   */
  apiPostEnabled?: boolean;
  /** When non-empty, only these API key ids may post here, even with `apiPostEnabled`. */
  apiPostAllowedKeyIds?: string[];
  /**
   * The organization whose owner turned API posting on. A post is refused unless it still matches the
   * organization the workspace is connected to, so an opt-in never outlives a change of hands.
   */
  apiPostOrganizationId?: string;
  /**
   * Whether the app may show this channel's recent messages to members of the granting organization.
   * Off unless an org admin turns it on (`PUT /api/organizations/{id}/integrations/slack/read-channels`);
   * absent on older documents, which read as off.
   */
  appReadEnabled?: boolean;
  /**
   * The organization whose admin turned app reading on. A reader must refuse any other organization,
   * and must also check the organization's linked workspace is still this `slackTeamId`.
   */
  appReadOrganizationId?: string;
}

/** The API-posting opt-in fields an org owner sets on a channel. */
export interface ISlackChannelApiPostingUpdate {
  slackTeamId: string;
  /** Required when enabling: the organization granting the opt-in. */
  organizationId?: string;
  apiPostEnabled: boolean;
  apiPostAllowedKeyIds: string[];
  /** B4M user id of the org owner who changed the setting; written only when the config is created. */
  configuredBy: string;
}

/** The app-reading opt-in fields an org admin sets on a channel. */
export interface ISlackChannelAppReadUpdate {
  slackTeamId: string;
  /** The organization granting the opt-in. */
  organizationId: string;
  /** B4M user id of the org admin who changed the setting; written only when the config is created. */
  configuredBy: string;
}

export interface ISlackChannelConfigDocument extends ISlackChannelConfig, IMongoDocument {}

export interface ISlackChannelConfigRepository extends IBaseRepository<ISlackChannelConfigDocument> {
  findByChannelId(channelId: string): Promise<ISlackChannelConfigDocument | null>;
  /**
   * Sets a channel's model and GitHub settings, creating the config when absent. Moves a config to
   * another workspace only while its API posting and app reading are off: returns null when another
   * workspace's config of the channel has either opt-in on.
   */
  upsertByChannelId(channelId: string, data: Partial<ISlackChannelConfig>): Promise<ISlackChannelConfigDocument | null>;
  findBySlackTeamId(slackTeamId: string): Promise<ISlackChannelConfigDocument[]>;
  /**
   * Removes a channel's model and GitHub settings within one workspace. The record is deleted unless
   * it carries an API posting or app reading opt-in, which only the organization routes may change; then
   * only the settings are cleared. Returns whether a record of that workspace was found.
   */
  removeModelConfigByChannelId(channelId: string, slackTeamId: string): Promise<boolean>;
  /**
   * Sets only the API-posting fields, creating the config when absent. Never moves an existing
   * config to another workspace: returns null when the channel's config belongs to a different
   * `slackTeamId`.
   */
  setApiPostingByChannelId(
    channelId: string,
    update: ISlackChannelApiPostingUpdate
  ): Promise<ISlackChannelConfigDocument | null>;
  findApiPostEnabledBySlackTeamId(slackTeamId: string): Promise<ISlackChannelConfigDocument[]>;
  /**
   * Turns API posting off for a channel of this workspace, never creating a record. Returns the record
   * as it was if posting was on, otherwise null (no record, another workspace's, or already off).
   */
  disableApiPostingByChannelId(channelId: string, slackTeamId: string): Promise<ISlackChannelConfigDocument | null>;
  /**
   * Turns API posting off for every channel of a workspace (on disconnect or a change of hands),
   * keeping any opt-in granted by `keepOrganizationId`. Returns the channel ids it turned off.
   */
  clearApiPostingBySlackTeamId(slackTeamId: string, keepOrganizationId?: string): Promise<string[]>;
  /**
   * Sets only the app-reading fields, creating the config when absent. Never moves an existing config
   * to another workspace: returns null when the channel's config belongs to a different `slackTeamId`.
   */
  setAppReadByChannelId(
    channelId: string,
    update: ISlackChannelAppReadUpdate
  ): Promise<ISlackChannelConfigDocument | null>;
  findAppReadEnabledBySlackTeamId(slackTeamId: string): Promise<ISlackChannelConfigDocument[]>;
  /**
   * Turns app reading off for a channel of this workspace that this organization granted, never creating a
   * record. Returns the record as it was if reading was on, otherwise null (no record, another workspace's
   * or organization's, or already off).
   */
  disableAppReadByChannelId(
    channelId: string,
    slackTeamId: string,
    organizationId: string
  ): Promise<ISlackChannelConfigDocument | null>;
  /**
   * Turns app reading off for every channel of a workspace (on disconnect or a change of hands),
   * keeping any opt-in granted by `keepOrganizationId`. Returns the channel ids it turned off.
   */
  clearAppReadBySlackTeamId(slackTeamId: string, keepOrganizationId?: string): Promise<string[]>;
}

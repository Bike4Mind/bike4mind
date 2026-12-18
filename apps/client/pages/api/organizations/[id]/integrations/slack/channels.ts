/**
 * Slack channels enabled for API posting (POST /api/v1/slack/messages).
 *
 * GET /api/organizations/[id]/integrations/slack/channels - channels of the org's workspace with API posting on
 * PUT /api/organizations/[id]/integrations/slack/channels - turn API posting on or off for one channel
 *
 * Requires manageIntegrations (verifyOrgPermission), like the sibling integrations/slack routes: it decides what external
 * systems may say in the org's Slack. Session only: an API key must not widen its own reach.
 */

import { z } from 'zod';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { decryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { orgSlackWorkspaceRepository, slackChannelConfigRepository } from '@bike4mind/database/infra';
import { ConflictError, NotFoundError, SLACK_CHANNEL_ID_PATTERN, type ISlackChannelConfig } from '@bike4mind/common';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { lookUpSlackChannel } from '@server/integrations/slack/lookUpSlackChannel';
import { withTransaction } from '@bike4mind/db-core';
import { fenceOrgSlackWorkspace } from '@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace';

const MAX_ALLOWED_KEY_IDS = 50;

const UpdateApiPostingSchema = z.strictObject({
  channelId: z.string().regex(SLACK_CHANNEL_ID_PATTERN, 'channelId must be a Slack channel id such as C0123ABCD'),
  apiPostEnabled: z.boolean(),
  /** API key ids allowed to post; empty or omitted means any `slack:post` key of an org member. */
  apiPostAllowedKeyIds: z
    .array(z.string().regex(/^[a-f0-9]{24}$/, 'API key ids are 24 hex characters'))
    .max(MAX_ALLOWED_KEY_IDS)
    .optional(),
});

type ApiPostingView = Pick<ISlackChannelConfig, 'channelId' | 'apiPostEnabled' | 'apiPostAllowedKeyIds'>;

const toView = (config: ApiPostingView) => ({
  channelId: config.channelId,
  apiPostEnabled: config.apiPostEnabled === true,
  apiPostAllowedKeyIds: config.apiPostAllowedKeyIds ?? [],
});

const orgIdOf = (req: { query: { id?: string } }): string => (typeof req.query.id === 'string' ? req.query.id : '');

const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const org = await verifyOrgPermission(req.user!, orgIdOf(req), 'manageIntegrations');
      const workspace = await orgSlackWorkspaceRepository.findByOrganizationId(org.id);
      if (!workspace) throw new NotFoundError('No Slack workspace connected');

      const configs = await slackChannelConfigRepository.findApiPostEnabledBySlackTeamId(workspace.slackTeamId);
      return res.json({ channels: configs.map(toView) });
    })
  )
  .put(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const org = await verifyOrgPermission(req.user!, orgIdOf(req), 'manageIntegrations');
      const update = parseOrBadRequest(UpdateApiPostingSchema, req.body);

      const workspace = await orgSlackWorkspaceRepository.findByOrganizationIdWithToken(org.id);
      if (!workspace) throw new NotFoundError('No Slack workspace connected');

      const audit = (before: ApiPostingView | null) =>
        recordAdminActionFromRequest(
          req,
          {
            action: 'org.slack_channel_api_posting.updated',
            actorScope: 'organization',
            target: { kind: 'organization', id: org.id, displayName: org.name },
            summary: `${update.apiPostEnabled ? 'enabled' : 'disabled'} Slack API posting for channel ${update.channelId}`,
            changes: [
              { field: 'apiPostEnabled', before: before?.apiPostEnabled === true, after: update.apiPostEnabled },
              {
                field: 'apiPostAllowedKeyIds',
                before: before?.apiPostAllowedKeyIds ?? [],
                after: update.apiPostEnabled ? (update.apiPostAllowedKeyIds ?? []) : [],
              },
            ],
          },
          { strictOrganizationEvent: true }
        );

      // Turning posting off needs no Slack round trip and never creates a record. The answer is the same
      // whether the channel had posting on, had no record, or belongs to another workspace.
      if (!update.apiPostEnabled) {
        await withTransaction(async session => {
          await fenceOrgSlackWorkspace(workspace, session);
          const before = await slackChannelConfigRepository.disableApiPostingByChannelId(
            update.channelId,
            workspace.slackTeamId
          );
          if (before) await audit(before);
        });
        return res.json({ channelId: update.channelId, apiPostEnabled: false, apiPostAllowedKeyIds: [] });
      }

      // Turning it on must name a channel of this workspace.
      const botToken = decryptToken(workspace.slackBotToken);
      if (!botToken) throw new ConflictError('The Slack workspace connection has no bot token. Reconnect Slack.');
      const channel = await lookUpSlackChannel(botToken, update.channelId);
      if (!channel.found) {
        throw new NotFoundError(
          'Channel not found in the connected Slack workspace. For a private channel, invite the bot first.'
        );
      }

      const saved = await withTransaction(async session => {
        await fenceOrgSlackWorkspace(workspace, session);
        const before = await slackChannelConfigRepository.findByChannelId(update.channelId);
        const result = await slackChannelConfigRepository.setApiPostingByChannelId(update.channelId, {
          slackTeamId: workspace.slackTeamId,
          organizationId: org.id,
          apiPostEnabled: update.apiPostEnabled,
          apiPostAllowedKeyIds: update.apiPostAllowedKeyIds ?? [],
          configuredBy: req.user!.id,
        });
        if (!result) throw new ConflictError('This channel is configured under a different Slack workspace.');
        await audit(before?.slackTeamId === workspace.slackTeamId ? before : null);
        return result;
      });

      return res.json({ ...toView(saved), botIsMember: channel.botIsMember });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;

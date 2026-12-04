/**
 * Slack channels whose recent messages members of the organization may read inside the app.
 *
 * GET /api/organizations/[id]/integrations/slack/read-channels - channels of the org's workspace with app reading on
 * PUT /api/organizations/[id]/integrations/slack/read-channels - turn app reading on or off for one channel
 *
 * Same gate as the sibling channels route (API posting): manageIntegrations, session only. The two opt-ins are
 * independent fields on the same SlackChannelConfig record; each write touches only its own.
 */

import { z } from 'zod';
import { parseOrBadRequest } from '@bike4mind/server-utils/utils/errors';
import { decryptToken } from '@bike4mind/server-utils/security/tokenEncryption';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { orgSlackWorkspaceRepository, slackChannelConfigRepository } from '@bike4mind/database/infra';
import { ConflictError, NotFoundError, SLACK_CHANNEL_ID_PATTERN } from '@bike4mind/common';
import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { lookUpSlackChannel } from '@server/integrations/slack/lookUpSlackChannel';
import { withTransaction } from '@bike4mind/db-core';
import { fenceOrgSlackWorkspace } from '@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace';

const UpdateAppReadSchema = z.strictObject({
  channelId: z.string().regex(SLACK_CHANNEL_ID_PATTERN, 'channelId must be a Slack channel id such as C0123ABCD'),
  appReadEnabled: z.boolean(),
});

const orgIdOf = (req: { query: { id?: string } }): string => (typeof req.query.id === 'string' ? req.query.id : '');

const handler = baseApi({ auth: 'jwtOnly' })
  .get(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const org = await verifyOrgPermission(req.user!, orgIdOf(req), 'manageIntegrations');
      const workspace = await orgSlackWorkspaceRepository.findByOrganizationId(org.id);
      if (!workspace) throw new NotFoundError('No Slack workspace connected');

      // Only this org's grants: a reader honors a channel only for the org that turned it on.
      const configs = await slackChannelConfigRepository.findAppReadEnabledBySlackTeamId(workspace.slackTeamId);
      const channels = configs
        .filter(config => config.appReadOrganizationId === org.id)
        .map(config => ({ channelId: config.channelId, appReadEnabled: true }));
      return res.json({ channels });
    })
  )
  .put(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const org = await verifyOrgPermission(req.user!, orgIdOf(req), 'manageIntegrations');
      const update = parseOrBadRequest(UpdateAppReadSchema, req.body);

      const workspace = await orgSlackWorkspaceRepository.findByOrganizationIdWithToken(org.id);
      if (!workspace) throw new NotFoundError('No Slack workspace connected');

      const audit = (before: boolean) =>
        recordAdminActionFromRequest(
          req,
          {
            action: 'org.slack_channel_app_read.updated',
            actorScope: 'organization',
            target: { kind: 'organization', id: org.id, displayName: org.name },
            summary: `${update.appReadEnabled ? 'enabled' : 'disabled'} Slack app reading for channel ${update.channelId}`,
            changes: [{ field: 'appReadEnabled', before, after: update.appReadEnabled }],
          },
          { strictOrganizationEvent: true }
        );

      // Same answer whether the channel had reading on, had no record, or belongs to another workspace.
      if (!update.appReadEnabled) {
        await withTransaction(async session => {
          await fenceOrgSlackWorkspace(workspace, session);
          const before = await slackChannelConfigRepository.disableAppReadByChannelId(
            update.channelId,
            workspace.slackTeamId,
            org.id
          );
          if (before) await audit(true);
        });
        return res.json({ channelId: update.channelId, appReadEnabled: false });
      }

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
        const result = await slackChannelConfigRepository.setAppReadByChannelId(update.channelId, {
          slackTeamId: workspace.slackTeamId,
          organizationId: org.id,
          configuredBy: req.user!.id,
        });
        if (!result) throw new ConflictError('This channel is configured under a different Slack workspace.');
        await audit(before?.slackTeamId === workspace.slackTeamId && before.appReadEnabled === true);
        return result;
      });

      return res.json({ channelId: saved.channelId, appReadEnabled: true, botIsMember: channel.botIsMember });
    })
  );

export const config = {
  api: {
    externalResolver: true,
  },
};

export default handler;

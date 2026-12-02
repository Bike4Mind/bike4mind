/**
 * Organization Slack Workspace Integration API
 *
 * GET /api/organizations/[id]/integrations/slack - Get workspace config
 * DELETE /api/organizations/[id]/integrations/slack - Disconnect workspace
 */

import { asyncHandler } from '@server/middlewares/asyncHandler';
import { baseApi } from '@server/middlewares/baseApi';
import {
  organizationRepository,
  orgSlackWorkspaceRepository,
  slackChannelConfigRepository,
  SlackFeedbackChannel,
} from '@bike4mind/database/infra';
import { NotFoundError } from '@bike4mind/utils';
import { IOrgSlackWorkspaceDocument, IOrgSlackWorkspaceResponse } from '@bike4mind/common';
import { verifyOrgPermission } from '@bike4mind/server-utils/utils/orgAccess';
import { recordAdminActionFromRequest } from '@bike4mind/server-utils/utils/adminAudit';
import { recordOrganizationAuditEventSafe } from '@bike4mind/server-utils/utils/organizationAudit';
import { withTransaction } from '@bike4mind/db-core';
import { fenceOrgSlackWorkspace } from '@bike4mind/server-utils/integrations/slack/fenceOrgSlackWorkspace';

function toResponse(
  doc: IOrgSlackWorkspaceDocument & { createdAt: Date; updatedAt: Date }
): IOrgSlackWorkspaceResponse {
  return {
    id: doc.id,
    organizationId: doc.organizationId,
    slackTeamId: doc.slackTeamId,
    slackTeamName: doc.slackTeamName,
    slackAppId: doc.slackAppId,
    slackBotUserId: doc.slackBotUserId,
    enabled: doc.enabled,
    installedAt: doc.installedAt,
    installedBy: doc.installedBy,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

const handler = baseApi()
  .get(
    asyncHandler<{}, IOrgSlackWorkspaceResponse | { error: string }, unknown, { id?: string }>(async (req, res) => {
      const orgId = req.query.id!;
      const user = req.user!;

      await verifyOrgPermission(user, orgId, 'manageIntegrations');

      const workspace = await orgSlackWorkspaceRepository.findByOrganizationId(orgId);
      if (!workspace) {
        return res.status(404).json({ error: 'No Slack workspace connected' });
      }

      return res
        .status(200)
        .json(toResponse(workspace as IOrgSlackWorkspaceDocument & { createdAt: Date; updatedAt: Date }));
    })
  )
  .delete(
    asyncHandler<{}, unknown, unknown, { id?: string }>(async (req, res) => {
      const orgId = req.query.id!;
      const user = req.user!;

      await verifyOrgPermission(user, orgId, 'manageIntegrations');

      await withTransaction(async session => {
        const workspace = await orgSlackWorkspaceRepository.findByOrganizationId(orgId);
        if (!workspace) {
          throw new NotFoundError('No Slack workspace connected');
        }

        await fenceOrgSlackWorkspace(workspace, session);

        await SlackFeedbackChannel.updateMany({ workspaceId: workspace.id }, { $set: { enabled: false } });

        // API posting and app reading opt-ins belong to this connection; they end with it, before the workspace goes.
        const clearedChannelIds = await slackChannelConfigRepository.clearApiPostingBySlackTeamId(
          workspace.slackTeamId
        );
        const clearedReadChannelIds = await slackChannelConfigRepository.clearAppReadBySlackTeamId(
          workspace.slackTeamId
        );
        const org =
          clearedChannelIds.length > 0 || clearedReadChannelIds.length > 0
            ? await organizationRepository.findById(orgId)
            : null;
        if (clearedChannelIds.length > 0) {
          await recordAdminActionFromRequest(
            req,
            {
              action: 'org.slack_channel_api_posting.updated',
              actorScope: 'organization',
              target: { kind: 'organization', id: orgId, displayName: org?.name ?? orgId },
              summary: `disabled Slack API posting for ${clearedChannelIds.length} channel(s) on workspace disconnect`,
              changes: [{ field: 'apiPostEnabled', before: true, after: false }],
              details: { slackTeamId: workspace.slackTeamId, channelIds: clearedChannelIds },
            },
            { strictOrganizationEvent: true }
          );
        }
        if (clearedReadChannelIds.length > 0) {
          await recordAdminActionFromRequest(
            req,
            {
              action: 'org.slack_channel_app_read.updated',
              actorScope: 'organization',
              target: { kind: 'organization', id: orgId, displayName: org?.name ?? orgId },
              summary: `disabled Slack app reading for ${clearedReadChannelIds.length} channel(s) on workspace disconnect`,
              changes: [{ field: 'appReadEnabled', before: true, after: false }],
              details: { slackTeamId: workspace.slackTeamId, channelIds: clearedReadChannelIds },
            },
            { strictOrganizationEvent: true }
          );
        }

        await orgSlackWorkspaceRepository.delete(workspace.id);
      });
      await recordOrganizationAuditEventSafe({
        organizationId: orgId,
        actorUserId: user.id,
        action: 'connector.disconnected',
      });

      return res.status(200).json({
        success: true,
        message: 'Slack workspace disconnected successfully',
      });
    })
  );

export default handler;

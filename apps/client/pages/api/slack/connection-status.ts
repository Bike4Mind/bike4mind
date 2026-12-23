import { baseApi } from '@server/middlewares/baseApi';
import { User } from '@bike4mind/database/auth';
import { orgSlackWorkspaceRepository, slackDevWorkspaceRepository } from '@bike4mind/database/infra';
import {
  OFFERED_SLACK_ASSISTANT_TOOLS,
  resolveSlackConnectionStatus,
  type SlackConnectionStatusResponse,
} from '@bike4mind/common/slack/userLink';

type InstalledWorkspace = { name: string | null };

async function findInstalledWorkspace(slackTeamId: string | undefined): Promise<InstalledWorkspace | null> {
  if (!slackTeamId) return null;
  const systemWorkspace = await slackDevWorkspaceRepository.findBySlackTeamId(slackTeamId);
  if (systemWorkspace) return { name: systemWorkspace.name ?? null };
  const orgWorkspace = await orgSlackWorkspaceRepository.findBySlackTeamId(slackTeamId);
  if (orgWorkspace) return { name: orgWorkspace.slackTeamName ?? null };
  return null;
}

/**
 * GET /api/slack/connection-status
 *
 * The caller's Slack user-link state, read by the web integrations card, the Desktop Customize
 * tab and the in-chat connect card. Accepts the signed-in user's bearer JWT (web and Desktop);
 * API keys are refused because the answer is about the person, not an integration.
 */
const handler = baseApi({ auth: 'jwtOnly' }).get(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const user = await User.findById(req.user.id).select(
    'slackSettings.slackUserId slackSettings.slackTeamId slackSettings.slackUserScopes +slackSettings.slackUserToken'
  );
  const slackSettings = user?.slackSettings;
  const workspace = slackSettings?.slackUserId ? await findInstalledWorkspace(slackSettings.slackTeamId) : null;

  const status = resolveSlackConnectionStatus({
    slackUserId: slackSettings?.slackUserId,
    slackTeamId: slackSettings?.slackTeamId,
    hasUserToken: Boolean(slackSettings?.slackUserToken),
    grantedScopes: slackSettings?.slackUserScopes,
    workspaceInstalled: workspace !== null,
  });

  const body: SlackConnectionStatusResponse = {
    status,
    workspaceName: workspace?.name ?? null,
    toolCount: status === 'connected' ? OFFERED_SLACK_ASSISTANT_TOOLS.length : 0,
  };
  return res.status(200).json(body);
});

export default handler;

import { User } from '@bike4mind/database/auth';
import { orgSlackWorkspaceRepository, slackDevWorkspaceRepository } from '@bike4mind/database/infra';
import { resolveSlackConnectionStatus, type SlackConnectionStatus } from '@bike4mind/common/slack/userLink';

type InstalledWorkspace = { name: string | null; slackAppId: string; appHome: SlackAppHome };

async function findInstalledWorkspace(slackTeamId: string | undefined): Promise<InstalledWorkspace | null> {
  if (!slackTeamId) return null;
  const systemWorkspace = await slackDevWorkspaceRepository.findBySlackTeamId(slackTeamId);
  if (systemWorkspace) {
    return { name: systemWorkspace.name ?? null, slackAppId: systemWorkspace.slackAppId, appHome: 'own' };
  }
  const orgWorkspace = await orgSlackWorkspaceRepository.findBySlackTeamId(slackTeamId);
  if (orgWorkspace) {
    return { name: orgWorkspace.slackTeamName ?? null, slackAppId: orgWorkspace.slackAppId, appHome: 'other' };
  }
  return null;
}

/**
 * Whether the app is installed in the workspace it was created in (`own`: a Slack app an admin made
 * for that workspace) or in another one (`other`: an organization connecting the deployment's app).
 * Slack gives the second kind much lower read limits unless the app is in its Marketplace.
 * Slack does not tell us where an app was created, so this is inferred from which record holds the
 * workspace. A wrong guess still stops at Slack's own rate limit.
 */
export type SlackAppHome = 'own' | 'other';

/** Slack counts API calls per app per workspace, whichever person's token makes them. */
export type SlackInstallation = { slackAppId: string; slackTeamId: string; appHome: SlackAppHome };

export type SlackUserLink = {
  status: SlackConnectionStatus;
  workspaceName: string | null;
  /** The stored (encrypted at rest) user token; set only when `status` is `connected`. */
  encryptedUserToken: string | null;
  /** What Slack counts this link's calls against; set only when `status` is `connected`. */
  installation: SlackInstallation | null;
  workspaceDomain: string | null;
  displayName: string | null;
  linkedAt: Date | null;
};

/**
 * The user's Slack link as GET /api/slack/connection-status reports it, plus the stored token when
 * the link is `connected`. The status route and the assistant's Slack tools both read it here, so
 * the tools are offered exactly when the status card says Slack is connected.
 */
export async function loadSlackUserLink(userId: string): Promise<SlackUserLink> {
  const user = await User.findById(userId).select(
    'slackSettings.slackUserId slackSettings.slackTeamId slackSettings.slackUserScopes slackSettings.slackTeamDomain slackSettings.slackDisplayName slackSettings.slackLinkedAt +slackSettings.slackUserToken'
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

  const slackTeamId = slackSettings?.slackTeamId;
  return {
    status,
    workspaceName: workspace?.name ?? null,
    encryptedUserToken: status === 'connected' ? (slackSettings?.slackUserToken ?? null) : null,
    installation:
      status === 'connected' && workspace?.slackAppId && slackTeamId
        ? { slackAppId: workspace.slackAppId, slackTeamId, appHome: workspace.appHome }
        : null,
    workspaceDomain: slackSettings?.slackTeamDomain ?? null,
    displayName: slackSettings?.slackDisplayName ?? null,
    linkedAt: slackSettings?.slackLinkedAt ?? null,
  };
}

/** Whether this deployment has an active Slack app with OAuth credentials to link through. */
export async function hasSlackAppToLink(): Promise<boolean> {
  const apps = await slackDevWorkspaceRepository.findAllActiveWithCredentials();
  return apps.some(app => app.slackClientId && app.slackClientSecret);
}

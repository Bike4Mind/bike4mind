import type { AuthOrigin } from '@bike4mind/common';
import { decryptToken } from '../../../security/tokenEncryption';
import { loadSlackUserLink, type SlackInstallation } from './slackUserLink';

export type PersonSlack = {
  status: 'connected';
  workspaceName: string | null;
  token: string;
  installation: SlackInstallation;
};

export type PersonSlackRefusal = {
  status: 'not_connected' | 'needs_reconnect' | 'workspace_not_installed' | 'unavailable';
};

/** The signed-in person's own Slack link, opened for use, or why there is none. Never throws. */
export async function openPersonSlack({
  userId,
  authOrigin,
}: {
  userId: string;
  authOrigin: AuthOrigin;
}): Promise<PersonSlack | PersonSlackRefusal> {
  // Only a person's own session may read their Slack, as in resolveSlackAssistant.
  if (authOrigin !== 'session') return { status: 'not_connected' };
  try {
    const link = await loadSlackUserLink(userId);
    if (link.status !== 'connected') return { status: link.status };
    const token = decryptToken(link.encryptedUserToken);
    if (!token) return { status: 'needs_reconnect' };
    if (!link.installation) return { status: 'unavailable' };
    return { status: 'connected', workspaceName: link.workspaceName, token, installation: link.installation };
  } catch {
    return { status: 'unavailable' };
  }
}

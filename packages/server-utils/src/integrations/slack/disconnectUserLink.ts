import { SLACK_USER_LINK_PATHS } from '@bike4mind/common/slack/userLink';
import { User } from '@bike4mind/database/auth';
import { Logger } from '@bike4mind/observability';
import { decryptToken } from '../../security/tokenEncryption';
import { revokeSlackUserToken } from './revokeUserToken';

const logger = new Logger();

/** Each pass loses only to a write between its read and its update. */
const MAX_PASSES = 3;

export type DisconnectUserLinkResult =
  /** The link is gone. `revoked` is false when Slack did not confirm ending the access it gave. */
  | { status: 'disconnected'; revoked: boolean }
  /** Slack did not confirm, so the link was kept. */
  | { status: 'unconfirmed' }
  /** Another link was made meanwhile and is still there. */
  | { status: 'still_linked' };

const UNSET_LINK = Object.fromEntries(SLACK_USER_LINK_PATHS.map(path => [path, 1 as const]));

function readToken(stored: string, userId: string): string | null {
  try {
    return decryptToken(stored);
  } catch {
    logger.warn('Stored Slack user token is unreadable', { userId });
    return null;
  }
}

/**
 * Ends the user's Slack access with Slack, then removes the link. When Slack does not confirm, the link
 * is kept unless `withoutSlack` asks to remove it anyway. Other Slack preferences stay for a reconnect.
 */
export async function disconnectSlackUserLink(
  userId: string,
  { withoutSlack = false }: { withoutSlack?: boolean } = {}
): Promise<DisconnectUserLinkResult> {
  let first: { token: string | null; revoked: boolean } | null = null;

  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const user = await User.findById(userId).select('slackSettings.slackUserId +slackSettings.slackUserToken');
    const stored = user?.slackSettings?.slackUserToken;
    if (!stored && !user?.slackSettings?.slackUserId) {
      return { status: 'disconnected', revoked: first?.revoked ?? true };
    }

    const token = stored ? readToken(stored, userId) : null;
    if (!first) {
      const revoked = stored ? token !== null && (await revokeSlackUserToken(token)) : true;
      if (!revoked && !withoutSlack) return { status: 'unconfirmed' };
      first = { token, revoked };
    } else if (token !== first.token) {
      // Not the access this call ended, so it is not this call's to remove.
      return { status: 'still_linked' };
    }

    // Matched on the stored value just read, so a link made since then is not removed unread. A
    // reconnect can store the same token again under a new ciphertext, which the next pass compares.
    const removed = await User.updateOne(
      { _id: userId, 'slackSettings.slackUserToken': stored ?? null },
      { $unset: UNSET_LINK },
      { runValidators: true }
    );
    if (removed.matchedCount > 0) return { status: 'disconnected', revoked: first.revoked };
  }
  return { status: 'still_linked' };
}

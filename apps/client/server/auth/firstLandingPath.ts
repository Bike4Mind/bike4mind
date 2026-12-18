import { sanitizeLandingPath } from '@bike4mind/common';
import { User } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';

/**
 * Reads and clears the one-time landing in a single atomic write, so two concurrent session issues
 * cannot both receive it. Call only where a full session is minted, never at a first factor: a landing
 * cleared before the session exists is lost. Best-effort: a failed write leaves the landing for the
 * next sign-in rather than failing the login.
 */
export async function consumeFirstLandingPath(userId: string): Promise<string | null> {
  try {
    const before = await User.findOneAndUpdate(
      { _id: userId, firstLandingPath: { $type: 'string' } },
      { $unset: { firstLandingPath: 1 } },
      { returnDocument: 'before', projection: { firstLandingPath: 1 }, runValidators: true }
    ).lean();
    return sanitizeLandingPath(before?.firstLandingPath);
  } catch (error) {
    Logger.globalInstance.error('first landing path consume failed', { userId, error });
    return null;
  }
}

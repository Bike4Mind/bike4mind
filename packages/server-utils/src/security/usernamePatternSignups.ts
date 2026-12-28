import { findSignupUsernames } from '@bike4mind/database/models/auth/signupUsernames';
import { Logger } from '@bike4mind/observability';
import { fitsUsernamePattern, usernamePatterns } from './usernamePattern';

const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ROWS = 5_000;

/**
 * How many OTHER accounts created in the 7 days up to this one's creation share its username pattern,
 * whatever their email domain. 0 for an ordinary or product-made name. Null when unknown (no username
 * or creation time, a failed or a truncated read), never a low count. Never throws.
 */
export async function countUsernamePatternSignups(account: {
  userId: string;
  username: string | null | undefined;
  createdAt: Date | string | null | undefined;
}): Promise<number | null> {
  const { userId, username } = account;
  const until = account.createdAt ? new Date(account.createdAt) : null;
  if (!username || !until || Number.isNaN(until.getTime())) return null;
  const patterns = usernamePatterns(username);
  if (patterns.length === 0) return 0;
  try {
    const others = await findSignupUsernames({
      // Every longer prefix starts with the shortest one, so one search covers them all.
      prefix: patterns[0].prefix,
      excludeUserId: userId,
      since: new Date(until.getTime() - WINDOW_MS),
      until,
      maxRows: MAX_ROWS,
    });
    return others && others.filter(other => fitsUsernamePattern(other, patterns)).length;
  } catch (error) {
    Logger.warn('[signup-risk] Username pattern count failed', { error: String(error) });
    return null;
  }
}

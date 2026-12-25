import type { AuthOrigin } from '@bike4mind/common';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { decryptToken } from '../../../security/tokenEncryption';
import type { RecentChannelMessages, RecentSlackMessage } from './searchRecentChannelMessages';
import { createSlackCallBudget, SLACK_SEARCH_POLICY, withStoreTimeout } from './slackCallBudget';
import { loadSlackUserLink } from './slackUserLink';

export type { RecentSlackMessage } from './searchRecentChannelMessages';

export type RecentSlackResult =
  | {
      status: 'ok';
      workspaceName: string | null;
      messages: RecentSlackMessage[];
      truncated: boolean;
      nextRefreshAt: string;
    }
  | { status: 'wait'; nextRefreshAt: string }
  | { status: 'not_connected' | 'needs_reconnect' | 'workspace_not_installed' }
  | { status: 'unavailable'; nextRefreshAt: string };

/** One person refreshes at most this often; the wait grows from here as more people watch. */
export const RECENT_MESSAGES_MIN_GAP_MS = 2 * 60_000;
const MIN_LOOKBACK_HOURS = 1;
const MAX_LOOKBACK_HOURS = 24;
const HOUR_MS = 60 * 60_000;

const TIMETABLE = {
  // Two seconds wider than the budget needs, so pages that return up to 10 seconds late still fit.
  slotMs: SLACK_SEARCH_POLICY.windowMs / SLACK_SEARCH_POLICY.maxBackgroundCalls + 2_000,
  /** How late a person may return and still hold a place. */
  graceMs: 3 * 60_000,
  openSlotEvery: 5,
};

export type RecentMessagesDeps = {
  store: Pick<typeof cacheRepository, 'takeFromCallBudget' | 'pauseCallBudget' | 'bookTurn'>;
  search: (params: { token: string; windowStartMs: number }) => Promise<RecentChannelMessages>;
  /** Tests only: replaces both this process's clock and the store's. */
  clock?: () => Date;
  random: () => number;
};

const defaultDeps: RecentMessagesDeps = {
  store: cacheRepository,
  // Loaded only when a call is allowed, keeping the Slack SDK off the caller's import graph.
  search: async params => (await import('./searchRecentChannelMessages')).searchRecentChannelMessages(params),
  random: Math.random,
};

/**
 * The signed-in person's recent Slack channel messages, read with their own Slack link: exactly one
 * Slack call, or none when it is not their turn, the workspace's budget is used up or paused, or the
 * shared store cannot answer. Never direct or group messages. Nothing read is stored or logged; the
 * shared counters hold ids and times only. `nextRefreshAt` is when to ask again.
 */
export async function readRecentSlackMessages(
  { userId, authOrigin, lookbackHours }: { userId: string; authOrigin: AuthOrigin; lookbackHours: number },
  deps: RecentMessagesDeps = defaultDeps
): Promise<RecentSlackResult> {
  const { store, clock, random } = deps;
  const nowMs = () => (clock?.() ?? new Date()).getTime();
  const unavailable = (nextTurnAt?: Date): RecentSlackResult => ({
    status: 'unavailable',
    nextRefreshAt: (nextTurnAt ?? new Date(nowMs() + RECENT_MESSAGES_MIN_GAP_MS * (1 + random()))).toISOString(),
  });

  // Only a person's own session may read their Slack, as in resolveSlackAssistant.
  if (authOrigin !== 'session') return { status: 'not_connected' };

  let link;
  let token;
  try {
    link = await loadSlackUserLink(userId);
    if (link.status !== 'connected') return { status: link.status };
    token = decryptToken(link.encryptedUserToken);
  } catch {
    return unavailable();
  }
  if (!token) return { status: 'needs_reconnect' };
  if (!link.installation) return unavailable();

  const { slackAppId, slackTeamId } = link.installation;
  const budget = createSlackCallBudget(link.installation, { store, clock, random });
  const turnsKey = `slack-refresh-turns:${slackAppId}:${slackTeamId}`;
  const waitUntil = async (notBefore: Date): Promise<RecentSlackResult> => {
    const { nextTurnAt } = await withStoreTimeout(
      store.bookTurn(turnsKey, userId, { ...TIMETABLE, rebook: { notBefore } }, clock?.())
    );
    return { status: 'wait', nextRefreshAt: nextTurnAt.toISOString() };
  };

  let turn;
  try {
    turn = await withStoreTimeout(
      store.bookTurn(turnsKey, userId, { ...TIMETABLE, minGapMs: RECENT_MESSAGES_MIN_GAP_MS }, clock?.())
    );
    if (!turn.due) return { status: 'wait', nextRefreshAt: turn.nextTurnAt.toISOString() };
    const grant = await budget.take('background');
    if (!grant.granted) return await waitUntil(grant.retryAt);
  } catch {
    return unavailable();
  }

  const hours = Number.isFinite(lookbackHours) ? lookbackHours : MIN_LOOKBACK_HOURS;
  const windowMs = Math.min(MAX_LOOKBACK_HOURS, Math.max(MIN_LOOKBACK_HOURS, hours)) * HOUR_MS;
  try {
    const { messages, truncated } = await deps.search({ token, windowStartMs: nowMs() - windowMs });
    return {
      status: 'ok',
      workspaceName: link.workspaceName,
      messages,
      truncated,
      nextRefreshAt: turn.nextTurnAt.toISOString(),
    };
  } catch (error) {
    const code = error instanceof SlackAssistantError ? error.code : 'unavailable';
    if (code === 'not_connected' || code === 'missing_scope') return { status: 'needs_reconnect' };
    if (code !== 'rate_limited') return unavailable(turn.nextTurnAt);
    try {
      const { pausedUntil } = await budget.recordRateLimit((error as SlackAssistantError).retryAfterSeconds);
      // Not the turn already booked: that one assumed this read would succeed.
      return await waitUntil(new Date(Math.max(pausedUntil.getTime(), nowMs() + RECENT_MESSAGES_MIN_GAP_MS)));
    } catch {
      return unavailable(turn.nextTurnAt);
    }
  }
}

import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';
import type { SlackAppHome, SlackInstallation } from './slackUserLink';

/** `assistant` is a request a person made and is waiting on; `background` keeps a view fresh. */
export type SlackCallLane = 'assistant' | 'background';

export type SlackCallPolicy = {
  /** Names the counter. Slack limits each API method on its own, so each needs its own policy. */
  name: string;
  /** Calls in any rolling window, all lanes together. */
  maxCalls: number;
  /** The part of `maxCalls` background refresh may use; the rest is always left for people. */
  maxBackgroundCalls: number;
  windowMs: number;
};

/** search.messages is Tier 2 (about 20 a minute per app per workspace); this stays well under it. */
export const SLACK_SEARCH_POLICY: SlackCallPolicy = {
  name: 'search',
  maxCalls: 12,
  maxBackgroundCalls: 5,
  windowMs: 60_000,
};

/**
 * conversations.history and conversations.replies, by where the app is installed
 * (https://docs.slack.dev/reference/methods/conversations.history/).
 * - `own`: Tier 3, 50+ a minute. Exports and the Slack bot read through the same app without being
 *   counted here, so this leaves them room.
 * - `other`: 1 a minute for an app outside the Slack Marketplace. The extra 5 seconds keep two calls
 *   a minute apart at Slack even when the first one is slow to arrive.
 */
const SLACK_READ_LIMITS: Record<SlackAppHome, Omit<SlackCallPolicy, 'name'>> = {
  own: { maxCalls: 30, maxBackgroundCalls: 0, windowMs: 60_000 },
  other: { maxCalls: 1, maxBackgroundCalls: 0, windowMs: 65_000 },
};

/** The wait when Slack says rate limited without saying for how long. */
export const DEFAULT_RETRY_AFTER_SECONDS = 60;
const PAUSE_JITTER_MS = 10_000;
const PAUSE_BACKOFF_MS = 60_000;
const PAUSE_MAX_BACKOFF_MS = 30 * 60_000;
const PAUSE_MEMORY_MS = 15 * 60_000;
const STORE_TIMEOUT_MS = 2_000;

export type SlackCallGrant = { granted: true } | { granted: false; paused: boolean; retryAt: Date };

export type SlackCallBudget = {
  /** Counts one call before it is made. Rejects when the shared store cannot answer. */
  take(lane: SlackCallLane): Promise<SlackCallGrant>;
  /** Pauses every lane, in every process, after Slack answered that the app is rate limited. */
  recordRateLimit(retryAfterSeconds?: number): Promise<{ pausedUntil: Date }>;
};

export type SlackCallBudgetOptions = {
  policy?: SlackCallPolicy;
  store?: Pick<typeof cacheRepository, 'takeFromCallBudget' | 'pauseCallBudget'>;
  /** Tests only: replaces the store's own clock. */
  clock?: () => Date;
  random?: () => number;
};

/** Bounds a store call, so an unreachable store reads as a failure rather than a stalled request. */
export async function withStoreTimeout<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('The Slack call budget store did not answer in time')), STORE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The call budget one Slack app has in one workspace, shared by every person and server process. */
export function createSlackCallBudget(
  { slackAppId, slackTeamId }: Pick<SlackInstallation, 'slackAppId' | 'slackTeamId'>,
  { policy = SLACK_SEARCH_POLICY, store = cacheRepository, clock, random = Math.random }: SlackCallBudgetOptions = {}
): SlackCallBudget {
  const key = `slack-call-budget:${slackAppId}:${slackTeamId}:${policy.name}`;
  return {
    async take(lane) {
      const { granted, paused, retryAt } = await withStoreTimeout(
        store.takeFromCallBudget(
          key,
          {
            lane,
            limit: policy.maxCalls,
            laneLimit: lane === 'background' ? policy.maxBackgroundCalls : policy.maxCalls,
            windowMs: policy.windowMs,
          },
          clock?.()
        )
      );
      return granted ? { granted } : { granted, paused, retryAt };
    },
    async recordRateLimit(retryAfterSeconds) {
      const seconds = retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds : DEFAULT_RETRY_AFTER_SECONDS;
      return withStoreTimeout(
        store.pauseCallBudget(
          key,
          {
            pauseMs: Math.ceil(seconds * 1000 + random() * PAUSE_JITTER_MS),
            backoffMs: PAUSE_BACKOFF_MS,
            maxBackoffMs: PAUSE_MAX_BACKOFF_MS,
            memoryMs: PAUSE_MEMORY_MS,
          },
          clock?.()
        )
      );
    },
  };
}

/** One budget per Slack method the assistant reads messages with. */
export type SlackAssistantBudgets = Record<'search' | 'history' | 'replies', SlackCallBudget>;

export function createSlackAssistantBudgets(
  installation: SlackInstallation,
  options: Omit<SlackCallBudgetOptions, 'policy'> = {}
): SlackAssistantBudgets {
  const readLimits = SLACK_READ_LIMITS[installation.appHome];
  return {
    search: createSlackCallBudget(installation, { ...options, policy: SLACK_SEARCH_POLICY }),
    history: createSlackCallBudget(installation, { ...options, policy: { name: 'history', ...readLimits } }),
    replies: createSlackCallBudget(installation, { ...options, policy: { name: 'replies', ...readLimits } }),
  };
}

/**
 * Makes one counted Slack call for a person who is waiting on it. Out of budget or paused, it fails
 * with the plain-words `rate_limited` answer. When the store cannot answer, the call goes ahead
 * uncounted: Slack's own limit is still the backstop, and the person asked for this.
 */
export async function runAssistantSlackCall<T>(budget: SlackCallBudget, call: () => Promise<T>): Promise<T> {
  const grant = await budget.take('assistant').catch(() => null);
  if (grant && !grant.granted) {
    const waitSeconds = Math.max(1, Math.ceil((grant.retryAt.getTime() - Date.now()) / 1000));
    // Only a pause came from Slack, so only then may the answer say Slack asked for the wait.
    throw new SlackAssistantError('rate_limited', grant.paused ? { retryAfterSeconds: waitSeconds } : undefined);
  }
  try {
    return await call();
  } catch (error) {
    if (error instanceof SlackAssistantError && error.code === 'rate_limited') {
      await budget.recordRateLimit(error.retryAfterSeconds).catch(() => undefined);
    }
    throw error;
  }
}

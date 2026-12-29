import type { AuthOrigin } from '@bike4mind/common';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';
import { cacheRepository } from '@bike4mind/database/models/infra/ops/CacheModel';
import { openPersonSlack } from './openPersonSlack';
import type { SlackChannelLogMessage } from './searchChannelLog';
import type { SlackChannel } from './searchRecentChannelMessages';
import {
  createSlackCallBudget,
  DEFAULT_RETRY_AFTER_SECONDS,
  runAssistantSlackCall,
  type SlackCallBudget,
  type SlackCallBudgetOptions,
} from './slackCallBudget';

export type { SlackChannelLogMessage } from './searchChannelLog';
export type SlackLogChannel = SlackChannel;

type Refused =
  | { status: 'busy'; retryAt: string }
  | { status: 'not_connected' | 'needs_reconnect' | 'workspace_not_installed' }
  | { status: 'unavailable' };

/** Newest first. `more` says the channel holds older messages than these. */
export type SlackChannelLogResult = { status: 'ok'; messages: SlackChannelLogMessage[]; more: boolean } | Refused;
export type SlackLogChannelsResult = { status: 'ok'; channels: SlackLogChannel[] } | Refused;

type Caller = { userId: string; authOrigin: AuthOrigin };
export type SlackChannelLogRequest = Caller & { channel: { id: string; name: string } };
export type SlackLogChannelsRequest = Caller & { channel?: undefined; excludeNames?: readonly string[] };

const MAX_EXCLUDED_NAMES = 20;
const CHANNEL_ID = /^[CG][A-Z0-9]{2,}$/;
/** Letters and digits of any script. Names become search terms, so nothing with a meaning there. */
const CHANNEL_NAME = /^[\p{L}\p{M}\p{N}._-]{1,80}$/u;

// Typed `unknown`: these arrive from a request, and `test` would turn an array into text.
const isChannelName = (name: unknown) => typeof name === 'string' && CHANNEL_NAME.test(name);
const isChannelId = (id: unknown) => typeof id === 'string' && CHANNEL_ID.test(id);

export type ChannelLogDeps = {
  store: NonNullable<SlackCallBudgetOptions['store']>;
  loadSearch: () => Promise<Pick<typeof import('./searchChannelLog'), 'searchChannelLog' | 'searchActiveChannels'>>;
  /** Tests only: replaces both this process's clock and the store's. */
  clock?: () => Date;
  random: () => number;
};

const defaultDeps: ChannelLogDeps = {
  store: cacheRepository,
  // Loaded only when a call is allowed, keeping the Slack SDK off the caller's import graph.
  loadSearch: () => import('./searchChannelLog'),
  random: Math.random,
};

/**
 * One channel's newest messages whatever their age, or without `channel` the channels active in the
 * last 30 days, read with the signed-in person's own Slack link. Exactly one Slack call, or none
 * when the request is refused or the workspace's budget is used up or paused. Call it only for a
 * person who is waiting on the answer. Never direct or group messages. Nothing read is stored or
 * logged. No messages is a normal answer: Slack searches by name, and only the id decides.
 */
export async function readSlackChannelLog(
  request: SlackChannelLogRequest,
  deps?: ChannelLogDeps
): Promise<SlackChannelLogResult>;
export async function readSlackChannelLog(
  request: SlackLogChannelsRequest,
  deps?: ChannelLogDeps
): Promise<SlackLogChannelsResult>;
export async function readSlackChannelLog(
  request: SlackChannelLogRequest | SlackLogChannelsRequest,
  { store, loadSearch, clock, random }: ChannelLogDeps = defaultDeps
): Promise<SlackChannelLogResult | SlackLogChannelsResult> {
  const { channel } = request;
  // A name that cannot be a search term is only not left out; its channel may come back.
  const excludeNames = channel ? [] : (request.excludeNames ?? []).filter(isChannelName).slice(0, MAX_EXCLUDED_NAMES);
  if (channel !== undefined && !(isChannelId(channel?.id) && isChannelName(channel?.name))) {
    return { status: 'unavailable' };
  }

  const link = await openPersonSlack(request);
  if (link.status !== 'connected') return { status: link.status };
  const { token } = link;

  const nowMs = () => (clock?.() ?? new Date()).getTime();
  const shared = createSlackCallBudget(link.installation, { store, clock, random });
  let retryAt: Date | undefined;
  // The error a refusal becomes does not carry the time to ask again, so it is noted here.
  const budget: SlackCallBudget = {
    async take(lane) {
      const grant = await shared.take(lane);
      if (!grant.granted) retryAt = grant.retryAt;
      return grant;
    },
    async recordRateLimit(seconds) {
      const pause = await shared.recordRateLimit(seconds);
      retryAt = pause.pausedUntil;
      return pause;
    },
  };

  try {
    return await runAssistantSlackCall(budget, async () => {
      const search = await loadSearch();
      return channel
        ? { status: 'ok' as const, ...(await search.searchChannelLog({ token, channel })) }
        : {
            status: 'ok' as const,
            channels: await search.searchActiveChannels({ token, excludeNames, nowMs: nowMs() }),
          };
    });
  } catch (error) {
    if (!(error instanceof SlackAssistantError)) return { status: 'unavailable' };
    if (error.code === 'not_connected' || error.code === 'missing_scope') return { status: 'needs_reconnect' };
    if (error.code !== 'rate_limited') return { status: 'unavailable' };
    const waitMs = (error.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) * 1000;
    return { status: 'busy', retryAt: (retryAt ?? new Date(nowMs() + waitMs)).toISOString() };
  }
}

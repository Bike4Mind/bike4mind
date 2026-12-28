/**
 * Limits the refused-request burst warning to one post per source IP per day, unless the source
 * changes a lot. State is one Cache row per source, which expires by itself. Every failure to read
 * or write it posts the warning: a repeat is better than a missed source.
 *
 * A post takes a short claim first and turns it into the day-long one once Slack accepted the
 * message, so an invocation that dies in between only holds its source back for the short claim.
 */
import { createHash, randomUUID } from 'node:crypto';
import { cacheRepository } from '@bike4mind/database';
import { Logger } from '@bike4mind/observability';
import { z } from 'zod';

import { connectRelayDb } from './relayDb';

/** Counted from the last post, not from midnight, so a source active across midnight is one post. */
export const REPOST_AFTER_MS = 24 * 60 * 60_000;
/**
 * Peak 15-minute volume against the peak last posted. Bursts of one unchanged browser client can
 * differ by almost 3 times, so a smaller multiple would post ordinary variation.
 */
export const VOLUME_CHANGE_FACTOR = 3;
/**
 * Share of the source's requests that go to paths it was not posted for. A share, not a number of
 * paths: each burst of an ordinary web client brings many new paths that carry few of its requests.
 */
export const PATH_CHANGE_SHARE = 0.5;
/**
 * A post can go out before its 15-minute window has filled, and then a steady source still climbs.
 * For this long the volume test also needs a busier minute, and a repeat raises the posted peak.
 */
export const SETTLING_MS = 15 * 60_000;
/**
 * Shorter than the minute Lambda waits before it retries a failed invocation, so the retry can post.
 * Longer than the lookups and the Slack call between the claim and settling it.
 */
export const POSTING_CLAIM_MS = 45_000;
/** Outlasts any alarm; the row is normally deleted by the alarm's own recovery. */
const QUIET_ALARM_MS = 7 * 24 * 60 * 60_000;
/** Paths are route templates, so this is far above what one source reaches. */
const REMEMBERED_PATHS = 500;
const DB_TIMEOUT_MS = 2_000;
const KEY_PREFIX = 'refused-request-warning';

export interface RefusedRequestSource {
  ip: string;
  /** Most refused requests in any 15 minutes of the report window. */
  peak: number;
  /** Most refused requests in any one minute: the source's rate, whatever part of a window it filled. */
  busiestMinute: number;
  /** Requests per path; undefined when the path report could not be read. */
  paths?: ReadonlyMap<string, number>;
}

export type PostVerdict =
  | { post: true; reason: 'new' | 'store-unavailable'; claim?: PostClaim }
  | { post: true; reason: 'volume' | 'paths'; change: string; claim: PostClaim }
  /** `postedAt` is when the source was last posted, or claimed for a post, in epoch ms. */
  | { post: false; reason: 'repeat' | 'claimed-elsewhere'; postedAt: number };

export interface PostClaim {
  key: string;
  record: PostRecord;
  /** What this claim replaced; put back when the post fails. */
  previous?: PostRecord;
}

const postRecordSchema = z.object({
  token: z.string(),
  state: z.enum(['posting', 'posted']),
  peak: z.number(),
  busiestMinute: z.number(),
  paths: z.array(z.string()),
  at: z.number(),
});
type PostRecord = z.infer<typeof postRecordSchema>;

export type PostLimitStore = Pick<
  typeof cacheRepository,
  'claimDedup' | 'casUpdateDedup' | 'casDeleteDedup' | 'readDedup' | 'createOrUpdate' | 'deleteByKey'
>;

/** Hashed so the row holds no raw address, like the API probe detector's keys. */
export const sourceKey = (ip: string) =>
  `${KEY_PREFIX}:ip:${createHash('sha256').update(ip).digest('hex').slice(0, 32)}`;
const quietAlarmKey = (alarmName: string) => `${KEY_PREFIX}:quiet:${alarmName}`;

const errorReason = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type SourceChange = { reason: 'volume' | 'paths'; change: string };

/** Whether a higher peak only means that the window has filled since the post, at an unchanged rate. */
const isStillFilling = (
  posted: Pick<PostRecord, 'busiestMinute' | 'at'>,
  source: RefusedRequestSource,
  now: number
): boolean => now - posted.at <= SETTLING_MS && source.busiestMinute < posted.busiestMinute * VOLUME_CHANGE_FACTOR;

/** How the source differs from what was last posted about it, or undefined when it is a repeat. */
export function describeChange(
  posted: Pick<PostRecord, 'peak' | 'busiestMinute' | 'paths' | 'at'>,
  source: RefusedRequestSource,
  now: number
): SourceChange | undefined {
  if (source.peak >= posted.peak * VOLUME_CHANGE_FACTOR && !isStillFilling(posted, source, now)) {
    return { reason: 'volume', change: `up to ${source.peak} in 15 minutes, from ${posted.peak} when last posted` };
  }
  // No remembered paths means the path report failed or did not reach this source at the last post.
  if (!source.paths?.size || posted.paths.length === 0) return undefined;
  const known = new Set(posted.paths);
  let total = 0;
  let unseen = 0;
  for (const [path, count] of source.paths) {
    total += count;
    if (!known.has(path)) unseen += count;
  }
  if (total === 0 || unseen / total < PATH_CHANGE_SHARE) return undefined;
  return {
    reason: 'paths',
    change: `${Math.round((unseen / total) * 100)}% of its requests go to paths not seen when last posted`,
  };
}

function postingRecord(source: RefusedRequestSource, now: number, previous?: PostRecord): PostRecord {
  return {
    token: randomUUID(),
    state: 'posting',
    // The union and the maximum, so going back to an earlier pattern is not a second change.
    peak: Math.max(source.peak, previous?.peak ?? 0),
    busiestMinute: Math.max(source.busiestMinute, previous?.busiestMinute ?? 0),
    paths: [...new Set([...(source.paths?.keys() ?? []), ...(previous?.paths ?? [])])].slice(0, REMEMBERED_PATHS),
    at: now,
  };
}

/** Decides whether the source is posted now, and claims it when it is. Never throws. */
export async function claimPost(
  source: RefusedRequestSource,
  store: PostLimitStore = cacheRepository
): Promise<PostVerdict> {
  const key = sourceKey(source.ip);
  try {
    await connectRelayDb(DB_TIMEOUT_MS);
    const now = Date.now();
    const record = postingRecord(source, now);
    const { claimed, existingData } = await store.claimDedup(key, record, POSTING_CLAIM_MS);
    if (claimed) return { post: true, reason: 'new', claim: { key, record } };

    const previous = postRecordSchema.parse(existingData);
    if (previous.state === 'posting') return { post: false, reason: 'claimed-elsewhere', postedAt: previous.at };
    const change = describeChange(previous, source, now);
    if (!change) {
      if (source.peak > previous.peak && isStillFilling(previous, source, now)) {
        // No TTL and the same token: the day still counts from the post, and a change claim wins.
        await store.casUpdateDedup(key, 'token', previous.token, { ...previous, peak: source.peak });
      }
      return { post: false, reason: 'repeat', postedAt: previous.at };
    }

    const changed = postingRecord(source, now, previous);
    // Compared on the token, so of two invocations that saw the same change only one posts it.
    const won = await store.casUpdateDedup(key, 'token', previous.token, changed, POSTING_CLAIM_MS);
    if (!won) return { post: false, reason: 'claimed-elsewhere', postedAt: now };
    return { post: true, ...change, claim: { key, record: changed, previous } };
  } catch (error) {
    Logger.warn('refused-request-warning-limit-unavailable', { clientIp: source.ip, error: errorReason(error) });
    return { post: true, reason: 'store-unavailable' };
  }
}

/**
 * Keeps a claim for the day once its message is out, or gives it back so a retry can post. Never
 * throws: a claim that cannot be settled lapses after POSTING_CLAIM_MS.
 */
export async function settlePost(
  claim: PostClaim,
  delivered: boolean,
  store: PostLimitStore = cacheRepository
): Promise<void> {
  const { key, record, previous } = claim;
  try {
    if (delivered) {
      const posted: PostRecord = { ...record, state: 'posted' };
      await store.casUpdateDedup(key, 'token', record.token, posted, REPOST_AFTER_MS);
      return;
    }
    const remainingMs = previous ? previous.at + REPOST_AFTER_MS - Date.now() : 0;
    if (previous && remainingMs > 0) {
      await store.casUpdateDedup(key, 'token', record.token, previous, remainingMs);
    } else {
      await store.casDeleteDedup(key, 'token', record.token);
    }
  } catch (error) {
    Logger.warn('refused-request-warning-claim-not-settled', { delivered, error: errorReason(error) });
  }
}

/** Remembers that the alarm fired without a post, so its recovery is not announced either. */
export async function markAlarmQuiet(alarmName: string, store: PostLimitStore = cacheRepository): Promise<void> {
  try {
    await store.createOrUpdate({
      key: quietAlarmKey(alarmName),
      result: { quiet: true },
      expiresAt: new Date(Date.now() + QUIET_ALARM_MS),
    });
  } catch (error) {
    Logger.warn('refused-request-warning-quiet-not-saved', { error: errorReason(error) });
  }
}

export async function clearAlarmQuiet(alarmName: string, store: PostLimitStore = cacheRepository): Promise<void> {
  try {
    await connectRelayDb(DB_TIMEOUT_MS);
    await store.deleteByKey(quietAlarmKey(alarmName));
  } catch (error) {
    Logger.warn('refused-request-warning-quiet-not-cleared', { error: errorReason(error) });
  }
}

/** Whether the alarm that is now recovering was never posted. False when the store cannot say. */
export async function wasAlarmQuiet(alarmName: string, store: PostLimitStore = cacheRepository): Promise<boolean> {
  try {
    await connectRelayDb(DB_TIMEOUT_MS);
    const quiet = (await store.readDedup(quietAlarmKey(alarmName))) !== null;
    if (quiet) await store.deleteByKey(quietAlarmKey(alarmName));
    return quiet;
  } catch (error) {
    Logger.warn('refused-request-warning-quiet-unreadable', { error: errorReason(error) });
    return false;
  }
}

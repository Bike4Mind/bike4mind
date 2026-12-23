import type { Request } from 'express';
import { z } from 'zod';
import { hasDeveloperUserTag, OVERWATCH_UNKNOWN_SESSION_ID } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { emitProductEvent, HOST_PRODUCT_ID } from '@bike4mind/server-utils/analytics/emitActiveEvent';
import { INTERNAL_MARK, laneMetadata } from '@bike4mind/server-utils/analytics/lane';
import { requestHasEntitlement, type EntitlementRequest } from '@bike4mind/server-utils/entitlements/index';
import { entitlementsForEmail, entitlementsForTags } from '@bike4mind/server-utils/lib/entitlements/registry';
import { cleanLandingPath, PATH_SECRET_PLACEHOLDER } from './visitLanding';
import { readVisitId } from './visitSession';

// The log-event route's bridge to Overwatch's Rounds, a quest game for the team: a quest card names
// an event, by default this one with a `metadata.feature`, and Overwatch checks the card off when the
// player's own event arrives. Forwarding the route's UI actions lets a card name any of them as its
// feature with no change here. The quest-page route does the same for the pages a player opens, so a
// card can name any page (`page_<name>`) with no change here either.

/** The event a Rounds card waits for unless it names another. */
export const QUEST_FEATURE_EVENT = 'quest_feature_used';

/** The user tag that opens Rounds. */
const ROUNDS_USER_TAG = 'rounds';

/**
 * The staff grant: the entitlement every staff member plays Rounds with. Overwatch declares it as a
 * staff entitlement, so the registry gives it to each user whose verified email is on a staff domain.
 */
const ROUNDS_ENTITLEMENT = 'rounds:play';

/** One event per user and feature per this long (ms), per server instance: a card needs only one. */
const QUEST_FEATURE_THROTTLE_MS = 10 * 60 * 1000;

/** The most (user, feature) pairs the throttle holds. Rounds is for the team, so this is never near. */
export const QUEST_FEATURE_THROTTLE_MAX = 1_000;

/** A feature as Overwatch takes a card's feature key: lowercase letters, digits and underscores. */
const QUEST_FEATURE_PATTERN = /^[a-z0-9_]{1,64}$/;

/**
 * This event's metadata fields, in the shape the emitter's metadata allowlist takes as
 * `metadataFields`. That allowlist keeps only declared fields, and the host's own vocabulary takes
 * `feature` only as first_value's `'chat'`, so without this every quest event would lose its
 * feature. The shared marks (`internal`, `lane`) are the emitter's to validate. An emitter without
 * the allowlist ignores it.
 */
export const QUEST_FEATURE_METADATA_FIELDS = { feature: z.string().regex(QUEST_FEATURE_PATTERN) } as const;

// `${userId}:${feature}` -> when it was last sent (ms). Module scope, so every request this instance
// serves shares it. A send re-inserts its key, so iteration order is oldest send first.
const lastSent = new Map<string, number>();

/** Test-only: clear the throttle between cases. */
export function __resetQuestFeatureThrottle(): void {
  lastSent.clear();
}

/**
 * Whether this request may send `quest_feature_used`, and claims the slot when it may. Claimed
 * before the emit, so two requests in flight together send one event. A full map drops its oldest
 * entry, which at worst lets that pair send again early.
 */
function claimThrottleSlot(key: string, now: number): boolean {
  const at = lastSent.get(key);
  if (at !== undefined && now - at < QUEST_FEATURE_THROTTLE_MS) return false;
  lastSent.delete(key);
  if (lastSent.size >= QUEST_FEATURE_THROTTLE_MAX) {
    const oldest = lastSent.keys().next().value;
    if (oldest !== undefined) lastSent.delete(oldest);
  }
  lastSent.set(key, now);
  return true;
}

/**
 * Whether the request's user plays Rounds. Must stay in step with Overwatch's own Rounds gate,
 * `requestHasRoundsAccess`, which the `/rounds` page's `requireFeatureTag` and `requireEntitlement`
 * also match: a human session only (an API key is refused whoever owns it), whose user is an admin,
 * carries a developer tag (`hasDeveloperUserTag`, case-sensitive), carries the `rounds` tag compared
 * lowercased and never trimmed, or holds the staff grant (`rounds:play`). Nobody else's UI actions
 * are forwarded.
 *
 * The grant is asked last, of the entitlement resolver (`requestHasEntitlement`, memoized on the
 * request), as Overwatch's gate asks it: the checks before it read nothing, and the resolver reads
 * the user's subscriptions. It asks for that key alone, so `overwatch:pro` doesn't open Rounds, and
 * a staff email that isn't verified holds nothing from the staff grant (the resolver's rule).
 *
 * The resolver is asked only for a user who could hold the grant (mayHoldRoundsGrant), so the
 * log-event route, which every user's every UI action posts to, reads nothing for anyone else.
 *
 * Every caller must `await` it: a Promise left in an `if` is always truthy, and tsc does not flag
 * the negated form (`!hasRoundsAccess(req)`), which would forward every user's actions.
 */
export async function hasRoundsAccess(req: EntitlementRequest & { apiKeyInfo?: unknown }): Promise<boolean> {
  if (req.apiKeyInfo) return false;
  const user = req.user;
  if (!user) return false;
  return (
    !!user.isAdmin ||
    hasDeveloperUserTag(user.tags) ||
    (user.tags ?? []).some(tag => tag.toLowerCase() === ROUNDS_USER_TAG) ||
    (mayHoldRoundsGrant(user) && (await requestHasEntitlement(req, ROUNDS_ENTITLEMENT)))
  );
}

/**
 * Whether the user could hold the staff grant, read from the user alone: by the registry's own rules
 * for the two ways it is given out, a verified email on a staff domain (`entitlementsForEmail`, the
 * domain grant the staff domains feed) or a `rounds:play` tag (`entitlementsForTags`, the tag
 * passthrough, which compares trimmed and lowercased). No domain is read or written here.
 *
 * It fails closed: were a subscription, a partner rule or an implied entitlement ever to confer the
 * key, those users would send nothing until this learns that way too. A missed card event costs less
 * than a read on every UI action of every user.
 */
function mayHoldRoundsGrant(user: NonNullable<EntitlementRequest['user']>): boolean {
  return (
    entitlementsForEmail(user.email, user.emailVerified).has(ROUNDS_ENTITLEMENT) ||
    entitlementsForTags(user.tags ?? []).has(ROUNDS_ENTITLEMENT)
  );
}

/**
 * The `metadata.feature` for a UI event type: lowercased, each run of anything but a letter or digit
 * made one underscore, and none left at either end. `'AI Image Generated'` is `ai_image_generated`,
 * `'Auto-Named Session Started'` is `auto_named_session_started`, and a snake-case type is unchanged.
 * Quest cards name features by this value, so it must not change for any type that exists.
 */
export function questFeatureName(type: string): string {
  return type
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/** The page name of the app's home, `/`, which has no first segment to name it. */
const QUEST_HOME_PAGE = 'home';

/**
 * The `metadata.feature` for a page of the app: `page_` and the path's first segment, named as
 * questFeatureName names a type, or `page_home` for `/`. `/lakes/<id>` is `page_lakes` and
 * `/data-lakes` is `page_data_lakes`. Only the first segment counts, so no id or sub-page ever
 * reaches a name, and a card names a whole area of the app.
 *
 * The path is cleaned first, as the page beacons' are (cleanLandingPath). Undefined when the cleaner
 * refuses it, when its first segment holds a run the cleaner replaced as secret-shaped, or when the name
 * would not be a feature a card can name (QUEST_FEATURE_PATTERN, so a first segment of at most 59
 * characters).
 */
export function questPageFeature(rawPath: unknown): string | undefined {
  const path = cleanLandingPath(rawPath);
  if (path === undefined) return undefined;
  if (path === '/') return `page_${QUEST_HOME_PAGE}`;
  const first = path.split('/')[1] ?? '';
  if (first.includes(PATH_SECRET_PLACEHOLDER)) return undefined;
  const name = questFeatureName(first);
  if (name === '') return undefined;
  const feature = `page_${name}`;
  return QUEST_FEATURE_PATTERN.test(feature) ? feature : undefined;
}

/**
 * Forwards a UI action the log-event route has recorded to Overwatch as `quest_feature_used`, for a
 * Rounds player only (hasRoundsAccess). Sent under the host product, with the user's pseudonym and
 * the request's visit, as core's other Overwatch events are, plus the account's lane marks and
 * `internal: true` whatever the lane: these events exist only for Rounds.
 *
 * Every type the route accepts is forwarded, so its type check is the only filter. A player can post
 * a type without doing the action, as with any event a browser sends.
 *
 * At most once per user and feature per QUEST_FEATURE_THROTTLE_MS on this instance, so a busy
 * player cannot use up the ingest rate limit the host key's other events share.
 *
 * Never throws: a failure, the gate's read included, is logged and dropped. Awaited by the route, as
 * the funnel's emits are, so nothing runs on after the response; the emitter's own timeout bounds the
 * wait.
 */
export async function forwardQuestFeature(
  req: Pick<Request, 'user' | 'apiKeyInfo' | 'headers'>,
  type: string,
  now: number = Date.now()
): Promise<void> {
  await forwardQuest(req, () => questFeatureName(type), now);
}

/**
 * Forwards a page a Rounds player opened, posted by the quest-page route, as `quest_feature_used`
 * with its page's feature (questPageFeature), so a card can ask someone to open a page. The same
 * gate, throttle (per user and page), pseudonym, marks and failure handling as forwardQuestFeature.
 *
 * A visit proves the page was opened, not that its feature was used, and a player can post a page
 * they never opened, as with any action a browser reports.
 */
export async function forwardQuestPage(
  req: Pick<Request, 'user' | 'apiKeyInfo' | 'headers'>,
  path: string,
  now: number = Date.now()
): Promise<void> {
  await forwardQuest(req, () => questPageFeature(path), now);
}

/**
 * Sends `quest_feature_used` with the feature `featureOf` names, for a Rounds player only, at most
 * once per user and feature per QUEST_FEATURE_THROTTLE_MS. The feature is worked out inside the
 * guard, after the gate, so nothing about it can throw past this.
 */
async function forwardQuest(
  req: Pick<Request, 'user' | 'apiKeyInfo' | 'headers'>,
  featureOf: () => string | undefined,
  now: number
): Promise<void> {
  try {
    const user = req.user;
    if (!user || !(await hasRoundsAccess(req))) return;
    const feature = featureOf();
    if (feature === undefined || !QUEST_FEATURE_PATTERN.test(feature)) return;
    if (!claimThrottleSlot(`${user.id}:${feature}`, now)) return;
    // Built apart from the call so `metadataFields` passes type checks against an emitter that does
    // not declare it yet.
    const options = {
      productId: HOST_PRODUCT_ID,
      event: QUEST_FEATURE_EVENT,
      userId: user.id,
      sessionId: readVisitId(req.headers.cookie) ?? OVERWATCH_UNKNOWN_SESSION_ID,
      metadata: { feature, ...laneMetadata(user), [INTERNAL_MARK]: true },
      metadataFields: QUEST_FEATURE_METADATA_FIELDS,
    };
    await emitProductEvent(options);
  } catch (err) {
    Logger.warn('[b4m-analytics] quest feature not forwarded', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

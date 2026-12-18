import { useEffect } from 'react';
import { useRouterState } from '@tanstack/react-router';
import type { IUserDocument } from '@bike4mind/common';
import { api } from '@client/app/contexts/ApiContext';
import { useUser } from '@client/app/contexts/UserContext';
import { useEntitlements } from '@client/app/hooks/data/entitlements';
import { useIsFullyAuthenticated } from '@client/app/hooks/useAccessToken';
import { userIsDeveloper } from '@client/app/utils/user';

// The pages a Rounds player opens, for their quest cards: a card can ask someone to open a page
// (`page_lakes`), and the server forwards each page posted here to Overwatch as a card event
// (pages/api/analytics/quest-page.ts). The page beacons can't carry it: they are anonymous by design.

const QUEST_PAGE_PATH = '/api/analytics/quest-page';

/** The user tag that opens Rounds, compared lowercased and never trimmed, as the server compares it. */
const ROUNDS_USER_TAG = 'rounds';

/** The staff grant: the entitlement every staff member plays Rounds with. */
const ROUNDS_ENTITLEMENT = 'rounds:play';

/**
 * How long this tab waits before posting the same page area again (ms). The server's throttle, one
 * event per person and page every ten minutes, is the real limit; this only saves requests it would
 * drop.
 */
export const QUEST_PAGE_REPOST_MS = 10 * 60 * 1000;

// `${userId}:${first segment}` -> when this tab last posted it (ms). Module scope, so one per tab.
const lastPosted = new Map<string, number>();

/** Test-only: forget what this tab has posted. */
export function __resetQuestPageVisits(): void {
  lastPosted.clear();
}

/**
 * Whether the user plays Rounds, by what the client already knows: an admin, a developer tag, the
 * `rounds` tag, or `rounds:play` among their entitlements. The server checks again before it sends
 * anything, so this only keeps everyone else from making the call.
 */
export function playsRounds(user: IUserDocument, entitlements: readonly string[] | undefined): boolean {
  return (
    !!user.isAdmin ||
    userIsDeveloper(user) ||
    (user.tags ?? []).some(tag => tag.toLowerCase() === ROUNDS_USER_TAG) ||
    (entitlements ?? []).includes(ROUNDS_ENTITLEMENT)
  );
}

/**
 * Posts the page's first segment (`/lakes` for `/lakes/<id>`, `/` for home), at most once per user and
 * segment per QUEST_PAGE_REPOST_MS in this tab. Only the first segment names a page, so nothing after
 * it, ids included, is sent. Fire and forget: nothing waits on it, and a failure is dropped and
 * frees the segment to be posted again.
 */
export function postQuestPage(userId: string, pathname: string, now: number = Date.now()): void {
  const segment = pathname.split('/')[1] ?? '';
  const key = `${userId}:${segment}`;
  const at = lastPosted.get(key);
  if (at !== undefined && now - at < QUEST_PAGE_REPOST_MS) return;
  lastPosted.set(key, now);
  void api.post(QUEST_PAGE_PATH, { path: `/${segment}` }).catch(() => {
    // Best-effort, as the page beacons: a lost page must never reach the player. Give the area back,
    // so a passing failure (a 401 while the token refreshes, a network blip) doesn't hold it for the
    // whole window, unless a later post has claimed it since.
    if (lastPosted.get(key) === now) lastPosted.delete(key);
  });
}

/**
 * Posts each page the router settles on, for a Rounds player with a restored session. A tab opened
 * fresh (a card's Go) posts its first page once the session is back and the page has settled.
 *
 * A player through the staff grant alone is known only by their entitlements. The app shell asks for
 * them on every page inside it, but nothing does on a page outside it, which is where a card's Go can
 * land in a fresh tab. So this asks too, but only for a signed-in user who isn't already a player as
 * an admin, a developer or by the `rounds` tag, since only their play turns on the grant. It is the
 * shell's query, so inside the shell it adds no request, and outside it at most one per its stale
 * time. Once they arrive, the page the player is on is posted, a landing outside the shell included.
 *
 * Not gated on analytics consent, as the server's Rounds forward isn't: see quest-page.ts.
 */
export function useQuestPageVisits(): void {
  const currentUser = useUser(state => state.currentUser);
  const isFullyAuthenticated = useIsFullyAuthenticated();
  const needsGrant = isFullyAuthenticated && !!currentUser && !playsRounds(currentUser, undefined);
  const { data: entitlements } = useEntitlements({ enabled: needsGrant });
  const pathname = useRouterState({ select: state => state.resolvedLocation?.pathname });

  const userId = isFullyAuthenticated && currentUser && playsRounds(currentUser, entitlements) ? currentUser.id : null;

  useEffect(() => {
    if (userId !== null && pathname !== undefined) postQuestPage(userId, pathname);
  }, [userId, pathname]);
}

/**
 * useQuestPageVisits as a component that renders nothing, so the router's root can mount it without
 * re-rendering its pages each time the user, the session or the entitlements change.
 */
export function QuestPageVisits(): null {
  useQuestPageVisits();
  return null;
}

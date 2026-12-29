import { z } from 'zod';
import { IBaseEvent } from '../../../types';

export enum ExploreEvents {
  EXPLORE_VIEWED = 'Explore Viewed',
  EXPLORE_QUICK_LOOK_OPENED = 'Explore Quick Look Opened',
  EXPLORE_PAGE_OPENED = 'Explore Page Opened',
  EXPLORE_SEARCHED = 'Explore Searched',
  /** Written by the server only: a page entered or left Explore. */
  EXPLORE_LISTING_CHANGED = 'Explore Listing Changed',
  EXPLORE_SUGGESTION_SHOWN = 'Explore Suggestion Shown',
  EXPLORE_SUGGESTION_REVIEWED = 'Explore Suggestion Reviewed',
  /** Written by the server only: a suggestion was published, dismissed or brought back. */
  EXPLORE_SUGGESTION_ANSWERED = 'Explore Suggestion Answered',
}

/**
 * The view someone was on. Apart from the API's tabs (ExploreTabSchema) on purpose: a view that shows
 * several lists has no tab of its own to report.
 */
export const EXPLORE_VIEWS = ['discover', 'team', 'trending', 'new', 'views'] as const;
export type ExploreView = (typeof EXPLORE_VIEWS)[number];
const view = z.enum(EXPLORE_VIEWS);

/** What a page was opened from. `team_shelf` is Discover's team section. `spotlight` is no longer sent; stored events have it. */
export const EXPLORE_OPEN_SOURCES = ['card', 'spotlight', 'quick_look', 'team_shelf', 'stage'] as const;
export type ExploreOpenSource = (typeof EXPLORE_OPEN_SOURCES)[number];

/** Why a listing changed. Only `owner` is a choice; the rest follow from another change to the page. */
export const EXPLORE_LISTING_REASONS = ['owner', 'manager', 'not_public', 'owner_changed'] as const;
export type ExploreListingReason = (typeof EXPLORE_LISTING_REASONS)[number];

/** Where a suggestion to publish an artifact appeared: the row on Discover or the foot of the artifact panel. */
export const EXPLORE_SUGGESTION_SURFACES = ['explore', 'artifact'] as const;
export type ExploreSuggestionSurface = (typeof EXPLORE_SUGGESTION_SURFACES)[number];
/** No artifact id or title: the report counts suggestions, never which ones. */
const suggestion = z.strictObject({ surface: z.enum(EXPLORE_SUGGESTION_SURFACES) });

export type ExploreSuggestionAnswer = 'published' | 'dismissed' | 'undone';

const publicId = z.string().min(1).max(64);

/**
 * What a client may send with each Explore event. Strict, so search text or any other unlisted field is
 * refused rather than stored.
 */
export const EXPLORE_CLIENT_EVENT_METADATA = {
  [ExploreEvents.EXPLORE_VIEWED]: z.strictObject({ tab: view }),
  [ExploreEvents.EXPLORE_QUICK_LOOK_OPENED]: z.strictObject({ publicId, tab: view }),
  [ExploreEvents.EXPLORE_PAGE_OPENED]: z.strictObject({
    publicId,
    tab: view,
    source: z.enum(EXPLORE_OPEN_SOURCES),
  }),
  [ExploreEvents.EXPLORE_SEARCHED]: z.strictObject({ resultCount: z.number().int().min(0).max(1_000_000) }),
  [ExploreEvents.EXPLORE_SUGGESTION_SHOWN]: suggestion,
  [ExploreEvents.EXPLORE_SUGGESTION_REVIEWED]: suggestion,
} as const;

export type ExploreClientEvent = keyof typeof EXPLORE_CLIENT_EVENT_METADATA;

export const isExploreClientEvent = (type: string): type is ExploreClientEvent =>
  Object.hasOwn(EXPLORE_CLIENT_EVENT_METADATA, type);

/** What is counted for signed-out visitors: daily totals only, never who or which page. */
export const EXPLORE_PUBLIC_METRICS = ['visit', 'page_open', 'signup_click'] as const;
export type ExplorePublicMetric = (typeof EXPLORE_PUBLIC_METRICS)[number];

/** Strict, so a page id, search text or anything else about the visitor is refused. */
export const ExplorePublicEventSchema = z.strictObject({ metric: z.enum(EXPLORE_PUBLIC_METRICS) });

interface IExploreViewedEvent extends IBaseEvent {
  type: ExploreEvents.EXPLORE_VIEWED;
  metadata: z.infer<(typeof EXPLORE_CLIENT_EVENT_METADATA)[ExploreEvents.EXPLORE_VIEWED]>;
}

interface IExploreQuickLookOpenedEvent extends IBaseEvent {
  type: ExploreEvents.EXPLORE_QUICK_LOOK_OPENED;
  metadata: z.infer<(typeof EXPLORE_CLIENT_EVENT_METADATA)[ExploreEvents.EXPLORE_QUICK_LOOK_OPENED]>;
}

interface IExplorePageOpenedEvent extends IBaseEvent {
  type: ExploreEvents.EXPLORE_PAGE_OPENED;
  metadata: z.infer<(typeof EXPLORE_CLIENT_EVENT_METADATA)[ExploreEvents.EXPLORE_PAGE_OPENED]>;
}

interface IExploreSearchedEvent extends IBaseEvent {
  type: ExploreEvents.EXPLORE_SEARCHED;
  metadata: z.infer<(typeof EXPLORE_CLIENT_EVENT_METADATA)[ExploreEvents.EXPLORE_SEARCHED]>;
}

interface IExploreListingChangedEvent extends IBaseEvent {
  type: ExploreEvents.EXPLORE_LISTING_CHANGED;
  metadata: { publicId: string; change: 'added' | 'removed'; reason: ExploreListingReason };
}

interface IExploreSuggestionSeenEvent extends IBaseEvent {
  type: ExploreEvents.EXPLORE_SUGGESTION_SHOWN | ExploreEvents.EXPLORE_SUGGESTION_REVIEWED;
  metadata: z.infer<typeof suggestion>;
}

interface IExploreSuggestionAnsweredEvent extends IBaseEvent {
  type: ExploreEvents.EXPLORE_SUGGESTION_ANSWERED;
  metadata: { answer: ExploreSuggestionAnswer };
}

export type ExploreEventPayload =
  | IExploreViewedEvent
  | IExploreQuickLookOpenedEvent
  | IExplorePageOpenedEvent
  | IExploreSearchedEvent
  | IExploreListingChangedEvent
  | IExploreSuggestionSeenEvent
  | IExploreSuggestionAnsweredEvent;

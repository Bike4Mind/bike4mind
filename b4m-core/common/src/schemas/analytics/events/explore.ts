import { z } from 'zod';
import { IBaseEvent } from '../../../types';
import { ExploreTabSchema } from '../../explore';

export enum ExploreEvents {
  EXPLORE_VIEWED = 'Explore Viewed',
  EXPLORE_QUICK_LOOK_OPENED = 'Explore Quick Look Opened',
  EXPLORE_PAGE_OPENED = 'Explore Page Opened',
  EXPLORE_SEARCHED = 'Explore Searched',
  /** Written by the server only: a page entered or left Explore. */
  EXPLORE_LISTING_CHANGED = 'Explore Listing Changed',
}

export const EXPLORE_OPEN_SOURCES = ['card', 'spotlight', 'quick_look'] as const;
export type ExploreOpenSource = (typeof EXPLORE_OPEN_SOURCES)[number];

/** Why a listing changed. Only `owner` is a choice; the rest follow from another change to the page. */
export const EXPLORE_LISTING_REASONS = ['owner', 'manager', 'not_public', 'owner_changed'] as const;
export type ExploreListingReason = (typeof EXPLORE_LISTING_REASONS)[number];

const publicId = z.string().min(1).max(64);

/**
 * What a client may send with each Explore event. Strict, so search text or any other unlisted field is
 * refused rather than stored.
 */
export const EXPLORE_CLIENT_EVENT_METADATA = {
  [ExploreEvents.EXPLORE_VIEWED]: z.strictObject({ tab: ExploreTabSchema }),
  [ExploreEvents.EXPLORE_QUICK_LOOK_OPENED]: z.strictObject({ publicId, tab: ExploreTabSchema }),
  [ExploreEvents.EXPLORE_PAGE_OPENED]: z.strictObject({
    publicId,
    tab: ExploreTabSchema,
    source: z.enum(EXPLORE_OPEN_SOURCES),
  }),
  [ExploreEvents.EXPLORE_SEARCHED]: z.strictObject({ resultCount: z.number().int().min(0).max(1_000_000) }),
} as const;

export type ExploreClientEvent = keyof typeof EXPLORE_CLIENT_EVENT_METADATA;

export const isExploreClientEvent = (type: string): type is ExploreClientEvent =>
  Object.hasOwn(EXPLORE_CLIENT_EVENT_METADATA, type);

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

export type ExploreEventPayload =
  | IExploreViewedEvent
  | IExploreQuickLookOpenedEvent
  | IExplorePageOpenedEvent
  | IExploreSearchedEvent
  | IExploreListingChangedEvent;

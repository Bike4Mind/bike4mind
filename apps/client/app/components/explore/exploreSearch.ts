import {
  EXPLORE_SEARCH_MAX_LENGTH,
  EXPLORE_TAG_MAX_LENGTH,
  ExplorePeriodSchema,
  ExploreReactionTypeSchema,
  ExploreTabSchema,
  type ExplorePeriod,
  type ExploreReactionType,
  type ExploreTab,
} from '@bike4mind/common';
import type { z } from 'zod';

/** The Explore page's URL state. Absent means the default (Trending, today, no lens, no filter). */
export type ExploreSearch = {
  tab?: ExploreTab;
  period?: ExplorePeriod;
  lens?: ExploreReactionType;
  tag?: string;
  q?: string;
};

/** The /explore route's id in the router: a child of the app layout. */
export const EXPLORE_ROUTE_ID = '/layout/explore';

export const DEFAULT_EXPLORE_TAB: ExploreTab = 'trending';
export const DEFAULT_EXPLORE_PERIOD: ExplorePeriod = 'day';

/** Trending and Most viewed rank by a period. New and Your team list newest first, where a period means nothing. */
export function isRankedTab(tab: ExploreTab = DEFAULT_EXPLORE_TAB): boolean {
  return tab === 'trending' || tab === 'views';
}

function validOne<T extends string>(raw: unknown, schema: z.ZodType<T>): T | undefined {
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function validText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  return text && text.length <= maxLength ? text : undefined;
}

/** Route `validateSearch`: keeps known values, drops the rest, so a stale or hand-edited link still opens. */
export function validateExploreSearch(search: Record<string, unknown>): ExploreSearch {
  return {
    tab: validOne(search.tab, ExploreTabSchema),
    period: validOne(search.period, ExplorePeriodSchema),
    lens: validOne(search.lens, ExploreReactionTypeSchema),
    tag: validText(search.tag, EXPLORE_TAG_MAX_LENGTH),
    q: validText(search.q, EXPLORE_SEARCH_MAX_LENGTH),
  };
}

/** Drops empty and default values so the URL only carries what the user chose. */
export function compactExploreSearch(search: ExploreSearch): ExploreSearch {
  const compact: ExploreSearch = {};
  if (search.tab && search.tab !== DEFAULT_EXPLORE_TAB) compact.tab = search.tab;
  if (search.period && search.period !== DEFAULT_EXPLORE_PERIOD && isRankedTab(search.tab)) {
    compact.period = search.period;
  }
  if (search.lens) compact.lens = search.lens;
  if (search.tag?.trim()) compact.tag = search.tag.trim();
  if (search.q?.trim()) compact.q = search.q.trim();
  return compact;
}

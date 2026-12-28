import {
  EXPLORE_SEARCH_MAX_LENGTH,
  EXPLORE_TAG_MAX_LENGTH,
  EXPLORE_VIEWS,
  ExplorePeriodSchema,
  ExploreReactionTypeSchema,
  type ExplorePeriod,
  type ExploreReactionType,
  type ExploreTab,
  type ExploreView,
} from '@bike4mind/common';
import { z } from 'zod';

/** The Explore page's URL state. Absent means the default (Discover, today, no lens, no filter). */
export type ExploreSearch = {
  tab?: ExploreView;
  period?: ExplorePeriod;
  lens?: ExploreReactionType;
  tag?: string;
  q?: string;
};

/** The /explore route's id in the router: a child of the app layout. */
export const EXPLORE_ROUTE_ID = '/layout/explore';

/** What a list tab asks the API for. Discover is not a list: its sections each ask for their own. */
export type ExploreListSearch = Omit<ExploreSearch, 'tab'> & { tab: ExploreTab };

export const DEFAULT_EXPLORE_VIEW: ExploreView = 'discover';
const FILTERED_VIEW: ExploreView = 'trending';
export const DEFAULT_EXPLORE_PERIOD: ExplorePeriod = 'day';

/** Trending and Most viewed rank by a period. New and Your team list newest first, where a period means nothing. */
export function isRankedTab(tab: ExploreView): boolean {
  return tab === 'trending' || tab === 'views';
}

/** Discover has no filters, so a link with one (every link from before Discover existed) means Trending. */
export function resolveExploreView({ tab, period, lens, tag, q }: ExploreSearch): ExploreView {
  if (tab && tab !== DEFAULT_EXPLORE_VIEW) return tab;
  return period || lens || tag?.trim() || q?.trim() ? FILTERED_VIEW : DEFAULT_EXPLORE_VIEW;
}

const viewSchema = z.enum(EXPLORE_VIEWS);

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
  const known: ExploreSearch = {
    tab: validOne(search.tab, viewSchema),
    period: validOne(search.period, ExplorePeriodSchema),
    lens: validOne(search.lens, ExploreReactionTypeSchema),
    tag: validText(search.tag, EXPLORE_TAG_MAX_LENGTH),
    q: validText(search.q, EXPLORE_SEARCH_MAX_LENGTH),
  };
  const view = resolveExploreView(known);
  return { ...known, tab: view === DEFAULT_EXPLORE_VIEW ? undefined : view };
}

/** Drops empty and default values so the URL only carries what the user chose. */
export function compactExploreSearch(search: ExploreSearch): ExploreSearch {
  const compact: ExploreSearch = {};
  const view = resolveExploreView(search);
  if (view !== DEFAULT_EXPLORE_VIEW) compact.tab = view;
  if (search.period && search.period !== DEFAULT_EXPLORE_PERIOD && isRankedTab(view)) {
    compact.period = search.period;
  }
  if (search.lens) compact.lens = search.lens;
  if (search.tag?.trim()) compact.tag = search.tag.trim();
  if (search.q?.trim()) compact.q = search.q.trim();
  return compact;
}

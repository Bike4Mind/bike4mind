import { z } from 'zod';
import { ExploreAudienceSchema, utcDayKey, type DailyViewBucket } from './publishedArtifact';

/**
 * Explore: the in-app gallery of published pages their owners chose to list (`listedInExplore`), and the
 * viewer's team's own pages in it (`listedForTeam`), which only that team sees.
 * The contract `GET /api/explore` answers with, and the stats the ranking job stores on each listed
 * page (packages/database/src/models/content/runExploreScores.ts).
 */

export const ExploreReactionTypeSchema = z.enum(['hot', 'useful', 'beautiful', 'mindblown']);
export type ExploreReactionType = z.infer<typeof ExploreReactionTypeSchema>;
export const EXPLORE_REACTION_TYPES = ExploreReactionTypeSchema.options;

export const ExplorePeriodSchema = z.enum(['day', 'week', 'month']);
export type ExplorePeriod = z.infer<typeof ExplorePeriodSchema>;

/** The tabs every visitor can open. None of them ever holds a team's pages. */
export const ExplorePublicTabSchema = z.enum(['trending', 'new', 'views']);
/** `team` lists the pages of the viewer's own team. */
export const ExploreTabSchema = z.enum(['trending', 'team', 'new', 'views']);
export type ExploreTab = z.infer<typeof ExploreTabSchema>;

/** UTC days each period covers, today included. "Today" also counts yesterday, so it is not empty after midnight. */
export const EXPLORE_PERIOD_DAYS: Record<ExplorePeriod, number> = { day: 2, week: 7, month: 30 };
/** A reaction weighs this many views in the Trending score. */
export const EXPLORE_REACTION_WEIGHT = 5;
export const EXPLORE_PAGE_MAX = 48;
export const EXPLORE_SEARCH_MAX_LENGTH = 100;
export const EXPLORE_TAG_MAX_LENGTH = 60;

export type ExploreReactionCounts = Record<ExploreReactionType, number>;
export type ExplorePeriodStats = { views: number; score: number } & ExploreReactionCounts;
export type ExploreStats = {
  computedAt: Date;
  /** Views in the 7 days before this week, for the tag rail's week-over-week growth. */
  previousWeekViews: number;
} & Record<ExplorePeriod, ExplorePeriodStats>;

const DAY_MS = 86_400_000;

function startOfUtcDay(date: Date, daysAgo: number): Date {
  return new Date(`${utcDayKey(new Date(date.getTime() - daysAgo * DAY_MS))}T00:00:00.000Z`);
}

function viewsBetween(byDay: Map<string, number>, now: Date, fromDaysAgo: number, toDaysAgo: number): number {
  let total = 0;
  for (let offset = fromDaysAgo; offset <= toDaysAgo; offset += 1) {
    total += byDay.get(utcDayKey(new Date(now.getTime() - offset * DAY_MS))) ?? 0;
  }
  return total;
}

/** A listed page's views, reactions and Trending score for each period, as of `now`. Pure. */
export function computeExploreStats(input: {
  dailyViews: readonly DailyViewBucket[] | null | undefined;
  /** `count` reactions given at `createdAt` (default 1): a day's total can be passed as one entry. */
  reactions: ReadonlyArray<{ type: ExploreReactionType; createdAt: Date; count?: number }>;
  now: Date;
}): ExploreStats {
  const { now } = input;
  const byDay = new Map((input.dailyViews ?? []).map(bucket => [bucket.day, bucket.count]));
  const forPeriod = (period: ExplorePeriod): ExplorePeriodStats => {
    const days = EXPLORE_PERIOD_DAYS[period];
    const since = startOfUtcDay(now, days - 1).getTime();
    const counts: ExploreReactionCounts = { hot: 0, useful: 0, beautiful: 0, mindblown: 0 };
    for (const reaction of input.reactions) {
      if (reaction.createdAt.getTime() >= since) counts[reaction.type] += reaction.count ?? 1;
    }
    const views = viewsBetween(byDay, now, 0, days - 1);
    const reactions = EXPLORE_REACTION_TYPES.reduce((sum, type) => sum + counts[type], 0);
    return { views, score: views + EXPLORE_REACTION_WEIGHT * reactions, ...counts };
  };
  return {
    computedAt: now,
    previousWeekViews: viewsBetween(byDay, now, 7, 13),
    day: forPeriod('day'),
    week: forPeriod('week'),
    month: forPeriod('month'),
  };
}

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform(value => value || undefined);

export const ExploreQuerySchema = z.object({
  tab: ExploreTabSchema.default('trending'),
  period: ExplorePeriodSchema.default('day'),
  lens: ExploreReactionTypeSchema.optional(),
  tag: optionalText(EXPLORE_TAG_MAX_LENGTH),
  q: optionalText(EXPLORE_SEARCH_MAX_LENGTH),
  limit: z.coerce.number().int().min(1).max(EXPLORE_PAGE_MAX).default(24),
  skip: z.coerce.number().int().min(0).max(10_000).default(0),
});
export type ExploreQuery = z.infer<typeof ExploreQuerySchema>;

/** How deep the signed-out listing pages. */
export const EXPLORE_PUBLIC_SKIP_MAX = 960;
export const ExplorePublicQuerySchema = ExploreQuerySchema.extend({
  tab: ExplorePublicTabSchema.default('trending'),
  skip: z.coerce.number().int().min(0).max(EXPLORE_PUBLIC_SKIP_MAX).default(0),
});

/** Who a card credits. An organization byline is reserved for official org publishing. */
export const ExplorePublisherSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('user'),
    id: z.string(),
    displayName: z.string(),
    avatarUrl: z.string().nullable(),
  }),
  z.object({
    type: z.literal('organization'),
    id: z.string(),
    slug: z.string(),
    name: z.string(),
    logoUrl: z.string().nullable(),
    verified: z.literal(true),
    author: z.object({ id: z.string(), displayName: z.string() }).optional(),
  }),
]);
export type ExplorePublisher = z.infer<typeof ExplorePublisherSchema>;

const ReactionCountsSchema = z.object({
  hot: z.number().int().nonnegative(),
  useful: z.number().int().nonnegative(),
  beautiful: z.number().int().nonnegative(),
  mindblown: z.number().int().nonnegative(),
});

export const ExploreItemSchema = z.object({
  publicId: z.string(),
  url: z.string(),
  title: z.string(),
  description: z.string().optional(),
  tags: z.array(z.string()),
  kind: z.enum(['page', 'reply', 'file']),
  publishedAt: z.string(),
  viewCount: z.number().int().nonnegative(),
  /** Views in the requested period, as ranked. */
  periodViews: z.number().int().nonnegative(),
  /** Views per day for the last 7 UTC days, oldest first. */
  dailyViews: z.array(z.number().int().nonnegative()),
  /** Team tab only, when the caller belongs to several organizations: the one this page is shared with. */
  organization: z.object({ id: z.string(), name: z.string() }).optional(),
  /** All-time totals, not the requested period's: the lens on New and on the team tab ranks by these. */
  reactionCounts: ReactionCountsSchema,
  myReactions: z.array(ExploreReactionTypeSchema),
  isOwn: z.boolean(),
  publisher: ExplorePublisherSchema,
  thumbnailUrl: z.string().optional(),
});
export type ExploreItem = z.infer<typeof ExploreItemSchema>;

export const ExploreRailSchema = z.object({
  creators: z.array(
    z.object({
      publisher: ExplorePublisherSchema,
      pageCount: z.number().int().nonnegative(),
      periodViews: z.number().int().nonnegative(),
    })
  ),
  /** `growthPercent` is null when the tag had no views the week before. */
  tags: z.array(z.object({ tag: z.string(), growthPercent: z.number().int().nullable() })),
});
export type ExploreRail = z.infer<typeof ExploreRailSchema>;

export const ExploreResponseSchema = z.object({
  items: z.array(ExploreItemSchema),
  /** Skip value of the next page, or null on the last one. */
  nextSkip: z.number().int().nullable(),
  /** First page only, and never on the team tab. */
  rail: ExploreRailSchema.optional(),
  /** First page only: the caller's own listed pages that signed-out visitors cannot see. 0 while Explore is not open to them. */
  membersOnlyCount: z.number().int().nonnegative().optional(),
  /** First page only: the caller's own public pages they could add to Explore. */
  addableCount: z.number().int().nonnegative().optional(),
  /** Team tab only: every organization the caller belongs to, whose pages these are. Absent when they have none. */
  teamIds: z.array(z.string()).optional(),
});
export type ExploreResponse = z.infer<typeof ExploreResponseSchema>;

/** Most pages `GET /api/explore/my-pages` lists, and most `POST` adds in one request. */
export const EXPLORE_ADD_PAGES_MAX = 500;
/** The 409 `code` for an add whose stated audience is no longer the one Explore shows pages to. */
export const EXPLORE_AUDIENCE_CHANGED = 'explore_audience_changed';

/** One of the caller's own public pages that is not in Explore yet. */
export const ExploreAddablePageSchema = ExploreItemSchema.pick({
  publicId: true,
  url: true,
  title: true,
  publishedAt: true,
  viewCount: true,
  thumbnailUrl: true,
});
export type ExploreAddablePage = z.infer<typeof ExploreAddablePageSchema>;

export const ExploreAddablePagesResponseSchema = z.object({
  /** Newest first. */
  pages: z.array(ExploreAddablePageSchema),
  /** Who would see an added page. Sent back with the add, which is refused if it has changed since. */
  audience: ExploreAudienceSchema,
});
export type ExploreAddablePagesResponse = z.infer<typeof ExploreAddablePagesResponseSchema>;

export const ExploreAddPagesRequestSchema = z.strictObject({
  publicIds: z.array(z.string().min(1).max(64)).min(1).max(EXPLORE_ADD_PAGES_MAX),
  audience: ExploreAudienceSchema,
});
export type ExploreAddPagesRequest = z.infer<typeof ExploreAddPagesRequestSchema>;

/** Most suggestions `GET /api/explore/suggestions` answers with. */
export const EXPLORE_SUGGESTIONS_MAX = 3;
export const EXPLORE_SUGGESTION_TYPES = ['html', 'react'] as const;

/** One of the caller's own private artifacts they may want to publish. Never sent to anyone else. */
export const ExploreSuggestionSchema = z.object({
  artifactId: z.string(),
  type: z.enum(EXPLORE_SUGGESTION_TYPES),
  title: z.string(),
  /** How many times a saved version changed the content. Not the version number, which also counts repeats. */
  editCount: z.number().int().nonnegative(),
});
export type ExploreSuggestion = z.infer<typeof ExploreSuggestionSchema>;

export const ExploreSuggestionsResponseSchema = z.object({
  suggestions: z.array(ExploreSuggestionSchema).max(EXPLORE_SUGGESTIONS_MAX),
});
export type ExploreSuggestionsResponse = z.infer<typeof ExploreSuggestionsResponseSchema>;

/** `GET /api/explore/suggestions/[artifactId]`: exactly what the owner looks over, and would publish. */
export const ExploreSuggestionReviewSchema = ExploreSuggestionSchema.pick({
  artifactId: true,
  type: true,
  title: true,
}).extend({
  version: z.number().int().positive(),
  content: z.string(),
  /** React only: the packages the sandbox loads for the preview. */
  dependencies: z.array(z.string()),
  /** React only: the other files of its chat the app imports, by identifier. They are published with it. */
  files: z.record(z.string(), z.string()).optional(),
  /** Who would find the page in Explore. */
  audience: ExploreAudienceSchema,
});
export type ExploreSuggestionReview = z.infer<typeof ExploreSuggestionReviewSchema>;

export const ExploreSuggestionActionSchema = z.strictObject({ action: z.enum(['dismiss', 'undo', 'published']) });
export type ExploreSuggestionAction = z.infer<typeof ExploreSuggestionActionSchema>['action'];

/**
 * `GET /api/explore/public`: Explore as everyone sees it. The same for every caller, so nothing about the
 * viewer, and no account ids.
 */
export const ExplorePublicPublisherSchema = z.object({
  type: z.literal('user'),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
});
export type ExplorePublicPublisher = z.infer<typeof ExplorePublicPublisherSchema>;

export const ExplorePublicItemSchema = ExploreItemSchema.omit({
  myReactions: true,
  isOwn: true,
  organization: true,
}).extend({
  publisher: ExplorePublicPublisherSchema,
});
export type ExplorePublicItem = z.infer<typeof ExplorePublicItemSchema>;

export const ExplorePublicResponseSchema = z.object({
  items: z.array(ExplorePublicItemSchema),
  nextSkip: z.number().int().nullable(),
  /** First page only. */
  rail: ExploreRailSchema.extend({
    creators: z.array(ExploreRailSchema.shape.creators.element.extend({ publisher: ExplorePublicPublisherSchema })),
  }).optional(),
});
export type ExplorePublicResponse = z.infer<typeof ExplorePublicResponseSchema>;

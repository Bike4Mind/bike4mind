import { z } from 'zod';

/**
 * A newsletter issue as authored (JSON), rendered by server-utils email/newsletter into a campaign
 * template. Only shape and bounds are enforced here; copy, link and image problems are reported by
 * the renderer as readiness problems so the author sees all of them in one pass.
 */

export const NEWSLETTER_LAYOUTS = ['dispatch', 'letter', 'brief'] as const;
export const NEWSLETTER_TAKES = ['a', 'b', 'c'] as const;
export const NEWSLETTER_HERO_POSITIONS = ['top', 'after-first-paragraph'] as const;

/** "In brief" fact lines, in render order. */
export const NEWSLETTER_BRIEF_FIELDS = ['whatsNew', 'whoFor', 'replaces', 'offer', 'link', 'expires'] as const;

export const NEWSLETTER_LABEL_KEYS = [
  'features',
  'siblings',
  'industry',
  'longform',
  'fofPick',
  'oneMoreThing',
  'moreFromUs',
  'readMore',
  'watchVideo',
] as const;

export const NEWSLETTER_MAX_LIST_ITEMS = 12;

const SHORT = 300;
const BODY = 5000;
const URL_MAX = 2000;

const required = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number) => z.string().max(max).optional();
const url = z.string().max(URL_MAX);
const image = url.nullable().optional();
const logo = z.string().max(64).optional();
const list = <T extends z.ZodTypeAny>(item: T) => z.array(item).max(NEWSLETTER_MAX_LIST_ITEMS).optional();
const reviewNote = z.union([z.string().max(BODY), z.array(z.string().max(BODY)).max(50)]).optional();

export const NEWSLETTER_MAX_SOURCES = 20;

const SOURCE_KEYS = [
  /^github:[\w.-]+\/[\w.-]+#[1-9]\d*$/,
  // A tag may itself hold "/" and "@", as in "@scope/package@1.2.3".
  /^release:[\w.-]+\/[\w.-]+@\S+$/,
  /^whats-new:[\w-]+$/,
];

function isSourceUrl(value: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(value) || !URL.canParse(value)) return false;
  const { username, password } = new URL(value);
  return !username && !password;
}

/** What an item is based on, compared by exact string to tell whether a past issue already covered it. */
export const NewsletterSourceSchema = z
  .string()
  .max(URL_MAX)
  .refine(value => SOURCE_KEYS.some(key => key.test(value)) || isSourceUrl(value), {
    message:
      'Must be github:<owner>/<repo>#<number>, release:<owner>/<repo>@<tag>, whats-new:<id> or an http(s) URL without credentials',
  });

const sources = z.array(NewsletterSourceSchema).max(NEWSLETTER_MAX_SOURCES).optional();

const heroSchema = z
  .object({
    image,
    alt: optional(SHORT),
    caption: optional(SHORT),
    videoUrl: url.nullable().optional(),
    placeholder: optional(SHORT),
    maxWidth: z.number().int().min(1).max(2000).nullable().optional(),
    position: z.enum(NEWSLETTER_HERO_POSITIONS).optional(),
  })
  .strict();

const poweredBySchema = z.object({ label: optional(SHORT), name: optional(SHORT), logo, url: url.optional() }).strict();

const briefSchema = z
  .object(
    Object.fromEntries(NEWSLETTER_BRIEF_FIELDS.map(key => [key, optional(BODY)])) as Record<
      (typeof NEWSLETTER_BRIEF_FIELDS)[number],
      ReturnType<typeof optional>
    >
  )
  .strict();

const labelsSchema = z
  .object(
    Object.fromEntries(NEWSLETTER_LABEL_KEYS.map(key => [key, optional(SHORT)])) as Record<
      (typeof NEWSLETTER_LABEL_KEYS)[number],
      ReturnType<typeof optional>
    >
  )
  .strict();

const anchorStepSchema = z
  .object({ title: optional(SHORT), body: optional(BODY), image, alt: optional(SHORT), sources })
  .strict();

const featureSchema = z
  .object({ title: optional(SHORT), body: optional(BODY), image, alt: optional(SHORT), url: url.optional(), sources })
  .strict();

const siblingSchema = z
  .object({ name: optional(SHORT), blurb: optional(BODY), url: url.optional(), logo, sources })
  .strict();

const industrySchema = z
  .object({
    headline: optional(SHORT),
    body: optional(BODY),
    url: url.optional(),
    source: optional(SHORT),
    logo,
    sources,
  })
  .strict();

const longformSchema = z
  .object({ title: optional(SHORT), blurb: optional(BODY), url: url.optional(), logo, sources })
  .strict();

const pickSchema = z
  .object({
    name: optional(SHORT),
    blurb: optional(BODY),
    url: url.optional(),
    licence: optional(SHORT),
    logo,
    sources,
  })
  .strict();

export const NewsletterIssueSchema = z
  .object({
    layout: z.enum(NEWSLETTER_LAYOUTS),
    subject: required(SHORT),
    title: required(SHORT),
    cta: z.object({ label: required(SHORT), url: required(URL_MAX), note: optional(BODY) }).strict(),
    footer: z
      .object({
        entity: required(SHORT),
        postalAddress: required(SHORT),
        whySubscribed: optional(BODY),
        missionLine: optional(SHORT),
      })
      .strict(),

    id: optional(SHORT),
    product: optional(64),
    take: z.enum(NEWSLETTER_TAKES).optional(),
    from: optional(SHORT),
    preheader: optional(SHORT),
    subtitle: optional(SHORT),
    hero: heroSchema.optional(),
    poweredBy: poweredBySchema.nullable().optional(),
    intro: z.array(z.string().max(BODY)).max(NEWSLETTER_MAX_LIST_ITEMS).optional(),
    anchorSteps: list(anchorStepSchema),
    brief: briefSchema.optional(),
    features: list(featureSchema),
    siblings: list(siblingSchema),
    industry: list(industrySchema),
    longform: longformSchema.nullable().optional(),
    fofPick: pickSchema.nullable().optional(),
    signoff: z
      .object({ text: optional(BODY), name: optional(SHORT), role: optional(SHORT) })
      .strict()
      .optional(),
    labels: labelsSchema.optional(),
    /** What the lead story (title, intro and anchorSteps) is based on. Never rendered, like every `sources`. */
    sources,

    // Review-only: accepted so an authored file round-trips, never rendered.
    takeName: optional(SHORT),
    takeRationale: optional(BODY),
    editorNotes: reviewNote,
    openQuestions: reviewNote,
  })
  .strict();

export type NewsletterIssue = z.infer<typeof NewsletterIssueSchema>;

/** One source an issue covered; `featured` when its lead story did. */
export interface NewsletterCoverageEntry {
  source: string;
  featured: boolean;
}

/** Every source the issue cites, once each. One cited by both the lead story and another item is featured. */
export function newsletterCoverage(issue: NewsletterIssue): NewsletterCoverageEntry[] {
  const cited = (items: readonly ({ sources?: string[] } | null | undefined)[]) =>
    items.flatMap(item => item?.sources ?? []);
  const featured = new Set(cited([issue, ...(issue.anchorSteps ?? [])]));
  const others = cited([
    ...(issue.features ?? []),
    ...(issue.siblings ?? []),
    ...(issue.industry ?? []),
    issue.longform,
    issue.fofPick,
  ]);
  return [...new Set([...featured, ...others])].map(source => ({ source, featured: featured.has(source) }));
}

/** A render or readiness finding; any `error` means the output must not be sent as is. */
export interface NewsletterProblem {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  where?: string;
}

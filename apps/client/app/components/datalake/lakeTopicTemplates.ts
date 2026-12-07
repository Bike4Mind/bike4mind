import { RESEARCH_PRESETS } from '@bike4mind/common';
import type {
  ResearchPresetId,
  ResearchScheduleCadence,
  ResearchSource,
  ResearchUnlistedSources,
} from '@bike4mind/common';
import type { ResearchConfigInput } from '@client/app/hooks/data/dataLakes';

export type LakeTopicTemplateId = 'aiLabReleases' | 'researchPapers' | 'competitorNews' | 'startEmpty';

/** The research a topic lake starts with, in the same terms the research panel saves. */
export interface LakeTopicResearch {
  query: string;
  trustedDomains: string[];
  reviewDomains: string[];
  blockedDomains: string[];
  unlistedSources: ResearchUnlistedSources;
  cadence: ResearchScheduleCadence;
  presetId: ResearchPresetId;
}

export interface LakeTopicTemplate {
  id: LakeTopicTemplateId;
  title: string;
  description: string;
  /** Null creates a lake with no research at all. */
  research: LakeTopicResearch | null;
}

export const LAKE_TOPIC_TEMPLATES: readonly LakeTopicTemplate[] = [
  {
    id: 'aiLabReleases',
    title: 'AI lab releases',
    description: 'New models, research and product updates from the major AI labs.',
    research: {
      query: 'New AI model releases, research announcements and product updates from the major AI labs',
      trustedDomains: ['openai.com', 'anthropic.com', 'deepmind.google', 'ai.meta.com', 'mistral.ai'],
      reviewDomains: ['huggingface.co', 'arxiv.org'],
      blockedDomains: [],
      unlistedSources: 'review',
      cadence: 'daily',
      presetId: 'standard',
    },
  },
  {
    id: 'researchPapers',
    title: 'Research papers in your field',
    description: 'New preprints and conference papers on a subject you name.',
    research: {
      query: 'New research papers about <your field>',
      trustedDomains: ['arxiv.org', 'openreview.net'],
      reviewDomains: [],
      blockedDomains: [],
      unlistedSources: 'review',
      cadence: 'weekly',
      presetId: 'standard',
    },
  },
  {
    id: 'competitorNews',
    title: 'Competitor news',
    description: 'Launches, pricing changes and announcements from companies you name.',
    research: {
      query: 'Product launches, pricing changes and announcements from <company names>',
      trustedDomains: [],
      reviewDomains: [],
      blockedDomains: [],
      unlistedSources: 'review',
      cadence: 'weekly',
      presetId: 'quick',
    },
  },
  {
    id: 'startEmpty',
    title: 'Start empty',
    description: 'Create the lake now and add files or research later.',
    research: null,
  },
];

export const getLakeTopicTemplate = (id: LakeTopicTemplateId | null): LakeTopicTemplate | undefined =>
  id ? LAKE_TOPIC_TEMPLATES.find(template => template.id === id) : undefined;

const QUERY_PLACEHOLDER = /<[^<>]*>/;

export const isHttpUrl = (value: string): boolean => {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
};

/** Why a feed address cannot be saved yet, or undefined when it can. A blank address is not an error, only missing. */
export const topicFeedUrlIssue = (feedUrl: string): string | undefined => {
  const trimmed = feedUrl.trim();
  if (!trimmed) return undefined;
  if (!isHttpUrl(trimmed)) return 'Enter a full address starting with http:// or https://.';
  const url = new URL(trimmed);
  return url.username || url.password ? 'The feed address must not contain a username or password.' : undefined;
};

/** Why a topic query cannot be saved yet, or undefined when it can. */
export const topicQueryIssue = (query: string): string | undefined => {
  const trimmed = query.trim();
  if (!trimmed) return 'Describe what this lake should keep up with.';
  if (QUERY_PLACEHOLDER.test(trimmed)) return 'Replace the part in angle brackets with your own words.';
  return undefined;
};

export const TOPIC_CADENCE_LABEL: Record<ResearchScheduleCadence, string> = {
  off: 'Only when you run it',
  hourly: 'Hourly',
  every_4_hours: 'Every 4 hours',
  every_6_hours: 'Every 6 hours',
  every_8_hours: 'Every 8 hours',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
};

/** The source a topic lake's research config is created with. */
export const TOPIC_RESEARCH_SOURCE: ResearchSource = 'search';

export const SEARCH_CADENCE_FLOOR_NOTE = 'Web search can run every 6 hours at most. Feeds can run hourly.';

export const TOPIC_DEPTH_LABEL: Record<ResearchPresetId, string> = {
  quick: 'Quick',
  standard: 'Standard',
  deep: 'Deep',
};

type TopicResearchChoice = LakeTopicResearch & {
  autoAdmitTrusted: boolean;
  source: ResearchSource;
  feedUrl: string;
};

/** The research config a topic create saves: the edited lists and query plus the depth preset's levers. */
export const topicResearchInput = (name: string, topic: TopicResearchChoice): ResearchConfigInput => {
  const preset = RESEARCH_PRESETS[topic.presetId];
  return {
    name,
    source: topic.source,
    ...(topic.source === 'feed' ? { feedUrl: topic.feedUrl.trim() } : {}),
    query: topic.query.trim(),
    model: preset.model ?? null,
    maxResults: preset.maxResults,
    maxProposals: preset.maxProposals,
    costCeilingMicroUsd: preset.costCeilingMicroUsd,
    trustedDomains: topic.trustedDomains,
    reviewDomains: topic.reviewDomains,
    blockedDomains: topic.blockedDomains,
    unlistedSources: topic.unlistedSources,
    autoAdmitTrusted: topic.autoAdmitTrusted && topic.trustedDomains.length > 0,
    cadence: topic.cadence,
  };
};

const formatCeilingUsd = (microUsd: number): string => `$${(microUsd / 1_000_000).toFixed(2)}`;

/** "Daily, standard depth, up to $0.25 per run, paid by you." The owner pays, and a new lake's owner is its creator. */
export const topicSummaryLine = (topic: Pick<LakeTopicResearch, 'cadence' | 'presetId'>): string => {
  const ceiling = RESEARCH_PRESETS[topic.presetId].costCeilingMicroUsd;
  const parts = [
    TOPIC_CADENCE_LABEL[topic.cadence],
    `${TOPIC_DEPTH_LABEL[topic.presetId].toLowerCase()} depth`,
    ...(ceiling > 0 ? [`up to ${formatCeilingUsd(ceiling)} per run`] : []),
    'paid by you',
  ];
  return `${parts.join(', ')}.`;
};

/** Mirrors the server rule that Skip needs a site on Always use or Ask me first. */
export const topicUnlistedIssue = (
  topic: Pick<LakeTopicResearch, 'unlistedSources' | 'trustedDomains' | 'reviewDomains'>
): string | undefined =>
  topic.unlistedSources === 'drop' && topic.trustedDomains.length === 0 && topic.reviewDomains.length === 0
    ? 'Skip needs a site on Always use or Ask me first.'
    : undefined;

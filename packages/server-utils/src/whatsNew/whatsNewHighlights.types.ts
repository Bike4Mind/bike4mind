import { z } from 'zod';

/** Highlights job fields; on the What's New queue the message is `WhatsNewHighlightsJobSchema`, which adds `kind`. */
export const WhatsNewHighlightsPayloadSchema = z.object({
  /** Unique ID for tracking this generation request */
  correlationId: z.string().min(1).max(128),
  /** Environment where highlights are being generated */
  environment: z.enum(['dev', 'production']),
  /** Start date for the release-note query (YYYY-MM-DD format) */
  startDate: z.string().optional(),
  /** End date for the release-note query (YYYY-MM-DD format, inclusive of the whole day) */
  endDate: z.string().optional(),
  /** Slack channel ID to post highlights to */
  slackChannelId: z.string().optional(),
  /** Slack team/workspace ID */
  slackTeamId: z.string().optional(),
  /** Whether this was triggered manually (vs cron) */
  manualTrigger: z.boolean().optional(),
});

export type WhatsNewHighlightsPayload = z.infer<typeof WhatsNewHighlightsPayloadSchema>;

/** Highlights message as it travels on the merged What's New queue, which routes on `kind`. */
export const WhatsNewHighlightsJobSchema = WhatsNewHighlightsPayloadSchema.extend({
  kind: z.literal('highlights'),
});

export type WhatsNewHighlightsJob = z.infer<typeof WhatsNewHighlightsJobSchema>;

/**
 * Configuration for highlights generation stored in AdminSettings
 */
export interface WhatsNewHighlightsConfig {
  /** Whether weekly highlights generation is enabled */
  enabled: boolean;
  /** Slack channel ID to post highlights to */
  slackChannelId: string;
  /** Slack team/workspace ID */
  slackTeamId: string;
  /** LLM model to use for summarization */
  llmModel?: string;
  /** Custom prompt template (uses default if not set) */
  promptTemplate?: string;
  /** Whether to attach raw markdown file to Slack message */
  attachMarkdownFile?: boolean;
  /** Last time highlights were generated */
  lastRunAt?: string;
  /** Last correlation ID */
  lastCorrelationId?: string;
  /** Last generated highlights content (for preview) */
  lastHighlights?: string;
  /** Last generation status */
  lastStatus?: HighlightsRunStatus;
}

/** `no_modals` means no release notes were published in the range; the stored value predates release notes. */
export type HighlightsRunStatus = 'success' | 'failed' | 'no_modals' | 'skipped';

/**
 * One entry the highlights prompt summarizes (a release note, see `releaseNoteHighlights.ts`)
 */
export interface ModalForHighlights {
  _id: string;
  title: string;
  subtitle: string;
  description: string;
  createdAt: Date;
  startDate?: string;
  priority?: number;
}

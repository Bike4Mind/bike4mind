import {
  ABSTENTION_PROMPT,
  ARTIFACT_EMISSION_PROMPT,
  DATE_CONTEXT_PREFIX,
  getViewSummaryForLLM,
  HELP_CENTER_PROMPT,
  REPLY_CHOICES_GUIDANCE,
} from '@bike4mind/common';
import { buildArtifactEmissionMessages } from './artifactGating';
import { buildTaggedContextMessages, type PromptSourceId, type TaggedSystemMessage } from './systemPromptSources';
import { buildViewRegistryAdminMessages } from './viewRegistryPrompt';
import { currentModelDetailsTool } from './tools/implementation/currentModelDetails';
import { navigateViewTool } from './tools/implementation/navigateView';
import type { ToolContext } from './tools/base/types';

/**
 * The date line every chat turn's system prompt opens with. Day granularity only: it sits inside
 * the cached system prefix, so a clock time would bust that cache every minute.
 */
export function formatDateContext(now: Date, timeZone?: string): string {
  return `${DATE_CONTEXT_PREFIX}${now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    ...(timeZone && { timeZone }),
  })}`;
}

/**
 * Worst-case sources a plain, non-admin turn carries ('viewRegistryAdmin' only on /admin paths);
 * alwaysOnPromptFloor.test.ts classifies every other source. Not the same list as
 * ALWAYS_ON_FLOOR_SOURCES (systemPromptSources.ts), which is the billing inventory.
 */
export const ALWAYS_ON_PROMPT_SOURCES = [
  'dateContext',
  'artifactEmission',
  'helpCenter',
  'abstention',
  'viewRegistry',
  'viewRegistryAdmin',
  'replyChoices',
] as const satisfies readonly PromptSourceId[];

export interface AlwaysOnPromptFloor {
  messages: TaggedSystemMessage[];
  /** Serialized like ChatCompletionProcess's admission estimate: {name, description, input_schema} per tool. */
  toolSchemaChars: number;
  /** System-message characters plus toolSchemaChars. */
  chars: number;
}

/**
 * The server-authored prompt a plain in-app chat turn carries before the user types a word: the
 * always-on system blocks at their built-in defaults (no admin overrides), the navigate_view
 * registry, and the auto-added tool schemas, for a non-admin caller. Mirrors the
 * taggedContextMessages assembly in ChatCompletionProcess; the client's APP_PROMPT_TOKENS
 * (apps/client/app/utils/creditEstimate.ts) must cover it; creditEstimate.test.ts checks that.
 *
 * `currentPath` adds the short on-an-/admin-page navigate_view nudge; the client-authored
 * "[Current View Context]" line itself is not counted here.
 */
export function buildAlwaysOnPromptFloor({
  now,
  timeZone,
  currentPath = '/',
}: {
  now: Date;
  timeZone?: string;
  currentPath?: string;
}): AlwaysOnPromptFloor {
  const system = (content: string) => [{ role: 'system' as const, content }];
  const messages = buildTaggedContextMessages({
    dateContext: system(formatDateContext(now, timeZone)),
    artifactEmission: buildArtifactEmissionMessages(true, ARTIFACT_EMISSION_PROMPT),
    helpCenter: system(HELP_CENTER_PROMPT),
    abstention: system(ABSTENTION_PROMPT),
    viewRegistry: system(getViewSummaryForLLM({ isAdmin: false })),
    viewRegistryAdmin: buildViewRegistryAdminMessages({
      isAdmin: false,
      extraContextMessages: [{ content: `[Current View Context] Path: ${currentPath}` }],
    }),
    replyChoices: system(REPLY_CHOICES_GUIDANCE),
  });

  const toolSchemaChars = [navigateViewTool, currentModelDetailsTool]
    .map(tool => tool.implementation({} as ToolContext, undefined).toolSchema)
    .map(schema =>
      JSON.stringify({ name: schema.name, description: schema.description, input_schema: schema.parameters })
    )
    .join('').length;

  const messageChars = messages.reduce(
    (sum, { message }) => sum + (typeof message.content === 'string' ? message.content.length : 0),
    0
  );

  return { messages, toolSchemaChars, chars: messageChars + toolSchemaChars };
}

import { describe, expect, it } from 'vitest';
import { AUTO_ADDED_TOOL_SCHEMA_CHARS, DATE_CONTEXT_PREFIX } from '@bike4mind/common';
import { BUILDER_INJECTED_BLOCK_IDS, type BuilderInjectedBlockId } from '@bike4mind/utils';
import { ALWAYS_ON_PROMPT_SOURCES, buildAlwaysOnPromptFloor, formatDateContext } from './alwaysOnPromptFloor';
import { PROMPT_SOURCE_ORDER, type PromptSourceId } from './systemPromptSources';

// Every source a plain, empty in-app turn does NOT carry, and what brings it in. A new source must
// land here or in ALWAYS_ON_PROMPT_SOURCES; if it ships on every turn, the client's APP_PROMPT_TOKENS
// (apps/client/app/utils/creditEstimate.ts) has to grow with it.
const CONDITIONAL_SOURCES: Record<Exclude<PromptSourceId, (typeof ALWAYS_ON_PROMPT_SOURCES)[number]>, string> = {
  extraContext: 'client-authored view context, counted by the client allowance',
  toolPrompt: 'a tool prompt id or a guided tool the user enabled',
  toolContext: 'a timezone with current_datetime, MCP integrations or agents',
  agentDetection: 'an @agent mention',
  organizationPrompt: 'a team prompt',
  sessionPrompt: 'a per-session prompt',
  skills: 'skills or a /skill invocation',
  knowledgeRetrieval: 'forced data-lake retrieval',
  lakeMemory: 'an entitled lake',
  contextSummary: 'a summarized history',
  mementos: 'saved mementos',
  project: 'a project',
  recentImages: 'generated images earlier in the session',
  urls: 'URLs in the prompt',
  attachedFiles: 'attached files',
  correction: 'correct-and-retry',
  correctionQuote: 'correct-and-retry',
  callerPrompt: 'a caller-supplied systemPrompt',
};

// The system blocks buildAndSortMessages prepends on its own, outside PromptSourceId. Both are gated
// off by default settings, so neither counts toward the floor; if one ships on every turn, move it into
// the floor and grow APP_PROMPT_TOKENS.
const BUILDER_INJECTED_BLOCKS: Record<BuilderInjectedBlockId, string> = {
  formatPrompt: 'the UseFormatPrompt admin setting, off by default',
  imagePrompt: 'an image-generation turn',
};

const LONGEST_DATE = new Date('2026-09-30T12:00:00Z');

describe('buildAlwaysOnPromptFloor', () => {
  it('classifies every prompt source as always-on or conditional', () => {
    expect([...ALWAYS_ON_PROMPT_SOURCES, ...Object.keys(CONDITIONAL_SOURCES)].sort()).toEqual(
      [...PROMPT_SOURCE_ORDER].sort()
    );
  });

  it('classifies every builder-injected block', () => {
    expect(Object.keys(BUILDER_INJECTED_BLOCKS).sort()).toEqual([...BUILDER_INJECTED_BLOCK_IDS].sort());
  });

  it('carries every always-on source on an /admin page', () => {
    const { messages } = buildAlwaysOnPromptFloor({ now: LONGEST_DATE, timeZone: 'UTC', currentPath: '/admin' });

    expect(new Set(messages.map(m => m.source))).toEqual(new Set(ALWAYS_ON_PROMPT_SOURCES));
  });

  it('leaves out the admin nudge off /admin pages', () => {
    const offAdmin = buildAlwaysOnPromptFloor({ now: LONGEST_DATE, timeZone: 'UTC' });
    const onAdmin = buildAlwaysOnPromptFloor({ now: LONGEST_DATE, timeZone: 'UTC', currentPath: '/admin/users' });

    expect(offAdmin.messages.some(m => m.source === 'viewRegistryAdmin')).toBe(false);
    expect(onAdmin.chars).toBeGreaterThan(offAdmin.chars);
  });

  it('keeps the auto-added tool schemas within the budget the client counts', () => {
    const { toolSchemaChars } = buildAlwaysOnPromptFloor({ now: LONGEST_DATE });

    expect(toolSchemaChars).toBeGreaterThan(0);
    expect(toolSchemaChars).toBeLessThanOrEqual(AUTO_ADDED_TOOL_SCHEMA_CHARS);
  });
});

describe('formatDateContext', () => {
  it('names the day in the caller timezone, with no clock time', () => {
    expect(formatDateContext(new Date('2026-09-30T02:00:00Z'), 'America/Los_Angeles')).toBe(
      `${DATE_CONTEXT_PREFIX}Tuesday, September 29, 2026`
    );
  });
});

import { describe, expect, it } from 'vitest';
import { Quest } from '@bike4mind/database';
import { resolveCoreTutorial } from '../../registry';
import { deepResearchModule } from './module';
import { DEEP_RESEARCH_PROMPT, DEEP_RESEARCH_STEPS } from './steps';
import transcript from './transcript.json';

const MAX_CARD_CHARS = 170;

describe('the deep-research tutorial', () => {
  it('keeps every coach card short and calm', () => {
    for (const step of DEEP_RESEARCH_STEPS) {
      for (const text of [step.title, step.body, step.doneBody].filter((t): t is string => t !== undefined)) {
        expect(text.length, step.id).toBeLessThanOrEqual(MAX_CARD_CHARS);
        expect(text, step.id).not.toContain('!');
      }
    }
  });

  it('is gated on the Deep Research setting in the real registry', () => {
    expect(resolveCoreTutorial('deep-research')?.requires).toEqual(['EnableDeepResearch']);
  });

  it('stays within two to four steps', () => {
    expect(DEEP_RESEARCH_STEPS.length).toBeGreaterThanOrEqual(2);
    expect(DEEP_RESEARCH_STEPS.length).toBeLessThanOrEqual(4);
  });

  it('opens with the one recorded prompt, asked from a single prompt step', () => {
    expect(transcript).toHaveLength(1);
    expect(deepResearchModule.openingPrompt).toBe(transcript[0].prompt);
    const prompts = DEEP_RESEARCH_STEPS.filter(step => step.type === 'prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ turn: 0, prompt: DEEP_RESEARCH_PROMPT });
  });

  it('turns the tool on first, naming a real tool', () => {
    expect(DEEP_RESEARCH_STEPS[0]).toMatchObject({ type: 'tool-toggle', params: { tool: 'deep_research' } });
  });

  // ToolToggleStep puts the tool back off when its step ends, so no later card may say it is on.
  it('never says Deep Research is on after the toggle step', () => {
    for (const step of DEEP_RESEARCH_STEPS.slice(1)) {
      expect(`${step.title} ${step.body} ${step.doneBody ?? ''}`, step.id).not.toMatch(/\b(is|stays|remains) on\b/i);
    }
  });

  it('replays a finished run, with sources, so no job ever starts', () => {
    const state = transcript[0].deepResearchState;
    expect(state.completed).toBe(true);
    expect(state.sources.length).toBeGreaterThan(0);
    expect(state.activities.at(-1)).toMatchObject({ status: 'complete', message: 'Research completed' });
    expect(state.activities.some(a => a.status === 'pending')).toBe(true);
    expect(transcript[0].reply).toMatch(/\S/);
  });

  // The progress panel folds activities by their message text (GenAI/deepResearchSteps.ts), so a free-text message
  // shows as a stopped note with no result count instead of a search or a page read.
  it('writes activity messages in the shapes the progress panel parses', () => {
    const messages = transcript[0].deepResearchState.activities.map(a => a.message);
    expect(messages).toContainEqual(expect.stringMatching(/^Searching with .+? for: ".+"$/));
    expect(messages).toContainEqual(expect.stringMatching(/^.+? found \d+ results for: ".+"$/));
    const reads = transcript[0].deepResearchState.sources.map(s => s.url);
    for (const url of reads) {
      expect(messages).toContain(`Extracting content from ${url}`);
      expect(messages).toContain(`Successfully extracted content from ${url}`);
    }
    expect(messages).toContain('Analyzing findings');
    expect(messages).toContain('Synthesizing research findings into comprehensive report');
  });

  // Seeding a skipped step creates the quest, and creating validates it; a field the schema requires but the
  // TypeScript type omits (a source's `type`) otherwise fails only at runtime, as a 500 on Skip.
  it('passes the Quest schema validation the seeded turn goes through', () => {
    const turn = transcript[0];
    const quest = new Quest({
      sessionId: 'session-1',
      timestamp: new Date(),
      type: 'message',
      prompt: turn.prompt,
      reply: turn.reply,
      replies: [turn.reply],
      status: 'done',
      deepResearchState: turn.deepResearchState,
    });
    expect(quest.validateSync()?.message).toBeUndefined();
  });
});

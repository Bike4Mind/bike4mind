import { describe, expect, it } from 'vitest';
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
    expect(state.activities.every(a => a.status === 'complete')).toBe(true);
    expect(transcript[0].reply).toMatch(/\S/);
  });
});

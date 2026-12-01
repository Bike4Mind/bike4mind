import { describe, expect, it } from 'vitest';
import { toTranscript, type CapturedQuest } from './capture';

const research = {
  findings: [{ text: 'A finding', source: 'https://example.com' }],
  activities: [],
  sources: [],
  depth: 1,
  completed: true,
  nextSearchQueries: [],
  completedSteps: 1,
  totalExpectedSteps: 1,
};

const quest = (extra: Partial<CapturedQuest> = {}): CapturedQuest => ({
  id: 'q',
  status: 'done',
  prompt: 'p',
  replies: ['r'],
  createdAt: '2026-01-01T00:00:00Z',
  ...extra,
});

describe('toTranscript', () => {
  it('keeps a quest deepResearchState on its turn', () => {
    expect(toTranscript([quest({ deepResearchState: research })])[0].deepResearchState).toEqual(research);
  });

  it('adds no deepResearchState key to a turn without one', () => {
    expect(toTranscript([quest()])[0]).not.toHaveProperty('deepResearchState');
  });
});

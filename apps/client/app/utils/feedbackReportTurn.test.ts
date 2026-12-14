import { describe, it, expect } from 'vitest';
import { FeedbackType } from '@bike4mind/common';
import { buildUnsavedTurnState, tagsForFeedbackType } from './feedbackReportTurn';

describe('buildUnsavedTurnState', () => {
  it('carries the client id and the error text of a failed reply', () => {
    expect(buildUnsavedTurnState({ id: 'optimistic-quest-1', type: 'error', reply: 'Request timed out' })).toEqual({
      clientId: 'optimistic-quest-1',
      errorText: 'Request timed out',
      timedOut: true,
    });
  });

  it('carries the finish reason of an unsaved reply that did not fail', () => {
    expect(
      buildUnsavedTurnState({
        id: 'optimistic-quest-2',
        type: 'message',
        promptMeta: { finishReason: 'max_tokens' } as never,
      })
    ).toEqual({ clientId: 'optimistic-quest-2', finishReason: 'max_tokens' });
  });

  it('has nothing to send without an id', () => {
    expect(buildUnsavedTurnState({ type: 'message' })).toBeUndefined();
  });
});

describe('tagsForFeedbackType', () => {
  it('follows the type instead of tagging everything as a bug', () => {
    expect(tagsForFeedbackType(FeedbackType.BUG)).toEqual(['bug', 'bugReport']);
    expect(tagsForFeedbackType(FeedbackType.FEEDBACK)).toEqual(['feedback']);
    expect(tagsForFeedbackType(FeedbackType.THUMBS_UP)).toEqual([]);
    expect(tagsForFeedbackType(FeedbackType.THUMBS_DOWN)).toEqual([]);
  });
});

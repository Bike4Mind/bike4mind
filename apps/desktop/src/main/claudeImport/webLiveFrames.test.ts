import { describe, expect, it } from 'vitest';
import { readLiveQuestFrame } from './webLiveFrames';

const frame = (quest: Record<string, unknown>) =>
  JSON.stringify({ action: 'streamed_chat_completion', statusMessage: '', quest });

describe('readLiveQuestFrame', () => {
  it('reads a running quest with its cumulative reply', () => {
    expect(
      readLiveQuestFrame(frame({ id: 'q1', sessionId: 'nb1', status: 'running', replies: ['', 'Hello the'] }))
    ).toEqual({ questId: 'q1', notebookId: 'nb1', settled: false, replyText: 'Hello the' });
  });

  it('prefers `reply` over `replies`, as the importer does', () => {
    expect(readLiveQuestFrame(frame({ id: 'q1', sessionId: 'nb1', reply: ' final ', replies: ['x'] }))?.replyText).toBe(
      'final'
    );
  });

  it.each(['done', 'stopped'])('treats %s as settled', status => {
    expect(readLiveQuestFrame(frame({ id: 'q1', sessionId: 'nb1', status }))?.settled).toBe(true);
  });

  it('ignores the heartbeat answer, other actions and quests without both ids', () => {
    expect(readLiveQuestFrame('pong')).toBeNull();
    expect(readLiveQuestFrame(JSON.stringify({ action: 'data_update', data: {} }))).toBeNull();
    expect(readLiveQuestFrame(JSON.stringify({ action: 'streamed_chat_completion', quest: null }))).toBeNull();
    expect(readLiveQuestFrame(frame({ id: 'q1' }))).toBeNull();
  });
});

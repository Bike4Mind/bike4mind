import { describe, expect, it } from 'vitest';
import { readLiveQuestFrame } from './webLiveFrames';

const frame = (quest: Record<string, unknown>) =>
  JSON.stringify({ action: 'streamed_chat_completion', statusMessage: '', quest });

describe('readLiveQuestFrame', () => {
  it('reads a running quest with its cumulative reply', () => {
    const quest = { id: 'q1', sessionId: 'nb1', status: 'running', replies: ['', 'Hello the'] };
    expect(readLiveQuestFrame(frame(quest))).toEqual({
      questId: 'q1',
      notebookId: 'nb1',
      settled: false,
      replyText: 'Hello the',
      hasParts: false,
      quest,
    });
  });

  it('keeps the quest as sent, fields the frame schema does not name included', () => {
    const quest = { id: 'q1', sessionId: 'nb1', status: 'running', images: ['a.png'], promptMeta: { citables: [] } };
    expect(readLiveQuestFrame(frame(quest))).toMatchObject({ replyText: '', hasParts: true, quest });
  });

  it.each([
    ['generated images', { images: ['a.png'] }],
    ['generated videos', { videos: ['a.mp4'] }],
    ['tool steps', { promptMeta: { functionCalls: [{ name: 'web_search' }] } }],
  ])('reports parts for %s', (_label, parts) => {
    expect(readLiveQuestFrame(frame({ id: 'q1', sessionId: 'nb1', status: 'running', ...parts }))?.hasParts).toBe(true);
  });

  it('reports no parts for empty lists', () => {
    expect(
      readLiveQuestFrame(frame({ id: 'q1', sessionId: 'nb1', images: [], promptMeta: { functionCalls: [] } }))?.hasParts
    ).toBe(false);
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

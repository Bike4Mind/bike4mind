import { describe, expect, it } from 'vitest';
import { STOPPED_TURN_WINDOW_MS, supersededTurnIds } from './supersededTurns';

const NOW = 1_000_000;
const voice = { session: { inputMode: 'voice' } };
const user = (content: string) => ({ role: 'user' as const, content });
const agent = (content: string) => ({ role: 'assistant' as const, content });
const at = (msAgo: number) => new Date(NOW - msAgo);

describe('supersededTurnIds', () => {
  it('replaces a running turn whose text was revised and dropped from the history', () => {
    const recent = [{ id: 'old', prompt: 'practice in speaking', status: 'running', promptMeta: voice }];
    const messages = [user('Hello.'), agent('Hi!'), user('practicing speaking')];
    expect(supersededTurnIds(recent, 'practicing speaking', messages, NOW)).toEqual(['old']);
  });

  it('replaces a turn ElevenLabs just cancelled, but not an older stopped one', () => {
    const recent = [
      { id: 'cut', prompt: 'Tell me about', status: 'stopped', timestamp: at(2_000), promptMeta: voice },
      {
        id: 'stale',
        prompt: 'something else',
        status: 'stopped',
        timestamp: at(STOPPED_TURN_WINDOW_MS + 1),
        promptMeta: voice,
      },
    ];
    const messages = [user('Tell me about Paris')];
    expect(supersededTurnIds(recent, 'Tell me about Paris', messages, NOW)).toEqual(['cut']);
  });

  it('keeps turns the history still has, finished, deleted and typed turns, and the same text', () => {
    const recent = [
      { id: 'heard', prompt: 'Hello.', status: 'running', promptMeta: voice },
      { id: 'done', prompt: 'earlier try', status: 'done', promptMeta: voice },
      { id: 'gone', prompt: 'removed', status: 'stopped', timestamp: at(1_000), deletedAt: at(500), promptMeta: voice },
      { id: 'typed', prompt: 'typed note', status: 'running', promptMeta: null },
      { id: 'same', prompt: 'next', status: 'running', promptMeta: voice },
    ];
    const messages = [user('Hello.'), agent('Hi!'), user('next')];
    expect(supersededTurnIds(recent, 'next', messages, NOW)).toEqual([]);
  });
});

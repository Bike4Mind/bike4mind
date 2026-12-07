import { describe, expect, it } from 'vitest';
import { supersededTurnIds } from './supersededTurns';

const voice = { session: { inputMode: 'voice' } };
const user = (content: string) => ({ role: 'user' as const, content });
const agent = (content: string) => ({ role: 'assistant' as const, content });

describe('supersededTurnIds', () => {
  it('replaces a running turn whose text was revised and dropped from the history', () => {
    const recent = [{ id: 'old', prompt: 'practice in speaking', status: 'running', promptMeta: voice }];
    const messages = [user('Hello.'), agent('Hi!'), user('practicing speaking')];
    expect(supersededTurnIds(recent, 'practicing speaking', messages)).toEqual(['old']);
  });

  it('keeps turns the history still has, finished turns, typed turns and the same text', () => {
    const recent = [
      { id: 'heard', prompt: 'Hello.', status: 'running', promptMeta: voice },
      { id: 'done', prompt: 'earlier try', status: 'done', promptMeta: voice },
      { id: 'typed', prompt: 'typed note', status: 'running', promptMeta: null },
      { id: 'same', prompt: 'next', status: 'running', promptMeta: voice },
    ];
    const messages = [user('Hello.'), agent('Hi!'), user('next')];
    expect(supersededTurnIds(recent, 'next', messages)).toEqual([]);
  });
});

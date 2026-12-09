import { describe, expect, it } from 'vitest';
import { STOPPED_TURN_WINDOW_MS, questsHidingTurns, repeatedTurnIds, supersededTurnIds } from './supersededTurns';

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

describe('repeatedTurnIds', () => {
  const said = 'I think speaking would be fine.';

  it('finds the earlier copies of this turn, running or just cancelled', () => {
    const recent = [
      { id: 'second', prompt: said, status: 'running', timestamp: at(800), promptMeta: voice },
      { id: 'first', prompt: said, status: 'stopped', timestamp: at(1_800), promptMeta: voice },
    ];
    const messages = [user('Hello.'), agent('Hi!'), user(said)];
    expect(repeatedTurnIds(recent, said, messages, NOW)).toEqual(['first', 'second']);
  });

  it('keeps a turn with the same words that the conversation still holds', () => {
    const recent = [
      { id: 'copy', prompt: 'Stop.', status: 'running', timestamp: at(500), promptMeta: voice },
      { id: 'heard', prompt: 'Stop.', status: 'stopped', timestamp: at(4_000), promptMeta: voice },
    ];
    const messages = [user('Stop.'), agent('Okay, I'), user('Stop.')];
    expect(repeatedTurnIds(recent, 'Stop.', messages, NOW)).toEqual(['copy']);
  });

  it('lets a finished earlier turn account for the words before a cancelled copy does', () => {
    const recent = [
      { id: 'copy', prompt: 'Yes.', status: 'stopped', timestamp: at(1_000), promptMeta: voice },
      { id: 'earlier', prompt: 'Yes.', status: 'done', timestamp: at(30_000), promptMeta: voice },
    ];
    const messages = [user('Yes.'), agent('Great.'), user('Yes.')];
    expect(repeatedTurnIds(recent, 'Yes.', messages, NOW)).toEqual(['copy']);
  });

  // Short answers recur in a call; only the turn right before this one can be the same words said twice.
  it('still finds a copy when the same words were said several turns ago', () => {
    const recent = [{ id: 'copy', prompt: 'Yes.', status: 'running', timestamp: at(600), promptMeta: voice }];
    const messages = [user('Yes.'), agent('Great.'), user('Tell me more.'), agent('Sure.'), user('Yes.')];
    expect(repeatedTurnIds(recent, 'Yes.', messages, NOW)).toEqual(['copy']);
  });

  it('leaves finished, long-stopped, deleted, typed and differently worded turns alone', () => {
    const recent = [
      { id: 'done', prompt: said, status: 'done', timestamp: at(2_000), promptMeta: voice },
      { id: 'stale', prompt: said, status: 'stopped', timestamp: at(STOPPED_TURN_WINDOW_MS + 1), promptMeta: voice },
      { id: 'gone', prompt: said, status: 'stopped', timestamp: at(1_000), deletedAt: at(500), promptMeta: voice },
      { id: 'typed', prompt: said, status: 'running', timestamp: at(900), promptMeta: null },
      { id: 'revised', prompt: 'I think speaking', status: 'running', timestamp: at(700), promptMeta: voice },
    ];
    expect(repeatedTurnIds(recent, said, [user(said)], NOW)).toEqual([]);
  });
});

describe('questsHidingTurns', () => {
  class Quests {
    private rows = ['q5', 'q4', 'q3', 'q2', 'q1'].map(id => ({ id }));
    asked: number[] = [];
    async getMostRecentChatHistory(_sessionId: string, limit: number) {
      this.asked.push(limit);
      return this.rows.slice(0, limit);
    }
    async newestId() {
      return this.rows[0].id;
    }
  }

  it('leaves the hidden turns out of the history and still fills the window', async () => {
    const quests = new Quests();
    const history = await questsHidingTurns(quests, ['q4', 'q3']).getMostRecentChatHistory('s', 2);
    expect(history.map(q => q.id)).toEqual(['q5', 'q2']);
    expect(quests.asked).toEqual([4]);
  });

  it('passes every other read to the repository itself', async () => {
    expect(await questsHidingTurns(new Quests(), ['q4']).newestId()).toBe('q5');
  });
});

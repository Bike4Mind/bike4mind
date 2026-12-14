import { describe, it, expect } from 'vitest';
import { Quest, questRepository } from '../models/content/QuestModel';
import { setupMongoTest } from './utils';

describe('questRepository.upsertRealtimeVoiceTurn', () => {
  setupMongoTest();

  it('keeps one row per turn id and leaves the timestamp alone on update', async () => {
    const first = await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-1', 'u1', { prompt: 'Hi', reply: '' });
    const second = await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-1', 'u1', {
      prompt: 'Hi there',
      reply: 'Hello',
    });

    expect(await Quest.countDocuments({ sessionId: 's1' })).toBe(1);
    expect(String(second!._id)).toBe(String(first!._id));
    expect(second!.timestamp.getTime()).toBe(first!.timestamp.getTime());
    expect(second!.prompt).toBe('Hi there');
    expect(second!.replies).toEqual(['Hello']);
    expect(second!.type).toBe('message');
  });

  it('derives status from whether there is a reply', async () => {
    const open = await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-1', 'u1', { prompt: 'Hi', reply: '' });
    expect(open!.status).toBe('stopped');
    expect(open!.replies).toEqual([]);

    const answered = await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-1', 'u1', {
      prompt: 'Hi',
      reply: 'Hello',
    });
    expect(answered!.status).toBe('done');
  });

  it('allows an empty prompt', async () => {
    const turn = await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-2', 'u1', { prompt: '', reply: 'Hello' });
    expect(turn!.prompt).toBe('');
  });

  it('gives another owner reusing the turn id a separate row', async () => {
    await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-1', 'u1', { prompt: 'mine', reply: 'a' });
    await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-1', 'u2', { prompt: 'theirs', reply: 'b' });

    const rows = await Quest.find({ sessionId: 's1', conversationItemId: 'turn-1' }).lean();
    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.prompt).sort()).toEqual(['mine', 'theirs']);
  });

  it('refuses a second row for the same turn, and keeps one row when two first writes race', async () => {
    await Quest.createIndexes();
    const turn = {
      sessionId: 's1',
      conversationItemId: 'turn-1',
      type: 'message',
      prompt: 'Hi',
      timestamp: new Date(),
      promptMeta: { session: { id: 's1', userId: 'u1', inputMode: 'voice' } },
    };
    await Quest.create(turn);
    await expect(Quest.create(turn)).rejects.toMatchObject({ code: 11000 });
    await Quest.deleteMany({});

    await Promise.all(
      ['Hi', 'Hi there', 'Hi there!'].map(prompt =>
        questRepository.upsertRealtimeVoiceTurn('s1', 'turn-2', 'u1', { prompt, reply: '' })
      )
    );
    expect(await Quest.countDocuments({ sessionId: 's1', conversationItemId: 'turn-2' })).toBe(1);
  });

  it('persists the voice input mode with the session binding', async () => {
    await questRepository.upsertRealtimeVoiceTurn('s1', 'turn-1', 'u1', { prompt: 'Hi', reply: 'Hello' });

    const row = await Quest.findOne({ sessionId: 's1' }).lean();
    expect(row?.promptMeta?.session).toMatchObject({ id: 's1', userId: 'u1', inputMode: 'voice' });
  });
});

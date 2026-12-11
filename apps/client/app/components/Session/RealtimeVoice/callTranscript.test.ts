import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post } }));

import { createCallTranscript, onRealtimeTurnSaved } from './callTranscript';

const TURNS = '/api/voice/realtime/sessions/nb-1/turns';
type TurnBody = { turnId: string; prompt: string; reply: string };
const turnPosts = () => h.post.mock.calls.filter(call => call[0] === TURNS).map(call => call[1] as TurnBody);

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('createCallTranscript', () => {
  beforeEach(() => {
    h.post.mockReset();
    h.post.mockImplementation(async (_url: string, body: TurnBody) => ({ data: { quest: { id: body.turnId } } }));
  });

  it("saves the caller's line and the answer as one exchange of the call's notebook", async () => {
    const transcript = createCallTranscript('nb-1');

    transcript.user(' hello ');
    await flush();
    transcript.agent('Hi there');
    await flush();

    const [first, second] = turnPosts();
    expect(first).toEqual({ turnId: expect.any(String), prompt: 'hello', reply: '' });
    expect(second).toEqual({ turnId: first.turnId, prompt: 'hello', reply: 'Hi there' });
  });

  it('re-saves an answer cut back by a correction and ignores one that matches nothing', async () => {
    const transcript = createCallTranscript('nb-1');
    transcript.user('tell me');
    await flush();
    transcript.agent('one two three four');
    await flush();

    transcript.correct('nope', 'n');
    await flush();
    expect(turnPosts()).toHaveLength(2);

    transcript.correct('one two three four', 'one two...');
    await flush();
    expect(turnPosts().at(-1)).toMatchObject({ prompt: 'tell me', reply: 'one two...' });
  });

  it('tells each listener the saved row until it unsubscribes', async () => {
    const heard = vi.fn();
    const stop = onRealtimeTurnSaved(heard);
    const transcript = createCallTranscript('nb-1');

    transcript.user('hi');
    await flush();
    expect(heard).toHaveBeenCalledWith('nb-1', { id: turnPosts()[0].turnId });

    stop();
    transcript.agent('yo');
    await flush();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('keeps going after a save fails', async () => {
    h.post.mockRejectedValueOnce(new Error('offline'));
    const transcript = createCallTranscript('nb-1');

    transcript.user('one');
    await flush();
    transcript.agent('two');
    await flush();

    expect(turnPosts().at(-1)).toMatchObject({ prompt: 'one', reply: 'two' });
  });
});

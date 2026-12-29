import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ChatFrame,
  OmittedContentLoader,
  RUNNING_LOAD_INTERVAL_MS,
  TERMINAL_RETRY_DELAYS_MS,
} from './omittedContentLoader';

const omitted = (status: 'running' | 'done' | 'stopped', quest = {}): ChatFrame => ({
  action: 'streamed_chat_completion',
  statusMessage: null,
  contentOmitted: true,
  quest: { id: 'q1', sessionId: 's1', type: 'message', status, ...quest },
});
const saved = (status: string, replies: string[]) => ({ id: 'q1', sessionId: 's1', prompt: 'Hi', status, replies });
const totalRetryMs = TERMINAL_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);

describe('OmittedContentLoader', () => {
  const load = vi.fn();
  const dispatch = vi.fn();
  let loader: OmittedContentLoader;
  const replies = () => dispatch.mock.calls.map(([frame]) => [frame.quest.status, frame.quest.replies]);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    load.mockReset();
    dispatch.mockReset();
    loader = new OmittedContentLoader({ load, dispatch });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('delivers one final frame with the saved reply', async () => {
    load.mockResolvedValue(saved('done', ['whole reply']));
    loader.accept(omitted('done', { creditsUsed: 3 }));
    expect(dispatch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);

    expect(load).toHaveBeenCalledExactlyOnceWith('s1', 'q1');
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      action: 'streamed_chat_completion',
      statusMessage: null,
      quest: { ...saved('done', ['whole reply']), type: 'message', creditsUsed: 3 },
    });
  });

  it('waits for the final save, and merges a repeated final frame into the same load', async () => {
    load.mockResolvedValueOnce(saved('running', ['part'])).mockResolvedValue(saved('done', ['whole']));
    loader.accept(omitted('done'));
    loader.accept(omitted('done', { creditsUsed: 5 }));
    await vi.advanceTimersByTimeAsync(totalRetryMs);

    expect(load).toHaveBeenCalledTimes(2);
    expect(replies()).toEqual([['done', ['whole']]]);
    expect(dispatch.mock.calls[0][0].quest.creditsUsed).toBe(5);
  });

  it('still ends the turn when the saved reply cannot be loaded', async () => {
    load.mockRejectedValue(new Error('offline'));
    const frame = omitted('done');
    loader.accept(frame);
    await vi.advanceTimersByTimeAsync(totalRetryMs);

    expect(load).toHaveBeenCalledTimes(TERMINAL_RETRY_DELAYS_MS.length + 1);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(frame);
  });

  it('passes running frames on at once and loads the partial reply at most once per save interval', async () => {
    load.mockResolvedValue(saved('running', ['part']));
    for (let i = 0; i < 20; i++) loader.accept(omitted('running'));
    expect(dispatch).toHaveBeenCalledTimes(20);
    await vi.advanceTimersByTimeAsync(RUNNING_LOAD_INTERVAL_MS - 1);
    loader.accept(omitted('running'));
    expect(load).toHaveBeenCalledTimes(1);
    expect(replies().filter(([, text]) => text)).toEqual([['running', ['part']]]);

    await vi.advanceTimersByTimeAsync(1);
    loader.accept(omitted('running'));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('drops a partial reply that loads after the turn ended', async () => {
    let finishPartial: (quest: unknown) => void = () => {};
    load.mockReturnValueOnce(new Promise(resolve => (finishPartial = resolve)));
    load.mockResolvedValue(saved('done', ['whole']));
    loader.accept(omitted('running'));
    loader.accept(omitted('done'));
    await vi.advanceTimersByTimeAsync(0);
    finishPartial(saved('running', ['part']));
    await vi.advanceTimersByTimeAsync(0);

    expect(replies()).toEqual([
      ['running', undefined],
      ['done', ['whole']],
    ]);
  });

  it('reads a stopped reply again when its closing frame arrives during the first read', async () => {
    let finishFirst: (quest: unknown) => void = () => {};
    load.mockReturnValueOnce(new Promise(resolve => (finishFirst = resolve)));
    load.mockResolvedValue(saved('stopped', ['part, and the rest']));
    loader.accept(omitted('stopped'));
    loader.accept(omitted('stopped'));
    finishFirst(saved('stopped', ['part']));
    await vi.advanceTimersByTimeAsync(totalRetryMs);

    expect(replies()).toEqual([['stopped', ['part, and the rest']]]);
  });

  it('passes a complete frame on, and drops a partial reply still loading when it ends the turn', async () => {
    let finishPartial: (quest: unknown) => void = () => {};
    load.mockReturnValueOnce(new Promise(resolve => (finishPartial = resolve)));
    loader.accept(omitted('running'));
    const { contentOmitted: _omitted, ...complete } = omitted('done', { replies: ['short'] });
    loader.accept(complete);
    finishPartial(saved('running', ['part']));
    await vi.advanceTimersByTimeAsync(0);

    expect(load).toHaveBeenCalledTimes(1);
    expect(replies()).toEqual([
      ['running', undefined],
      ['done', ['short']],
    ]);
  });
});

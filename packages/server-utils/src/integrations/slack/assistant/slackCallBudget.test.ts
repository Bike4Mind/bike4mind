import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebClient } from '@slack/web-api';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';

vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: {} }));

const { createSlackAssistantBudgets, createSlackCallBudget, runAssistantSlackCall } = await import('./slackCallBudget');
const { SlackWebApiAssistantBackend } = await import('./webApiBackend');

const installation = { slackAppId: 'A1', slackTeamId: 'T1', appHome: 'own' } as const;
const open = { granted: true, paused: false, retryAt: new Date() };

function setup(taken: unknown = open) {
  const store = {
    takeFromCallBudget: vi.fn(async () => taken as typeof open),
    pauseCallBudget: vi.fn(async () => ({ pausedUntil: new Date() })),
  };
  const options = { store, random: () => 0.5 };
  return {
    store,
    budget: createSlackCallBudget(installation, options),
    budgets: createSlackAssistantBudgets(installation, options),
  };
}

const searchClient = (messages: ReturnType<typeof vi.fn>) => ({ search: { messages } }) as unknown as WebClient;

afterEach(() => vi.useRealTimers());

describe('createSlackCallBudget', () => {
  it('counts per app, workspace and method, and gives background its own smaller part', async () => {
    const { store, budget } = setup();
    await budget.take('assistant');
    await budget.take('background');
    expect(store.takeFromCallBudget.mock.calls).toEqual([
      ['slack-call-budget:A1:T1:search', { lane: 'assistant', limit: 12, laneLimit: 12, windowMs: 60_000 }, undefined],
      ['slack-call-budget:A1:T1:search', { lane: 'background', limit: 12, laneLimit: 5, windowMs: 60_000 }, undefined],
    ]);
  });

  it.each([
    [30, 35_000],
    [undefined, 65_000],
    [0, 65_000],
    [Number.NaN, 65_000],
  ])('pauses for Retry-After %s plus jitter', async (retryAfter, pauseMs) => {
    const { store, budget } = setup();
    await budget.recordRateLimit(retryAfter);
    expect(store.pauseCallBudget).toHaveBeenCalledWith(
      'slack-call-budget:A1:T1:search',
      expect.objectContaining({ pauseMs }),
      undefined
    );
  });

  it('reads a store that does not answer as a failure', async () => {
    vi.useFakeTimers();
    const { store, budget } = setup();
    store.takeFromCallBudget.mockReturnValue(new Promise(() => {}));
    const outcome = expect(budget.take('background')).rejects.toThrow('did not answer in time');
    await vi.advanceTimersByTimeAsync(2_000);
    await outcome;
  });
});

describe('the assistant search under a budget', () => {
  it('searches as before while there is budget, counting one call', async () => {
    const { store, budgets } = setup();
    const messages = vi.fn(async () => ({
      messages: { matches: [{ ts: '1.000001', text: 'hi', channel: { id: 'C1', name: 'eng' } }], total: 3 },
    }));
    const params = { query: 'release', limit: 20 };
    const counted = await new SlackWebApiAssistantBackend(searchClient(messages), budgets).searchMessages(params);
    expect(counted).toEqual(await new SlackWebApiAssistantBackend(searchClient(messages)).searchMessages(params));
    expect(messages.mock.calls[0]).toEqual(messages.mock.calls[1]);
    expect(store.takeFromCallBudget).toHaveBeenCalledTimes(1);
  });

  it('answers out of budget in plain words, without a Slack call', async () => {
    const { budgets } = setup({ granted: false, paused: false, retryAt: new Date(Date.now() + 9_000) });
    const messages = vi.fn();
    const search = new SlackWebApiAssistantBackend(searchClient(messages), budgets).searchMessages({
      query: 'x',
      limit: 5,
    });
    await expect(search).rejects.toMatchObject({
      code: 'rate_limited',
      message: 'Slack is limiting requests right now. Try again in a minute.',
    });
    expect(messages).not.toHaveBeenCalled();
  });

  it('says how long Slack asked to wait while paused', async () => {
    const { budget } = setup({ granted: false, paused: true, retryAt: new Date(Date.now() + 30_000) });
    await expect(runAssistantSlackCall(budget, vi.fn())).rejects.toThrow(/Slack asked to wait (29|30) seconds/);
  });

  it('records a rate limit for the whole workspace and keeps the same answer', async () => {
    const { store, budgets } = setup();
    const messages = vi.fn().mockRejectedValue({ code: 'slack_webapi_rate_limited_error', retryAfter: 12 });
    const search = new SlackWebApiAssistantBackend(searchClient(messages), budgets).searchMessages({
      query: 'x',
      limit: 5,
    });
    await expect(search).rejects.toThrow('Slack asked to wait 12 seconds.');
    expect(store.pauseCallBudget).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ pauseMs: 17_000 }),
      undefined
    );
    expect(messages).toHaveBeenCalledTimes(1);
  });

  it('works as it did before when the store fails', async () => {
    const { store, budget } = setup();
    store.takeFromCallBudget.mockRejectedValue(new Error('down'));
    store.pauseCallBudget.mockRejectedValue(new Error('down'));
    await expect(runAssistantSlackCall(budget, async () => 'found')).resolves.toBe('found');
    const limited = new SlackAssistantError('rate_limited', { retryAfterSeconds: 5 });
    await expect(runAssistantSlackCall(budget, () => Promise.reject(limited))).rejects.toBe(limited);
  });

  it('does not pause for other failures', async () => {
    const { store, budget } = setup();
    await expect(
      runAssistantSlackCall(budget, () => Promise.reject(new SlackAssistantError('unavailable')))
    ).rejects.toThrow();
    expect(store.pauseCallBudget).not.toHaveBeenCalled();
  });
});

describe('the assistant reads under a budget', () => {
  const ROOT = '1712345678.000001';
  const REPLY = '1712345678.000005';
  const limited = { code: 'slack_webapi_rate_limited_error', retryAfter: 12 };
  const refused = { granted: false, paused: false, retryAt: new Date() };
  const key = (method: string) => `slack-call-budget:A1:T1:${method}`;

  function reader(appHome: 'own' | 'other' = 'own') {
    const { store } = setup();
    const history = vi.fn(async (): Promise<unknown> => ({ messages: [] }));
    const replies = vi.fn(async (): Promise<unknown> => ({ messages: [] }));
    const client = { conversations: { history, replies }, users: { info: vi.fn() } } as unknown as WebClient;
    const budgets = createSlackAssistantBudgets({ ...installation, appHome }, { store, random: () => 0.5 });
    const counted = () => store.takeFromCallBudget.mock.calls.map(call => (call as unknown[])[0]);
    return { store, history, replies, counted, backend: new SlackWebApiAssistantBackend(client, budgets) };
  }

  it.each([
    ['own', 30, 60_000],
    ['other', 1, 65_000],
  ] as const)('limits each read method on its own (app home: %s)', async (appHome, limit, windowMs) => {
    const { store, backend } = reader(appHome);
    await backend.readMessage({ channelId: 'C1', messageTs: REPLY });
    const params = { lane: 'assistant', limit, laneLimit: limit, windowMs };
    expect(store.takeFromCallBudget.mock.calls).toEqual([
      [key('history'), params, undefined],
      [key('replies'), params, undefined],
    ]);
  });

  it('counts one call for a message found in channel history', async () => {
    const { history, counted, backend } = reader();
    history.mockResolvedValue({ messages: [{ ts: ROOT, text: 'hi' }] });
    expect(await backend.readMessage({ channelId: 'C1', messageTs: ROOT })).toMatchObject({ text: 'hi' });
    expect(counted()).toEqual([key('history')]);
  });

  it('counts both calls when a linked reply leads to its root', async () => {
    const { replies, counted, backend } = reader();
    replies.mockResolvedValueOnce({ messages: [{ ts: REPLY, text: 'r', thread_ts: ROOT }] });
    await backend.readThread({ ref: { channelId: 'C1', messageTs: REPLY }, limit: 5 });
    expect(replies).toHaveBeenCalledTimes(2);
    expect(counted()).toEqual([key('replies'), key('replies')]);
  });

  it('answers rate limited, not "not found", when the second call of a read is refused', async () => {
    const message = reader();
    message.store.takeFromCallBudget.mockResolvedValueOnce(open).mockResolvedValueOnce(refused);
    await expect(message.backend.readMessage({ channelId: 'C1', messageTs: REPLY })).rejects.toMatchObject({
      code: 'rate_limited',
      message: 'Slack is limiting requests right now. Try again in a minute.',
    });
    expect(message.replies).not.toHaveBeenCalled();

    const thread = reader();
    thread.replies.mockResolvedValueOnce({ messages: [{ ts: REPLY, text: 'r', thread_ts: ROOT }] });
    thread.store.takeFromCallBudget.mockResolvedValueOnce(open).mockResolvedValueOnce(refused);
    await expect(
      thread.backend.readThread({ ref: { channelId: 'C1', messageTs: REPLY }, limit: 5 })
    ).rejects.toMatchObject({ code: 'rate_limited' });
    expect(thread.replies).toHaveBeenCalledTimes(1);
  });

  it.each(['history', 'replies'] as const)('pauses only %s when Slack limits it', async method => {
    const { store, backend, ...calls } = reader();
    calls[method].mockRejectedValue(limited);
    await expect(backend.readMessage({ channelId: 'C1', messageTs: REPLY })).rejects.toThrow(
      'Slack asked to wait 12 seconds.'
    );
    expect(store.pauseCallBudget).toHaveBeenCalledExactlyOnceWith(
      key(method),
      expect.objectContaining({ pauseMs: 17_000 }),
      undefined
    );
  });

  it('still reads when the store fails', async () => {
    const { store, history, backend } = reader();
    store.takeFromCallBudget.mockRejectedValue(new Error('down'));
    history.mockResolvedValue({ messages: [{ ts: ROOT, text: 'hi' }] });
    expect(await backend.readMessage({ channelId: 'C1', messageTs: ROOT })).toMatchObject({ text: 'hi' });
  });

  it('reports the whole thread size when Slack returns fewer messages than asked for', async () => {
    const { replies, backend } = reader('other');
    const page = Array.from({ length: 15 }, (_, i) => ({ ts: `1712345678.0000${10 + i}`, text: 'm' }));
    replies.mockResolvedValue({ messages: [{ ...page[0], reply_count: 39 }, ...page.slice(1)] });
    const result = await backend.readThread({ ref: { channelId: 'C1', messageTs: page[0].ts }, limit: 50 });
    expect(result.messages).toHaveLength(15);
    expect(result.total).toBe(40);
  });
});

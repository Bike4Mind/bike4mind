import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebClient } from '@slack/web-api';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';

vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: {} }));

const { createSlackCallBudget, runAssistantSlackCall } = await import('./slackCallBudget');
const { SlackWebApiAssistantBackend } = await import('./webApiBackend');

const installation = { slackAppId: 'A1', slackTeamId: 'T1' };
const open = { granted: true, paused: false, retryAt: new Date() };

function setup(taken: unknown = open) {
  const store = {
    takeFromCallBudget: vi.fn(async () => taken as typeof open),
    pauseCallBudget: vi.fn(async () => ({ pausedUntil: new Date() })),
  };
  return { store, budget: createSlackCallBudget(installation, { store, random: () => 0.5 }) };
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
    const { store, budget } = setup();
    const messages = vi.fn(async () => ({
      messages: { matches: [{ ts: '1.000001', text: 'hi', channel: { id: 'C1', name: 'eng' } }], total: 3 },
    }));
    const params = { query: 'release', limit: 20 };
    const counted = await new SlackWebApiAssistantBackend(searchClient(messages), budget).searchMessages(params);
    expect(counted).toEqual(await new SlackWebApiAssistantBackend(searchClient(messages)).searchMessages(params));
    expect(messages.mock.calls[0]).toEqual(messages.mock.calls[1]);
    expect(store.takeFromCallBudget).toHaveBeenCalledTimes(1);
  });

  it('answers out of budget in plain words, without a Slack call', async () => {
    const { budget } = setup({ granted: false, paused: false, retryAt: new Date(Date.now() + 9_000) });
    const messages = vi.fn();
    const search = new SlackWebApiAssistantBackend(searchClient(messages), budget).searchMessages({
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
    const { store, budget } = setup();
    const messages = vi.fn().mockRejectedValue({ code: 'slack_webapi_rate_limited_error', retryAfter: 12 });
    const search = new SlackWebApiAssistantBackend(searchClient(messages), budget).searchMessages({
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

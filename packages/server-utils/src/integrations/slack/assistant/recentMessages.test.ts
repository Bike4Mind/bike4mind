import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SlackAssistantError } from '@bike4mind/common/slack/assistantTools';

const { loadSlackUserLink, decryptToken } = vi.hoisted(() => ({ loadSlackUserLink: vi.fn(), decryptToken: vi.fn() }));
vi.mock('./slackUserLink', () => ({ loadSlackUserLink }));
vi.mock('../../../security/tokenEncryption', () => ({ decryptToken }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: {} }));

const { readRecentSlackMessages } = await import('./recentMessages');

const NOW = new Date('2026-03-10T12:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const connected = {
  status: 'connected',
  workspaceName: 'Acme',
  encryptedUserToken: 'sealed',
  installation: { slackAppId: 'A1', slackTeamId: 'T1' },
};

function setup() {
  const deps = {
    store: {
      bookTurn: vi.fn(async (_key: string, _id: string, params: { rebook?: { notBefore: Date } }) =>
        params.rebook ? { due: true, nextTurnAt: params.rebook.notBefore } : { due: true, nextTurnAt: later(120) }
      ),
      takeFromCallBudget: vi.fn(async () => ({ granted: true, paused: false, retryAt: NOW })),
      pauseCallBudget: vi.fn(async () => ({ pausedUntil: later(300) })),
    },
    search: vi.fn(async () => ({ messages: [], truncated: false })),
    clock: () => NOW,
    random: () => 0,
  };
  const read = (over: Partial<Parameters<typeof readRecentSlackMessages>[0]> = {}) =>
    readRecentSlackMessages({ userId: 'u1', authOrigin: 'session', lookbackHours: 1, ...over }, deps);
  return { deps, read };
}

beforeEach(() => {
  vi.clearAllMocks();
  loadSlackUserLink.mockResolvedValue(connected);
  decryptToken.mockReturnValue('xoxp-test');
});

describe('readRecentSlackMessages', () => {
  it('reads once on the person token and says when to ask again', async () => {
    const { deps, read } = setup();
    expect(await read()).toEqual({
      status: 'ok',
      workspaceName: 'Acme',
      messages: [],
      truncated: false,
      nextRefreshAt: later(120).toISOString(),
    });
    expect(deps.search).toHaveBeenCalledTimes(1);
    expect(deps.search).toHaveBeenCalledWith({ token: 'xoxp-test', windowStartMs: NOW.getTime() - 3_600_000 });
    expect(deps.store.takeFromCallBudget).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ lane: 'background', laneLimit: 5 }),
      NOW
    );
  });

  it.each(['apiKey', 'internal'] as const)('gives a %s caller nothing, without a lookup', async authOrigin => {
    const { deps, read } = setup();
    expect(await read({ authOrigin })).toEqual({ status: 'not_connected' });
    expect(loadSlackUserLink).not.toHaveBeenCalled();
    expect(deps.search).not.toHaveBeenCalled();
  });

  it.each(['not_connected', 'needs_reconnect', 'workspace_not_installed'])('reports a %s link', async status => {
    loadSlackUserLink.mockResolvedValue({ ...connected, status, encryptedUserToken: null, installation: null });
    const { deps, read } = setup();
    expect(await read()).toEqual({ status });
    expect(deps.store.bookTurn).not.toHaveBeenCalled();
    expect(deps.search).not.toHaveBeenCalled();
  });

  it.each([
    [0, 1],
    [-3, 1],
    [Number.NaN, 1],
    [6, 6],
    [500, 24],
  ])('reads lookbackHours %s as %s', async (lookbackHours, hours) => {
    const { deps, read } = setup();
    await read({ lookbackHours });
    expect(deps.search).toHaveBeenCalledWith(
      expect.objectContaining({ windowStartMs: NOW.getTime() - hours * 3_600_000 })
    );
  });

  it('waits, spending no budget, when it is not the person turn', async () => {
    const { deps, read } = setup();
    deps.store.bookTurn.mockResolvedValue({ due: false, nextTurnAt: later(45) });
    expect(await read()).toEqual({ status: 'wait', nextRefreshAt: later(45).toISOString() });
    expect(deps.store.takeFromCallBudget).not.toHaveBeenCalled();
    expect(deps.search).not.toHaveBeenCalled();
  });

  it('waits when the budget is used up', async () => {
    const { deps, read } = setup();
    deps.store.takeFromCallBudget.mockResolvedValue({ granted: false, paused: false, retryAt: later(30) });
    expect(await read()).toEqual({ status: 'wait', nextRefreshAt: later(30).toISOString() });
    expect(deps.search).not.toHaveBeenCalled();
  });

  it('pauses the workspace and waits when Slack says rate limited, without a second call', async () => {
    const { deps, read } = setup();
    deps.search.mockRejectedValue(new SlackAssistantError('rate_limited', { retryAfterSeconds: 290 }));
    expect(await read()).toEqual({ status: 'wait', nextRefreshAt: later(300).toISOString() });
    expect(deps.store.pauseCallBudget).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ pauseMs: 290_000 }),
      NOW
    );
    expect(deps.search).toHaveBeenCalledTimes(1);
  });

  it('keeps the person spacing when the pause is shorter', async () => {
    const { deps, read } = setup();
    deps.search.mockRejectedValue(new SlackAssistantError('rate_limited', { retryAfterSeconds: 1 }));
    deps.store.pauseCallBudget.mockResolvedValue({ pausedUntil: later(1) });
    expect(await read()).toEqual({ status: 'wait', nextRefreshAt: later(120).toISOString() });
  });

  it.each(['bookTurn', 'takeFromCallBudget'] as const)('makes no Slack call when %s fails', async method => {
    const { deps, read } = setup();
    deps.store[method].mockRejectedValue(new Error('down'));
    expect(await read()).toEqual({ status: 'unavailable', nextRefreshAt: later(120).toISOString() });
    expect(deps.search).not.toHaveBeenCalled();
  });

  it('makes no Slack call when the link cannot be loaded, opened or attributed', async () => {
    const { deps, read } = setup();
    loadSlackUserLink.mockRejectedValueOnce(new Error('down'));
    expect((await read()).status).toBe('unavailable');
    decryptToken.mockImplementationOnce(() => {
      throw new Error('bad key');
    });
    expect((await read()).status).toBe('unavailable');
    loadSlackUserLink.mockResolvedValueOnce({ ...connected, installation: null });
    expect((await read()).status).toBe('unavailable');
    decryptToken.mockReturnValueOnce(null);
    expect((await read()).status).toBe('needs_reconnect');
    expect(deps.search).not.toHaveBeenCalled();
  });

  it.each([
    [new SlackAssistantError('not_connected'), 'needs_reconnect'],
    [new SlackAssistantError('missing_scope'), 'needs_reconnect'],
    [new SlackAssistantError('unavailable'), 'unavailable'],
    [new TypeError('x'), 'unavailable'],
  ])('maps a failed read to a status', async (error, status) => {
    const { deps, read } = setup();
    deps.search.mockRejectedValue(error);
    expect((await read()).status).toBe(status);
    expect(deps.store.pauseCallBudget).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loadSlackUserLink } = vi.hoisted(() => ({ loadSlackUserLink: vi.fn() }));
vi.mock('./slackUserLink', () => ({ loadSlackUserLink }));
vi.mock('../../../security/tokenEncryption', () => ({ decryptToken: (value: string | null) => value }));
const { WebClient } = vi.hoisted(() => ({ WebClient: vi.fn() }));
vi.mock('@slack/web-api', () => ({ WebClient }));
const { takeFromCallBudget } = vi.hoisted(() => ({ takeFromCallBudget: vi.fn() }));
vi.mock('@bike4mind/database/models/infra/ops/CacheModel', () => ({ cacheRepository: { takeFromCallBudget } }));

const { resolveSlackAssistant } = await import('./resolveSlackAssistant');

describe('resolveSlackAssistant', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(['apiKey', 'internal'] as const)('gives a %s turn nothing, without a lookup', async authOrigin => {
    expect(await resolveSlackAssistant({ userId: 'u1', authOrigin, slackUserId: 'U1' })).toBeNull();
    expect(loadSlackUserLink).not.toHaveBeenCalled();
  });

  it('skips the lookup for a user with no Slack link', async () => {
    expect(await resolveSlackAssistant({ userId: 'u1', authOrigin: 'session' })).toBeNull();
    expect(loadSlackUserLink).not.toHaveBeenCalled();
  });

  it('gives nothing unless the link is connected', async () => {
    loadSlackUserLink.mockResolvedValue({ status: 'needs_reconnect', workspaceName: null, encryptedUserToken: null });
    expect(await resolveSlackAssistant({ userId: 'u1', authOrigin: 'session', slackUserId: 'U1' })).toBeNull();
  });

  it('builds a backend for a connected session turn', async () => {
    loadSlackUserLink.mockResolvedValue({
      status: 'connected',
      workspaceName: 'Acme',
      encryptedUserToken: 'xoxp-test',
    });
    const backend = await resolveSlackAssistant({ userId: 'u1', authOrigin: 'session', slackUserId: 'U1' });
    expect(backend).not.toBeNull();
    expect(typeof backend?.searchMessages).toBe('function');
    expect(loadSlackUserLink).toHaveBeenCalledWith('u1');
    // Fails fast on a throttle instead of sleeping through the turn.
    expect(WebClient).toHaveBeenCalledWith(
      'xoxp-test',
      expect.objectContaining({
        rejectRateLimitedCalls: true,
        retryConfig: { retries: 0 },
        timeout: expect.any(Number),
      })
    );
  });

  it('counts its searches in the budget of the linked app and workspace', async () => {
    loadSlackUserLink.mockResolvedValue({
      status: 'connected',
      workspaceName: 'Acme',
      encryptedUserToken: 'xoxp-test',
      installation: { slackAppId: 'A1', slackTeamId: 'T1', appHome: 'own' },
    });
    takeFromCallBudget.mockResolvedValue({ granted: false, paused: false, retryAt: new Date() });
    const backend = await resolveSlackAssistant({ userId: 'u1', authOrigin: 'session', slackUserId: 'U1' });
    await expect(backend?.searchMessages({ query: 'x', limit: 5 })).rejects.toMatchObject({ code: 'rate_limited' });
    expect(takeFromCallBudget).toHaveBeenCalledWith(
      'slack-call-budget:A1:T1:search',
      expect.objectContaining({ lane: 'assistant' }),
      undefined
    );
  });
});

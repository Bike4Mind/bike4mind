import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OVERWATCH_ANONYMOUS_USER_ID } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';

const { config, claim, findById, account } = vi.hoisted(() => ({
  config: {} as Record<string, string | undefined>,
  claim: vi.fn(),
  findById: vi.fn(),
  account: { current: null as Record<string, unknown> | null },
}));
vi.mock('../utils/config', () => ({ Config: config }));
vi.mock('../utils/cloudwatch', () => ({ emitMetric: vi.fn() }));
vi.mock('@bike4mind/database/models/analytics/FeatureUsedClaimModel', () => ({ claimFeatureUsed: claim }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({ User: { findById } }));

import { withholdAdminRole } from '../auth/apiKeyAdminScope';
import { pseudonymize } from './pseudonymize';
import {
  __resetFeatureUsedSeen,
  FEATURE_USED_SEEN_MAX,
  recordFeatureUsed,
  recordRequestFeatureUsed,
  type FeatureUsedRequest,
} from './featureUsed';

const fetchMock = vi.fn();
const logger = new Logger();
const claimed = new Set<string>();

const sent = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).event);
const request = (over: Partial<FeatureUsedRequest> = {}): FeatureUsedRequest => ({
  user: { id: 'u1' },
  headers: {},
  logger,
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T10:00:00.000Z') });
  vi.stubGlobal('fetch', fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 200 })));
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  Object.assign(config, {
    B4M_ANALYTICS_ENABLED: 'true',
    OVERWATCH_INGEST_URL: 'https://ingest.example.com',
    OVERWATCH_INGEST_KEY: 'key',
    OVERWATCH_PSEUDONYM_SALT: 'salt',
  });
  claimed.clear();
  claim.mockReset().mockImplementation(async (id: string) => !claimed.has(id) && !!claimed.add(id));
  account.current = {};
  findById.mockReset().mockImplementation(() => ({ lean: async () => account.current }));
  __resetFeatureUsedSeen();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('recordFeatureUsed', () => {
  it('sends one event named after the feature per user, feature and client per day', async () => {
    const chat = { feature: 'chat', userId: 'u1', client: 'web', sessionId: 'visit-1' } as const;
    await recordFeatureUsed(chat, logger);
    await recordFeatureUsed(chat, logger);
    expect(sent()).toEqual([
      expect.objectContaining({
        event: 'chat',
        productId: 'bike4mind',
        userId: pseudonymize('u1', 'salt'),
        sessionId: 'visit-1',
        metadata: { client: 'web' },
      }),
    ]);
    expect(findById).toHaveBeenCalledTimes(1);
    expect(claim).toHaveBeenCalledTimes(1);

    await recordFeatureUsed({ ...chat, client: 'desktop' }, logger);
    await recordFeatureUsed({ ...chat, feature: 'voice' }, logger);
    await recordFeatureUsed({ ...chat, userId: 'u2' }, logger);
    expect(sent().map(event => event.event)).toEqual(['chat', 'chat', 'voice', 'chat']);

    vi.setSystemTime(new Date('2026-06-02T00:00:00.000Z'));
    await recordFeatureUsed(chat, logger);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(new Set(sent().map(event => event.eventId)).size).toBe(5);
  });

  it('sends one event for concurrent uses', async () => {
    await Promise.all(Array.from({ length: 5 }, () => recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger)));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not resend what another process claimed', async () => {
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    __resetFeatureUsedSeen();
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves an unknown client out', async () => {
    await recordFeatureUsed({ feature: 'agent_execution', userId: 'u1' }, logger);
    expect(sent()[0].event).toBe('agent_execution');
    expect(sent()[0].metadata).toBeUndefined();
  });

  it('counts every occurrence of a quest master session, each once', async () => {
    const session = { feature: 'quest_master_session', userId: 'u1', client: 'web' } as const;
    await recordFeatureUsed({ ...session, occurrenceId: 'q1' }, logger);
    await recordFeatureUsed({ ...session, occurrenceId: 'q2' }, logger);
    vi.setSystemTime(new Date('2026-06-02T10:00:00.000Z'));
    await recordFeatureUsed({ ...session, occurrenceId: 'q1' }, logger);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends a signed-out download anonymously, without a user read', async () => {
    await recordFeatureUsed({ feature: 'desktop_download', occurrenceId: 'd1', platform: 'mac' }, logger);
    expect(sent()[0]).toMatchObject({
      event: 'desktop_download',
      userId: OVERWATCH_ANONYMOUS_USER_ID,
      metadata: { platform: 'mac' },
    });
    expect(findById).not.toHaveBeenCalled();
  });

  it('sends nothing for any other feature without a user', async () => {
    await recordFeatureUsed({ feature: 'chat' }, logger);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends the platform for a download only', async () => {
    await recordFeatureUsed({ feature: 'chat', userId: 'u1', platform: 'mac' }, logger);
    expect(sent()[0].metadata).toBeUndefined();
  });

  it.each([
    ['a synthetic account', { isSynthetic: true, isInternal: true }, { lane: 'synthetic' }],
    ['an internal account', { isInternal: true }, { internal: true }],
    ['an admin', { isAdmin: true }, { internal: true }],
  ])('marks %s', async (_name, flags, marks) => {
    account.current = flags;
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    expect(sent()[0].metadata).toEqual(marks);
  });

  it.each([
    ['a system user', { isSystem: true }],
    ['a user that no longer exists', null],
  ])('skips %s', async (_name, stored) => {
    account.current = stored;
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    expect(claim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does nothing when analytics is not configured', async () => {
    config.OVERWATCH_INGEST_KEY = undefined;
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    await recordRequestFeatureUsed(request(), 'chat');
    expect(findById).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs a claim store failure and still sends once from this process', async () => {
    claim.mockRejectedValue(new Error('store down'));
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('logs a failed user read and tries again on the next use', async () => {
    findById.mockImplementationOnce(() => ({ lean: () => Promise.reject(new Error('read failed')) }));
    await expect(recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    await recordFeatureUsed({ feature: 'chat', userId: 'u1' }, logger);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds the in-process check, leaving forgotten events to the claim', async () => {
    const download = (occurrenceId: string) => recordFeatureUsed({ feature: 'desktop_download', occurrenceId }, logger);
    for (let i = 0; i <= FEATURE_USED_SEEN_MAX; i++) await download(`d${i}`);
    claim.mockClear();
    fetchMock.mockClear();
    await download(`d${FEATURE_USED_SEEN_MAX}`);
    expect(claim).not.toHaveBeenCalled();
    await download('d0');
    expect(claim).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('recordRequestFeatureUsed', () => {
  it.each([
    ['a session', {}, 'web'],
    ['the desktop app', { headers: { 'user-agent': 'b4m-desktop/1.4.2' } }, 'desktop'],
    ['an API key', { apiKeyInfo: { keyId: 'k1' } }, 'api'],
    ['an OAuth grant', { user: { id: 'u1', oauthGrant: {} } }, 'api'],
  ])('attributes %s to its client without a user read', async (_name, over, client) => {
    await recordRequestFeatureUsed(request(over), 'chat');
    expect(sent()[0].metadata).toEqual({ client });
    expect(findById).not.toHaveBeenCalled();
  });

  it.each([
    ['an impersonated session', { id: 'u1', impersonatedBy: 'admin' }],
    ['a system user', { id: 'u1', isSystem: true }],
    ['a signed-out request', undefined],
  ])('skips %s', async (_name, user) => {
    await recordRequestFeatureUsed(request({ user }), 'chat');
    expect(claim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends a signed-out download', async () => {
    await recordRequestFeatureUsed(request({ user: undefined }), 'desktop_download', {
      occurrenceId: 'd1',
      platform: 'linux',
    });
    expect(sent()[0]).toMatchObject({
      event: 'desktop_download',
      userId: OVERWATCH_ANONYMOUS_USER_ID,
      metadata: { client: 'web', platform: 'linux' },
    });
  });

  it('marks an admin whose API key withholds the admin role', async () => {
    const user = withholdAdminRole({ id: 'u1', isAdmin: true });
    await recordRequestFeatureUsed(request({ user, apiKeyInfo: { keyId: 'k1' } }), 'api_request');
    expect(sent()[0].event).toBe('api_request');
    expect(sent()[0].metadata).toEqual({ client: 'api', internal: true });
  });
});

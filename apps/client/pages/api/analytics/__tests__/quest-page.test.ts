// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMocks } from 'node-mocks-http';
import { Logger } from '@bike4mind/observability';
import { BadRequestError } from '@bike4mind/server-utils/utils/errors';

const { baseApiOptions, mockEmitProductEvent, mockEmitPageViewEvent, mockEmitVisitEvent } = vi.hoisted(() => ({
  baseApiOptions: [] as unknown[],
  mockEmitProductEvent: vi.fn(),
  mockEmitPageViewEvent: vi.fn(),
  mockEmitVisitEvent: vi.fn(),
}));

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: (options: unknown) => {
    baseApiOptions.push(options);
    return { post: (fn: (req: unknown, res: unknown) => unknown) => fn };
  },
}));
vi.mock('@bike4mind/server-utils/analytics/emitActiveEvent', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/analytics/emitActiveEvent')>()),
  emitProductEvent: mockEmitProductEvent,
  emitPageViewEvent: mockEmitPageViewEvent,
  emitVisitEvent: mockEmitVisitEvent,
}));

import handler from '../quest-page';
import { __resetQuestFeatureThrottle } from '@server/analytics/questFeature';
import { VISIT_COOKIE, mintVisitId } from '@server/analytics/visitSession';

const roundsPlayer = { id: 'user_1', isAdmin: false, tags: ['rounds'] };

function call(
  body: unknown,
  { user = roundsPlayer, cookie, apiKeyInfo }: { user?: object | null; cookie?: string; apiKeyInfo?: unknown } = {}
) {
  const { req, res } = createMocks({ method: 'POST', headers: cookie === undefined ? {} : { cookie } });
  Object.assign(req, { body, user: user ?? undefined, apiKeyInfo });
  return { res, run: () => (handler as (r: unknown, s: unknown) => Promise<unknown>)(req, res) };
}

function sentFeatures(): unknown[] {
  return mockEmitProductEvent.mock.calls.map(([options]) => options.metadata.feature);
}

describe('POST /api/analytics/quest-page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEmitProductEvent.mockResolvedValue(undefined);
    __resetQuestFeatureThrottle();
  });
  afterEach(() => vi.restoreAllMocks());

  it('takes a browser session only, outside the default write budget, as log-event does', () => {
    expect(baseApiOptions).toEqual([expect.objectContaining({ auth: 'jwtOnly', defaultWriteRateLimit: false })]);
  });

  it("forwards a Rounds player's page as quest_feature_used named after the page", async () => {
    const visitId = mintVisitId();
    const { res, run } = call({ path: '/lakes' }, { cookie: `${VISIT_COOKIE}=${visitId}` });

    await run();

    expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitProductEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        productId: 'bike4mind',
        event: 'quest_feature_used',
        userId: 'user_1',
        sessionId: visitId,
        metadata: { feature: 'page_lakes', internal: true },
      })
    );
    expect(res.statusCode).toBe(204);
  });

  it('names / page_home, and a path with ids by its first segment alone', async () => {
    await call({ path: '/' }).run();
    await call({ path: '/notebooks/6650f1c2a9b3c4d5e6f70812' }).run();
    await call({ path: '/data-lakes/new?step=2' }).run();

    expect(sentFeatures()).toEqual(['page_home', 'page_notebooks', 'page_data_lakes']);
  });

  it('answers 204 and sends nothing for a user without Rounds access', async () => {
    const { res, run } = call({ path: '/lakes' }, { user: { id: 'user_2', isAdmin: false, tags: ['overwatch'] } });

    await run();

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(204);
  });

  it("answers 204 and sends nothing for an API key, even an admin's", async () => {
    const { res, run } = call(
      { path: '/lakes' },
      { user: { id: 'admin_1', isAdmin: true, tags: [] }, apiKeyInfo: { id: 'key-1' } }
    );

    await run();

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(204);
  });

  it('answers 204 and sends nothing for a path that names no page', async () => {
    const { res, run } = call({ path: 'https://example.com/lakes' });

    await run();
    await call({ path: '/0123456789abcdef0123' }).run();

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(204);
  });

  it.each([
    ['no body', undefined],
    ['no path', {}],
    ['a path that is not a string', { path: ['/lakes'] }],
    ['an empty path', { path: '' }],
    ['a path over the beacons cap', { path: `/${'x'.repeat(200)}` }],
  ])('answers 400 for %s, and sends nothing', async (_name, body) => {
    const { run } = call(body);

    await expect(run()).rejects.toBeInstanceOf(BadRequestError);
    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  it('answers once the emit has settled, so nothing runs on after the response', async () => {
    let settle = () => {};
    mockEmitProductEvent.mockReturnValueOnce(new Promise<void>(resolve => (settle = resolve)));
    const { res, run } = call({ path: '/lakes' });

    const done = run();
    await vi.waitFor(() => expect(mockEmitProductEvent).toHaveBeenCalled());
    expect(res._isEndCalled()).toBe(false);

    settle();
    await done;
    expect(res._isEndCalled()).toBe(true);
    expect(res.statusCode).toBe(204);
  });

  it('still answers 204 when the forward fails', async () => {
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockEmitProductEvent.mockRejectedValueOnce(new Error('ingest down'));
    const { res, run } = call({ path: '/lakes' });

    await run();
    await call({ path: '/agents' }, { user: { id: 'user_3', tags: 'rounds' } }).run();

    expect(res.statusCode).toBe(204);
  });

  it('sends a page once per ten minutes, while answering every post', async () => {
    const first = call({ path: '/lakes' });
    const second = call({ path: '/lakes' });

    await first.run();
    await second.run();

    expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
    expect(second.res.statusCode).toBe(204);
  });

  it('leaves the anonymous page_view and visit events alone', async () => {
    await call({ path: '/lakes' }).run();

    expect(mockEmitPageViewEvent).not.toHaveBeenCalled();
    expect(mockEmitVisitEvent).not.toHaveBeenCalled();
  });
});

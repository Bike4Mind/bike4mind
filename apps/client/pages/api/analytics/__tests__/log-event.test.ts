// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { createMocks } from 'node-mocks-http';
import {
  AiEvents,
  CreditPurchaseEvents,
  DesktopEvents,
  ExploreEvents,
  FirstRunEvents,
  MfaEnrollmentEvents,
  OrganizationEvents,
} from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { BadRequestError, ForbiddenError } from '@bike4mind/server-utils/utils/errors';

vi.mock('@server/middlewares/baseApi', () => ({
  baseApi: () => ({ post: (fn: (req: unknown, res: unknown) => unknown) => fn }),
}));

const mockLogEvent = vi.fn().mockResolvedValue(undefined);
vi.mock('@bike4mind/server-utils/utils/analyticsLog', () => ({
  logEvent: (...args: unknown[]) => mockLogEvent(...args),
}));

const { mockEmitProductEvent, mockRequestHasEntitlement, originalStaffDomains } = vi.hoisted(() => {
  // The registry reads the staff domains once, when it loads, so they are set before any import.
  const originalStaffDomains = process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS;
  process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS = 'staff.example';
  return { mockEmitProductEvent: vi.fn(), mockRequestHasEntitlement: vi.fn(), originalStaffDomains };
});
vi.mock('@bike4mind/server-utils/analytics/emitActiveEvent', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/analytics/emitActiveEvent')>()),
  emitProductEvent: mockEmitProductEvent,
}));
// The Rounds gate asks the resolver for the staff grant only of a user the registry would give it to
// (a verified staff email, here on the made-up domain above). The resolver's rules are tested through
// the real resolver in questFeature.test.ts, so here it only answers.
vi.mock('@bike4mind/server-utils/premium-generated/premiumEntitlementGrants.generated', () => ({
  premiumEntitlementGrants: { internalStaffEntitlements: ['rounds:play'] },
}));
vi.mock('@bike4mind/server-utils/entitlements/index', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/entitlements/index')>()),
  requestHasEntitlement: mockRequestHasEntitlement,
}));
afterAll(() => {
  if (originalStaffDomains === undefined) delete process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS;
  else process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS = originalStaffDomains;
});

import handler from '../log-event';
import { __resetQuestFeatureThrottle } from '@server/analytics/questFeature';
import { VISIT_COOKIE, mintVisitId } from '@server/analytics/visitSession';

const roundsPlayer = { id: 'user_1', isAdmin: false, tags: ['rounds'] };

function call(
  body: Record<string, unknown>,
  { user = { id: 'user_1' }, cookie }: { user?: object | null; cookie?: string } = {}
) {
  const { req, res } = createMocks({ method: 'POST', body, headers: cookie === undefined ? {} : { cookie } });
  Object.assign(req, { user: user ?? undefined, ability: {} });
  return { res, run: () => (handler as (r: unknown, s: unknown) => Promise<unknown>)(req, res) };
}

describe('POST /api/analytics/log-event', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLogEvent.mockResolvedValue(undefined);
    mockEmitProductEvent.mockResolvedValue(undefined);
    mockRequestHasEntitlement.mockResolvedValue(false);
    __resetQuestFeatureThrottle();
  });
  afterEach(() => vi.restoreAllMocks());

  it('records a client event against the caller', async () => {
    const { res, run } = call({
      type: CreditPurchaseEvents.PAYMENT_FORM_OPENED,
      metadata: { paymentIntentId: 'pi_1' },
    });

    await run();

    expect(mockLogEvent).toHaveBeenCalledWith(
      { type: CreditPurchaseEvents.PAYMENT_FORM_OPENED, metadata: { paymentIntentId: 'pi_1' }, userId: 'user_1' },
      expect.anything()
    );
    expect(res.statusCode).toBe(204);
  });

  it('writes a first-run event with its metadata', async () => {
    const { run } = call({ type: FirstRunEvents.SEND_BLOCKED, metadata: { reason: 'uploading' } });

    await run();

    expect(mockLogEvent).toHaveBeenCalledWith(
      { type: FirstRunEvents.SEND_BLOCKED, metadata: { reason: 'uploading' }, userId: 'user_1' },
      expect.anything()
    );
  });

  it.each(['Not A Type', undefined, 42])('answers 400 for the unregistered type %s', async type => {
    const { run } = call({ type, metadata: {} }, { user: roundsPlayer });

    await expect(run()).rejects.toBeInstanceOf(BadRequestError);
    expect(mockLogEvent).not.toHaveBeenCalled();
    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  it('records a desktop event', async () => {
    const metadata = { enabled: false, source: 'settings' };
    const { res, run } = call({ type: DesktopEvents.AMBIENT_GLOW_CHOICE, metadata });

    await run();

    expect(mockLogEvent).toHaveBeenCalledWith(
      { type: DesktopEvents.AMBIENT_GLOW_CHOICE, metadata, userId: 'user_1' },
      expect.anything()
    );
    expect(res.statusCode).toBe(204);
  });

  it.each([
    CreditPurchaseEvents.CHECKOUT_STARTED,
    CreditPurchaseEvents.CREDITS_GRANTED,
    CreditPurchaseEvents.CREDITS_ALREADY_GRANTED,
    FirstRunEvents.FIRST_ANSWER_CREDITS,
    FirstRunEvents.POLICIES_SHOWN,
    ...Object.values(MfaEnrollmentEvents),
    ...Object.values(OrganizationEvents),
    ExploreEvents.EXPLORE_LISTING_CHANGED,
    ExploreEvents.EXPLORE_SUGGESTION_ANSWERED,
  ])('refuses the server-only %s event', async type => {
    const { run } = call(
      { type, metadata: { paymentIntentId: 'pi_forged', amount: 999, credits: 500 } },
      { user: roundsPlayer }
    );

    await expect(run()).rejects.toBeInstanceOf(ForbiddenError);
    expect(mockLogEvent).not.toHaveBeenCalled();
    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  describe('Explore events', () => {
    it.each([
      [ExploreEvents.EXPLORE_VIEWED, { tab: 'trending' }],
      [ExploreEvents.EXPLORE_VIEWED, { tab: 'discover' }],
      [ExploreEvents.EXPLORE_PAGE_OPENED, { publicId: 'page1', tab: 'discover', source: 'stage' }],
      [ExploreEvents.EXPLORE_QUICK_LOOK_OPENED, { publicId: 'page1', tab: 'new' }],
      [ExploreEvents.EXPLORE_PAGE_OPENED, { publicId: 'page1', tab: 'views', source: 'quick_look' }],
      [ExploreEvents.EXPLORE_SEARCHED, { resultCount: 0 }],
    ])('records %s with only its listed fields', async (type, metadata) => {
      const { run } = call({ type, metadata, counterValue: 500, query: 'my private search' });

      await run();

      expect(mockLogEvent).toHaveBeenCalledWith({ type, metadata, userId: 'user_1' }, expect.anything());
    });

    it.each([
      ['search text', ExploreEvents.EXPLORE_SEARCHED, { resultCount: 0, query: 'my private search' }],
      ['an unknown field', ExploreEvents.EXPLORE_VIEWED, { tab: 'new', extra: 1 }],
      ['an unknown tab', ExploreEvents.EXPLORE_VIEWED, { tab: 'my private search' }],
      ['an unknown source', ExploreEvents.EXPLORE_PAGE_OPENED, { publicId: 'p', tab: 'new', source: 'x' }],
      ['no metadata', ExploreEvents.EXPLORE_SEARCHED, undefined],
    ])('refuses %s', async (_name, type, metadata) => {
      const { run } = call({ type, metadata });

      await expect(run()).rejects.toBeInstanceOf(BadRequestError);
      expect(mockLogEvent).not.toHaveBeenCalled();
    });
  });

  describe('Rounds quest events', () => {
    it("forwards a Rounds player's recorded action to Overwatch as quest_feature_used", async () => {
      const visitId = mintVisitId();
      const { res, run } = call(
        { type: AiEvents.AI_GENERATE_IMAGE, metadata: {} },
        { user: roundsPlayer, cookie: `${VISIT_COOKIE}=${visitId}` }
      );

      await run();

      expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
      expect(mockEmitProductEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          productId: 'bike4mind',
          event: 'quest_feature_used',
          userId: 'user_1',
          sessionId: visitId,
          metadata: { feature: 'ai_image_generated', internal: true },
        })
      );
      expect(mockLogEvent.mock.invocationCallOrder[0]).toBeLessThan(mockEmitProductEvent.mock.invocationCallOrder[0]);
      expect(res.statusCode).toBe(204);
    });

    it('forwards the action of a staff member who plays through the staff grant alone', async () => {
      mockRequestHasEntitlement.mockResolvedValue(true);
      const staff = { id: 'staff_1', isAdmin: false, tags: [], email: 'pat@staff.example', emailVerified: true };
      const { res, run } = call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} }, { user: staff });

      await run();

      expect(mockRequestHasEntitlement).toHaveBeenCalledWith(expect.objectContaining({ user: staff }), 'rounds:play');
      expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
      expect(mockEmitProductEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'quest_feature_used',
          userId: 'staff_1',
          metadata: { feature: 'ai_image_generated', internal: true },
        })
      );
      expect(res.statusCode).toBe(204);
    });

    it('forwards nothing for a user without Rounds access, and asks the resolver nothing for them', async () => {
      const { res, run } = call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} });

      await run();

      expect(mockRequestHasEntitlement).not.toHaveBeenCalled();
      expect(mockLogEvent).toHaveBeenCalledTimes(1);
      expect(mockEmitProductEvent).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(204);
    });

    it('forwards nothing for an anonymous call', async () => {
      const { run } = call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} }, { user: null });

      await run();

      expect(mockEmitProductEvent).not.toHaveBeenCalled();
    });

    it('forwards nothing for an event the log refuses', async () => {
      mockLogEvent.mockRejectedValueOnce(new Error('Invalid counter event'));
      const { run } = call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} }, { user: roundsPlayer });

      await expect(run()).rejects.toThrow('Invalid counter event');
      expect(mockEmitProductEvent).not.toHaveBeenCalled();
    });

    it('sends a feature once per ten minutes, while every action is still recorded', async () => {
      await call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} }, { user: roundsPlayer }).run();
      await call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} }, { user: roundsPlayer }).run();

      expect(mockLogEvent).toHaveBeenCalledTimes(2);
      expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
    });

    it('answers once the emit has settled, so nothing runs on after the response', async () => {
      let settle = () => {};
      mockEmitProductEvent.mockReturnValueOnce(new Promise<void>(resolve => (settle = resolve)));
      const { res, run } = call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} }, { user: roundsPlayer });

      const done = run();
      await vi.waitFor(() => expect(mockEmitProductEvent).toHaveBeenCalled());
      expect(res._isEndCalled()).toBe(false);

      settle();
      await done;
      expect(res._isEndCalled()).toBe(true);
      expect(res.statusCode).toBe(204);
    });

    it('still answers 204 when the emit fails', async () => {
      vi.spyOn(Logger, 'warn').mockImplementation(() => {});
      mockEmitProductEvent.mockRejectedValueOnce(new Error('ingest down'));
      const { res, run } = call({ type: AiEvents.AI_GENERATE_IMAGE, metadata: {} }, { user: roundsPlayer });

      await run();
      expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(204);
    });
  });
});

// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { Logger } from '@bike4mind/observability';

// Config is module-scoped; mock it so tests can control analytics configuration state.
const { CONFIGURED } = vi.hoisted(() => ({
  CONFIGURED: {
    B4M_ANALYTICS_ENABLED: 'true',
    OVERWATCH_INGEST_URL: 'https://overwatch.invalid/api/overwatch/v1/events',
    OVERWATCH_INGEST_KEY: 'b4m_live_testkey1234567890abcdef12345678',
    OVERWATCH_PRODUCT_INGEST_KEYS: '{"widgets":"b4m_live_widgetkey234567890abcdef1234567"}',
    OVERWATCH_PSEUDONYM_SALT: 'aaabbbcccddd0000111122223333444455556666777788889999aaaabbbbcccc0001',
  },
}));
vi.mock('../utils/config', () => ({ Config: { ...CONFIGURED, STAGE: 'test' } }));
const { mockEmitMetric } = vi.hoisted(() => ({ mockEmitMetric: vi.fn() }));
vi.mock('../utils/cloudwatch', () => ({ emitMetric: mockEmitMetric }));
const { mockDeadLetterEvent } = vi.hoisted(() => ({ mockDeadLetterEvent: vi.fn() }));
vi.mock('./emitDeadLetter', () => ({ deadLetterEvent: mockDeadLetterEvent }));

import {
  isAnalyticsConfigured,
  sanitizeReferrer,
  emitActiveEvent,
  emitVisitEvent,
  emitPageViewEvent,
  emitProductEvent,
  buildProductEvent,
  EMIT_MAX_ATTEMPTS,
  EMIT_RETRY_DELAYS_MS,
  EMIT_RETRY_JITTER_MS,
} from './emitActiveEvent';
import { pseudonymize } from './pseudonymize';
import { OVERWATCH_ANONYMOUS_USER_ID, OVERWATCH_UNKNOWN_SESSION_ID } from '@bike4mind/common';
import { Config } from '../utils/config';

const WIDGETS_KEY = 'b4m_live_widgetkey234567890abcdef1234567';

function resetConfig() {
  Object.assign(Config, CONFIGURED);
}

function clearConfig() {
  Object.assign(Config as Record<string, string>, {
    B4M_ANALYTICS_ENABLED: 'true',
    OVERWATCH_INGEST_URL: '',
    OVERWATCH_INGEST_KEY: '',
    OVERWATCH_PRODUCT_INGEST_KEYS: '',
    OVERWATCH_PSEUDONYM_SALT: '',
  });
}

beforeEach(clearConfig);
afterEach(() => {
  resetConfig();
  vi.restoreAllMocks();
});

describe('isAnalyticsConfigured', () => {
  it('returns false when secrets are empty', () => {
    expect(isAnalyticsConfigured()).toBe(false);
  });

  it('returns false when B4M_ANALYTICS_ENABLED is false', () => {
    Object.assign(Config as Record<string, string>, CONFIGURED, { B4M_ANALYTICS_ENABLED: 'false' });
    expect(isAnalyticsConfigured()).toBe(false);
  });

  it('returns false when any secret is not-configured', () => {
    Object.assign(Config as Record<string, string>, CONFIGURED, { OVERWATCH_INGEST_URL: 'not-configured' });
    expect(isAnalyticsConfigured()).toBe(false);
  });

  it('returns true with all secrets set', () => {
    resetConfig();
    expect(isAnalyticsConfigured()).toBe(true);
  });
});

describe('sanitizeReferrer', () => {
  it('strips query string and fragment', () => {
    expect(sanitizeReferrer('https://example.com/path?token=abc&other=x#hash')).toBe('https://example.com/path');
  });

  it('preserves protocol, host, and pathname', () => {
    expect(sanitizeReferrer('https://example.com/some/path')).toBe('https://example.com/some/path');
  });

  it('returns undefined for an invalid URL', () => {
    expect(sanitizeReferrer('not-a-url')).toBeUndefined();
  });

  it('returns undefined for undefined input', () => {
    expect(sanitizeReferrer(undefined)).toBeUndefined();
  });
});

describe('emitActiveEvent', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockFetch.mockClear();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue({ status: 200 });
  });

  it('is a no-op when not configured (fail-open)', async () => {
    await expect(emitActiveEvent({ pseudoUserId: 'abc', sessionId: 'sid', userType: 'free' })).resolves.toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends the correct payload shape when configured', async () => {
    resetConfig();
    await emitActiveEvent({ pseudoUserId: 'pseudo-123', sessionId: 'sess-abc', userType: 'subscriber' });

    expect(mockFetch).toHaveBeenCalledOnce();
    const [calledUrl, calledOpts] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(CONFIGURED.OVERWATCH_INGEST_URL);

    const body = JSON.parse(calledOpts.body as string) as { event: Record<string, unknown> };
    expect(body.event.productId).toBe('bike4mind');
    expect(body.event.userId).toBe('pseudo-123');
    expect(body.event.sessionId).toBe('sess-abc');
    expect(body.event.event).toBe('active');
    expect(body.event.schemaVersion).toBe(1);
    expect((body.event.metadata as Record<string, string>).userType).toBe('subscriber');
  });

  it("stamps the synthetic lane on a synthetic user's event, and nothing on anyone else's", async () => {
    resetConfig();
    await emitActiveEvent({ pseudoUserId: 'p1', sessionId: 's1', userType: 'free', isSynthetic: true });
    await emitActiveEvent({ pseudoUserId: 'p2', sessionId: 's2', userType: 'free', isSynthetic: false });
    await emitActiveEvent({ pseudoUserId: 'p3', sessionId: 's3', userType: 'free' });

    const metadata = mockFetch.mock.calls.map(
      ([, init]) =>
        (JSON.parse((init as RequestInit).body as string) as { event: { metadata: unknown } }).event.metadata
    );
    expect(metadata).toEqual([{ userType: 'free', lane: 'synthetic' }, { userType: 'free' }, { userType: 'free' }]);
  });

  it("stamps internal: true on an internal account's or an admin's event, and the lane alone on a synthetic one", async () => {
    resetConfig();
    await emitActiveEvent({ pseudoUserId: 'p1', sessionId: 's1', userType: 'free', isInternal: true });
    await emitActiveEvent({ pseudoUserId: 'p2', sessionId: 's2', userType: 'free', isAdmin: true });
    await emitActiveEvent({
      pseudoUserId: 'p3',
      sessionId: 's3',
      userType: 'free',
      isSynthetic: true,
      isInternal: true,
    });
    await emitActiveEvent({ pseudoUserId: 'p4', sessionId: 's4', userType: 'free', isInternal: false, isAdmin: false });

    const metadata = mockFetch.mock.calls.map(
      ([, init]) =>
        (JSON.parse((init as RequestInit).body as string) as { event: { metadata: unknown } }).event.metadata
    );
    expect(metadata).toEqual([
      { userType: 'free', internal: true },
      { userType: 'free', internal: true },
      { userType: 'free', lane: 'synthetic' },
      { userType: 'free' },
    ]);
  });

  it('sends x-api-key header and no Authorization header', async () => {
    resetConfig();
    await emitActiveEvent({ pseudoUserId: 'pseudo-123', sessionId: 'sess-abc', userType: 'free' });

    expect(mockFetch).toHaveBeenCalledOnce();
    const [, calledOpts] = mockFetch.mock.calls[0] as [string, RequestInit];
    const headers = calledOpts.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe(CONFIGURED.OVERWATCH_INGEST_KEY);
    expect(headers['Authorization']).toBeUndefined();
    expect(headers['authorization']).toBeUndefined();
  });

  it('does not log the API key on 4xx errors', async () => {
    resetConfig();
    mockFetch.mockResolvedValue({ status: 403 });
    const warnSpy = vi.spyOn(Logger, 'warn');

    await emitActiveEvent({ pseudoUserId: 'pseudo', sessionId: 'sess', userType: 'free' });

    expect(warnSpy).toHaveBeenCalled();
    for (const call of warnSpy.mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain('b4m_live_');
      expect(serialized).not.toContain(CONFIGURED.OVERWATCH_INGEST_KEY);
    }
  });

  it('warns (without leaking the key) when the ingest URL returns an opaque redirect', async () => {
    resetConfig();
    mockFetch.mockResolvedValue({ status: 0, type: 'opaqueredirect' });
    const warnSpy = vi.spyOn(Logger, 'warn');

    await emitActiveEvent({ pseudoUserId: 'pseudo', sessionId: 'sess', userType: 'free' });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('redirect'),
      expect.objectContaining({ productId: 'bike4mind' })
    );
    for (const call of warnSpy.mock.calls) {
      const serialized = JSON.stringify(call);
      expect(serialized).not.toContain('b4m_live_');
      expect(serialized).not.toContain(CONFIGURED.OVERWATCH_INGEST_KEY);
    }
  });

  it('swallows network errors (fail-open)', async () => {
    resetConfig();
    mockFetch.mockRejectedValue(new Error('network failure'));
    await expect(emitActiveEvent({ pseudoUserId: 'p', sessionId: 's', userType: 'free' })).resolves.toBeUndefined();
  });

  it('includes utm and referrer when provided', async () => {
    resetConfig();
    await emitActiveEvent({
      pseudoUserId: 'p',
      sessionId: 's',
      userType: 'free',
      referrer: 'https://example.com/ref',
      utm: { source: 'email', medium: 'newsletter' },
    });

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
      event: Record<string, unknown>;
    };
    expect(body.event.referrer).toBe('https://example.com/ref');
    expect(body.event.utm).toEqual({ source: 'email', medium: 'newsletter' });
  });

  it('omits referrer and utm when not provided', async () => {
    resetConfig();
    await emitActiveEvent({ pseudoUserId: 'p', sessionId: 's', userType: 'free' });

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
      event: Record<string, unknown>;
    };
    expect('referrer' in body.event).toBe(false);
    expect('utm' in body.event).toBe(false);
  });
});

describe('emitVisitEvent', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockFetch.mockClear();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue({ status: 200 });
  });

  it('is a no-op when not configured (fail-open)', async () => {
    await expect(emitVisitEvent({ sessionId: 'visit-1' })).resolves.toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends a visit with no user identity on it', async () => {
    resetConfig();
    await emitVisitEvent({
      sessionId: 'visit-1',
      referrer: 'https://news.example.com/story',
      utm: { source: 'email' },
    });

    expect(mockFetch).toHaveBeenCalledOnce();
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
      event: Record<string, unknown>;
    };
    expect(body.event.event).toBe('visit');
    expect(body.event.sessionId).toBe('visit-1');
    expect(body.event.referrer).toBe('https://news.example.com/story');
    expect(body.event.utm).toEqual({ source: 'email' });
    // Anonymous even for a signed-in visitor: a visit count needs an identifier per visit,
    // not a person per visit, and the person is reported by emitActiveEvent instead.
    expect(body.event.userId).toBe(OVERWATCH_ANONYMOUS_USER_ID);
    // No userType either - it is a property of a user, and there is no user here.
    expect('metadata' in body.event).toBe(false);
  });

  it('carries the landing path as metadata, and nothing about a user beside it', async () => {
    resetConfig();
    await emitVisitEvent({ sessionId: 'visit-3', landingPath: '/pricing' });

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
      event: Record<string, unknown>;
    };
    expect(body.event.metadata).toEqual({ landingPath: '/pricing' });
    expect(body.event.userId).toBe(OVERWATCH_ANONYMOUS_USER_ID);
  });

  it('omits referrer and utm when there are none', async () => {
    resetConfig();
    await emitVisitEvent({ sessionId: 'visit-2' });

    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
      event: Record<string, unknown>;
    };
    expect('referrer' in body.event).toBe(false);
    expect('utm' in body.event).toBe(false);
  });
});

describe('emitPageViewEvent', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockFetch.mockClear();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue({ status: 200 });
  });

  it('is a no-op when not configured (fail-open)', async () => {
    await expect(emitPageViewEvent({ sessionId: 'visit-1', path: '/pricing' })).resolves.toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('sends the page on its visit, anonymous like the visit itself, with the path and nothing else', async () => {
    resetConfig();
    await emitPageViewEvent({ sessionId: 'visit-1', path: '/notebooks' });

    expect(mockFetch).toHaveBeenCalledOnce();
    const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
      event: Record<string, unknown>;
    };
    expect(body.event.event).toBe('page_view');
    expect(body.event.productId).toBe('bike4mind');
    expect(body.event.sessionId).toBe('visit-1');
    expect(body.event.userId).toBe(OVERWATCH_ANONYMOUS_USER_ID);
    expect(body.event.metadata).toEqual({ path: '/notebooks' });
    expect('referrer' in body.event).toBe(false);
    expect('utm' in body.event).toBe(false);
  });
});

describe('emitProductEvent', () => {
  const mockFetch = vi.fn();
  const sent = () =>
    (
      JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
        event: Record<string, unknown>;
      }
    ).event;
  const headerKey = () =>
    ((mockFetch.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>)['x-api-key'];

  beforeEach(() => {
    mockFetch.mockClear();
    mockEmitMetric.mockReset().mockResolvedValue(undefined);
    mockDeadLetterEvent.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue({ status: 200 });
  });

  it('validates a product-owned vocabulary independently of host fields', async () => {
    resetConfig();
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await emitProductEvent({
      productId: 'widgets',
      event: 'report_generated',
      metadataFields: { status: z.enum(['ok', 'failed']), kind: z.enum(['full', 'teaser']), count: z.number().int() },
      metadata: { status: 'ok', kind: 'full', count: 0, method: 'google', email: 'person@example.com' },
    });
    expect(sent().metadata).toEqual({ status: 'ok', kind: 'full', count: 0 });
  });

  it('keeps valid product fields when a sibling field fails validation', async () => {
    resetConfig();
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await emitProductEvent({
      productId: 'widgets',
      event: 'report_generated',
      metadataFields: { status: z.enum(['ok', 'failed']), count: z.number().int().nonnegative() },
      metadata: { status: 'person@example.com', count: 0 },
    });
    expect(sent().metadata).toEqual({ count: 0 });
  });

  it('reports a throwing product validator and still emits valid sibling fields', async () => {
    resetConfig();
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await expect(
      emitProductEvent({
        productId: 'widgets',
        event: 'report_generated',
        metadataFields: {
          status: z.string().refine(() => {
            throw new Error('private validator details');
          }),
          count: z.number().int(),
        },
        metadata: { status: 'private value', count: 0 },
      })
    ).resolves.toBeUndefined();
    expect(sent().metadata).toEqual({ count: 0 });
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      productId: 'widgets',
      event: 'report_generated',
      keys: ['status'],
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
  });

  it('preserves shared marks and prevents product validators from weakening them', async () => {
    resetConfig();
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await emitProductEvent({
      productId: 'widgets',
      event: 'report_generated',
      userType: 'subscriber',
      metadataFields: { userType: z.string(), lane: z.string(), internal: z.boolean(), userAction: z.boolean() },
      metadata: { userType: 'person@example.com', lane: 'person@example.com', internal: false, userAction: true },
    });
    expect(sent().metadata).toEqual({ userType: 'subscriber' });
    mockFetch.mockClear();
    await emitProductEvent({
      productId: 'widgets',
      event: 'report_generated',
      metadataFields: {},
      metadata: { lane: 'synthetic', internal: true, userAction: false, userType: 'free' },
    });
    expect(sent().metadata).toEqual({ lane: 'synthetic', internal: true, userAction: false, userType: 'free' });
  });

  it('reports unknown prototype-named keys as dropped fields', async () => {
    resetConfig();
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await emitProductEvent({
      productId: 'widgets',
      event: 'e',
      metadata: JSON.parse('{"constructor":"private","toString":"private","__proto__":"private"}') as Record<
        string,
        string
      >,
    });
    expect(sent().metadata).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.any(String), {
      event: 'e',
      productId: 'widgets',
      keys: ['constructor', 'toString', '__proto__'],
    });
  });

  const realPayloads: [string, Record<string, string | number | boolean>][] = [
    ['signup', { touch: 'first', attribution: 'self-reported', method: 'google' }],
    ['hop', { hopId: 'a'.repeat(32), src: 'acme', dest: 'bike4mind', verified: true, lane: 'synthetic' }],
    [
      'purchase subscription',
      {
        kind: 'subscription',
        value: 12.5,
        currency: 'USD',
        billingReason: 'subscription_cycle',
        periodEnd: '2026-01-01T00:00:00.000Z',
      },
    ],
    ['purchase credits', { kind: 'credits', value: 5, currency: 'USD', billingReason: 'manual' }],
    [
      'payment failed',
      { kind: 'subscription', value: 10, currency: 'USD', attempt: 2, billingReason: 'subscription_threshold' },
    ],
    [
      'plan change',
      { fromPlan: 'Professional', toPlan: 'Team', fromInterval: 'monthly', toInterval: 'yearly', direction: 'upgrade' },
    ],
    ['account deleted', { initiatedBy: 'self', wasSubscriber: true, daysSinceSignup: 30 }],
    ['cancel', { reason: 'payment_failed', plan: 'Team', interval: 'yearly' }],
    ['K2 Plus', { plan: 'K2 Plus', fromPlan: 'K2 Plus', toPlan: 'K2 Plus' }],
    [
      'funnel',
      { amount: 5, source: 'signup', feature: 'chat', secondsSinceSignup: 42, userAction: false, internal: true },
    ],
  ];

  it.each(realPayloads)('passes the real %s payload through unchanged', async (_name, metadata) => {
    resetConfig();
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await emitProductEvent({ productId: 'widgets', event: 'e', metadata });
    expect(sent().metadata).toEqual(metadata);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it.each(['src', 'dest', 'srcProductId'] as const)('keeps a %s that the product registry allows', async key => {
    resetConfig();
    const ids = ['acme', 'Acme', 'acme_widgets', '1acme', 'a'.repeat(64)];
    for (const id of ids) {
      mockFetch.mockClear();
      await emitProductEvent({ productId: 'widgets', event: 'e', metadata: { [key]: id } });
      expect(sent().metadata).toEqual({ [key]: id });
    }
  });

  it.each(['src', 'dest', 'srcProductId'] as const)('drops a %s that is not a product id', async key => {
    resetConfig();
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    for (const id of ['', 'a.b', 'a b', 'a/b', 'a'.repeat(65)]) {
      mockFetch.mockClear();
      await emitProductEvent({ productId: 'widgets', event: 'e', metadata: { [key]: id } });
      expect(sent().metadata).toBeUndefined();
    }
    warn.mockRestore();
  });

  it.each([
    ['plan', 'Enterprise'],
    ['direction', 'sideways'],
    ['currency', 'usd'],
    ['periodEnd', 'not-a-date'],
    ['value', -1],
    ['hopId', 'xyz'],
  ] as const)('drops an invalid %s value', async (key, bad) => {
    resetConfig();
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await emitProductEvent({ productId: 'widgets', event: 'e', metadata: { [key]: bad } });
    expect(sent().metadata).toBeUndefined();
    warn.mockRestore();
  });

  it('warns once with key names only when fields are dropped, and stays silent for clean metadata', async () => {
    resetConfig();
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await emitProductEvent({
      productId: 'widgets',
      event: 'e',
      metadata: { plan: 'Secret Free Text', mystery: 'pii@example.com', method: 'google' },
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const args = warn.mock.calls[0];
    expect(args[1]).toEqual({ event: 'e', productId: 'widgets', keys: expect.arrayContaining(['plan', 'mystery']) });
    expect((args[1] as { keys: string[] }).keys).toHaveLength(2);
    expect(JSON.stringify(args)).not.toContain('Secret Free Text');
    expect(JSON.stringify(args)).not.toContain('pii@example.com');
    warn.mockClear();
    await emitProductEvent({ productId: 'widgets', event: 'e', metadata: { method: 'google' } });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('preserves a caller-chosen eventId through the HTTP transport on retries', async () => {
    resetConfig();
    const eventId = 'a9c3e930-1d8e-4bb0-84be-758d04f14c2e';
    for (let attempt = 0; attempt < 2; attempt++) {
      await emitProductEvent({ productId: 'widgets', event: 'report_generated', userId: 'u1', eventId });
    }
    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const [, options] of mockFetch.mock.calls as [string, RequestInit][]) {
      const payload: unknown = JSON.parse(String(options.body));
      expect(payload).toMatchObject({ event: { eventId, productId: 'widgets' } });
    }
  });

  it('generates different event IDs when the caller does not supply one', async () => {
    resetConfig();
    await emitProductEvent({ productId: 'widgets', event: 'report_generated' });
    const firstId = sent().eventId;
    mockFetch.mockClear();
    await emitProductEvent({ productId: 'widgets', event: 'report_generated' });
    expect(sent().eventId).toEqual(expect.any(String));
    expect(sent().eventId).not.toBe(firstId);
  });

  it("posts under the given product with that product's own key", async () => {
    resetConfig();
    await emitProductEvent({
      productId: 'widgets',
      event: 'report_generated',
      userId: 'user-1',
      metadata: { method: 'google' },
    });

    expect(mockFetch).toHaveBeenCalledOnce();
    expect(headerKey()).toBe(WIDGETS_KEY);
    expect(sent()).toMatchObject({ productId: 'widgets', event: 'report_generated', metadata: { method: 'google' } });
  });

  it('pseudonymizes the user id with the shared salt, so one person is one user across products', async () => {
    resetConfig();
    await emitProductEvent({ productId: 'widgets', event: 'active', userId: 'user-1' });

    expect(sent().userId).toBe(pseudonymize('user-1', CONFIGURED.OVERWATCH_PSEUDONYM_SALT));
    expect(JSON.stringify(sent())).not.toContain('user-1');
  });

  it('uses the anonymous and no-session sentinels when there is no user or visit', async () => {
    resetConfig();
    await emitProductEvent({ productId: 'widgets', event: 'visit' });

    expect(sent()).toMatchObject({ userId: OVERWATCH_ANONYMOUS_USER_ID, sessionId: OVERWATCH_UNKNOWN_SESSION_ID });
    expect('metadata' in sent()).toBe(false);
  });

  it("carries userType in metadata alongside the caller's fields", async () => {
    resetConfig();
    await emitProductEvent({
      productId: 'widgets',
      event: 'active',
      userId: 'u',
      userType: 'free',
      metadata: { method: 'otc' },
    });

    expect(sent().metadata).toEqual({ method: 'otc', userType: 'free' });
  });

  it('sends only approved metadata fields, never an email or arbitrary text', async () => {
    resetConfig();
    await emitProductEvent({
      productId: 'widgets',
      event: 'signup',
      metadata: { method: 'google', lane: 'synthetic', email: 'someone@example.com', name: 'Someone', ip: '192.0.2.1' },
    });

    expect(sent().metadata).toEqual({ method: 'google', lane: 'synthetic' });
    expect(JSON.stringify(sent())).not.toContain('someone@example.com');
  });

  it('does not emit metadata when an approved field contains free text', async () => {
    resetConfig();
    await emitProductEvent({
      productId: 'widgets',
      event: 'signup',
      metadata: { method: 'someone@example.com', lane: 'synthetic' },
    });

    expect(sent().metadata).toEqual({ lane: 'synthetic' });
  });

  it.each(['facebook', 'okta', 'saml', 'link'])('keeps the existing %s signup method', async method => {
    resetConfig();
    await emitProductEvent({ productId: 'widgets', event: 'signup', metadata: { method } });

    expect(sent().metadata).toEqual({ method });
  });

  it('is a no-op for a product with no key, and for a malformed key map', async () => {
    resetConfig();
    await emitProductEvent({ productId: 'unregistered', event: 'active', userId: 'u' });
    expect(mockFetch).not.toHaveBeenCalled();

    Object.assign(Config as Record<string, string>, { OVERWATCH_PRODUCT_INGEST_KEYS: '{not json' });
    await expect(emitProductEvent({ productId: 'widgets', event: 'active', userId: 'u' })).resolves.toBeUndefined();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('never sends the host key for another product', async () => {
    resetConfig();
    Object.assign(Config as Record<string, string>, { OVERWATCH_PRODUCT_INGEST_KEYS: 'not-configured' });
    await emitProductEvent({ productId: 'widgets', event: 'active', userId: 'u' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(isAnalyticsConfigured('widgets')).toBe(false);
    expect(isAnalyticsConfigured()).toBe(true);
  });

  it('logs the product, never the key, on a permanent ingest error', async () => {
    resetConfig();
    mockFetch.mockResolvedValue({ status: 403 });
    const warnSpy = vi.spyOn(Logger, 'warn');

    await emitProductEvent({ productId: 'widgets', event: 'active', userId: 'u' });

    expect(warnSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ productId: 'widgets' }));
    for (const call of warnSpy.mock.calls) expect(JSON.stringify(call)).not.toContain(WIDGETS_KEY);
  });

  it('counts nothing and dead-letters nothing for a delivered event, or a failure the caller did not ask to report', async () => {
    resetConfig();
    await emitProductEvent({ productId: 'widgets', event: 'purchase', reportFailure: true });

    mockFetch.mockResolvedValue({ status: 503 });
    await emitProductEvent({ productId: 'widgets', event: 'active', userId: 'u' });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockEmitMetric).not.toHaveBeenCalled();
    expect(mockDeadLetterEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['a 503', () => mockFetch.mockResolvedValue({ status: 503 })],
    ['a network failure', () => mockFetch.mockRejectedValue(new Error('network failure'))],
    ['a 403', () => mockFetch.mockResolvedValue({ status: 403 })],
  ])('makes a single attempt for %s when the caller did not ask to report', async (_label, fail) => {
    resetConfig();
    fail();
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});

    await expect(emitProductEvent({ productId: 'widgets', event: 'active', userId: 'u' })).resolves.toBeUndefined();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockEmitMetric).not.toHaveBeenCalled();
    expect(mockDeadLetterEvent).not.toHaveBeenCalled();
  });

  describe('a reported emit (billing events)', () => {
    const reported = () => emitProductEvent({ productId: 'widgets', event: 'purchase', reportFailure: true });
    const postedEventIds = () =>
      (mockFetch.mock.calls as [string, RequestInit][]).map(
        ([, init]) => (JSON.parse(String(init.body)) as { event: { eventId: string } }).event.eventId
      );
    // Long enough for every backoff delay plus its maximum jitter, and every attempt's timeout.
    const settle = async (pending: Promise<void>) => {
      await vi.advanceTimersByTimeAsync(EMIT_MAX_ATTEMPTS * 2_000 + 1_000 + 2 * EMIT_RETRY_JITTER_MS);
      await pending;
    };

    beforeEach(() => {
      vi.useFakeTimers();
      resetConfig();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ['a 503', () => mockFetch.mockResolvedValue({ status: 503 }), 503],
      ['a 500', () => mockFetch.mockResolvedValue({ status: 500 }), 500],
      ['a 429', () => mockFetch.mockResolvedValue({ status: 429 }), 429],
      ['a 408', () => mockFetch.mockResolvedValue({ status: 408 }), 408],
      ['a network failure', () => mockFetch.mockRejectedValue(new Error('network failure')), undefined],
    ])('retries %s up to the attempt limit, then counts and dead-letters it once', async (_label, fail, status) => {
      fail();
      const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      const pending = reported();
      await settle(pending);
      await expect(pending).resolves.toBeUndefined();

      expect(mockFetch).toHaveBeenCalledTimes(EMIT_MAX_ATTEMPTS);
      expect(new Set(postedEventIds()).size).toBe(1);
      expect(mockEmitMetric).toHaveBeenCalledTimes(1);
      expect(mockEmitMetric).toHaveBeenCalledWith('Lumina5/Analytics', 'IngestEmitFailed', 1, { Stage: 'test' });
      expect(mockDeadLetterEvent).toHaveBeenCalledTimes(1);
      expect(mockDeadLetterEvent).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: postedEventIds()[0], productId: 'widgets', event: 'purchase' })
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        ...(status === undefined
          ? ['[b4m-analytics] ingest request failed', { productId: 'widgets' }]
          : ['[b4m-analytics] ingest server error', { status, productId: 'widgets' }])
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(WIDGETS_KEY);
    });

    it('retries an attempt that hits the timeout', async () => {
      mockFetch.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          })
      );
      vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      const pending = reported();
      await settle(pending);

      expect(mockFetch).toHaveBeenCalledTimes(EMIT_MAX_ATTEMPTS);
      expect(mockEmitMetric).toHaveBeenCalledTimes(1);
      expect(mockDeadLetterEvent).toHaveBeenCalledTimes(1);
    });

    it('waits the backoff delays plus jitter between attempts', async () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const jitter = EMIT_RETRY_JITTER_MS / 2;
      mockFetch.mockResolvedValue({ status: 503 });
      vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      const pending = reported();
      await vi.advanceTimersByTimeAsync(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(EMIT_RETRY_DELAYS_MS[0] + jitter - 1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(EMIT_RETRY_DELAYS_MS[1] + jitter - 1);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockFetch).toHaveBeenCalledTimes(3);

      await pending;
      expect(mockDeadLetterEvent).toHaveBeenCalledTimes(1);
    });

    it('counts nothing and dead-letters nothing when a retry delivers', async () => {
      mockFetch.mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce({ status: 202 });
      const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      const pending = reported();
      await settle(pending);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockEmitMetric).not.toHaveBeenCalled();
      expect(mockDeadLetterEvent).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['a 403', () => mockFetch.mockResolvedValue({ status: 403 })],
      ['a 401', () => mockFetch.mockResolvedValue({ status: 401 })],
      ['a 400', () => mockFetch.mockResolvedValue({ status: 400 })],
      ['a 301', () => mockFetch.mockResolvedValue({ status: 301 })],
      ['a redirect', () => mockFetch.mockResolvedValue({ type: 'opaqueredirect', status: 0 })],
    ])('does not retry %s: one attempt, counted and dead-lettered once with the same event', async (_label, fail) => {
      fail();
      const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      const pending = reported();
      await settle(pending);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockEmitMetric).toHaveBeenCalledTimes(1);
      expect(mockEmitMetric).toHaveBeenCalledWith('Lumina5/Analytics', 'IngestEmitFailed', 1, { Stage: 'test' });
      expect(mockDeadLetterEvent).toHaveBeenCalledTimes(1);
      expect(mockDeadLetterEvent).toHaveBeenCalledWith(sent());
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(WIDGETS_KEY);
    });

    it('counts the event as lost when dead-lettering it fails, without failing the caller', async () => {
      mockFetch.mockResolvedValue({ status: 403 });
      mockDeadLetterEvent.mockRejectedValue(new Error('no queue url'));
      const warnSpy = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      const pending = reported();
      await settle(pending);
      await expect(pending).resolves.toBeUndefined();

      expect(mockEmitMetric).toHaveBeenCalledTimes(2);
      expect(mockEmitMetric).toHaveBeenNthCalledWith(1, 'Lumina5/Analytics', 'IngestEmitFailed', 1, { Stage: 'test' });
      expect(mockEmitMetric).toHaveBeenNthCalledWith(2, 'Lumina5/Analytics', 'IngestEmitLost', 1, { Stage: 'test' });
      expect(warnSpy).toHaveBeenLastCalledWith(
        '[b4m-analytics] failed ingest event could not be dead-lettered; it is lost',
        { status: 403, productId: 'widgets', eventId: sent().eventId }
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(WIDGETS_KEY);
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('no queue url');
    });

    it('never fails the caller when counting the failure fails', async () => {
      mockFetch.mockResolvedValue({ status: 500 });
      mockEmitMetric.mockRejectedValue(new Error('cloudwatch down'));
      mockDeadLetterEvent.mockRejectedValue(new Error('sqs down'));
      vi.spyOn(Logger, 'warn').mockImplementation(() => {});

      const pending = reported();
      await settle(pending);
      await expect(pending).resolves.toBeUndefined();

      expect(mockEmitMetric).toHaveBeenCalledTimes(2);
      expect(mockDeadLetterEvent).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves the host emitters on the host product and key', async () => {
    resetConfig();
    await emitActiveEvent({ pseudoUserId: 'p', sessionId: 's', userType: 'free' });
    expect(sent().productId).toBe('bike4mind');
    expect(headerKey()).toBe(CONFIGURED.OVERWATCH_INGEST_KEY);
  });
});

describe('buildProductEvent', () => {
  // A replay rebuilds a lost event through this, so it must be byte-for-byte what the emit posts.
  it('builds exactly the event emitProductEvent posts, at the time it is given', async () => {
    resetConfig();
    const mockFetch = vi.fn().mockResolvedValue({ status: 200 });
    vi.stubGlobal('fetch', mockFetch);
    vi.useFakeTimers({ now: new Date('2030-03-10T08:00:00.000Z'), toFake: ['Date'] });
    try {
      const opts = {
        productId: 'widgets',
        event: 'purchase',
        eventId: '00000000-0000-4000-8000-000000000001',
        userId: 'u1',
        sessionId: 'visit_1',
        utm: { source: 'widgets' },
        metadata: { kind: 'credits', value: 9, currency: 'USD', userAction: false },
      } as const;
      await emitProductEvent({ ...opts, metadata: { ...opts.metadata } });
      const posted = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string) as {
        event: unknown;
      };
      expect(buildProductEvent({ ...opts, metadata: { ...opts.metadata } }, new Date())).toEqual(posted.event);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stamps the given time, not now, and builds nothing for an unconfigured product', () => {
    resetConfig();
    const at = new Date('2030-03-10T06:10:00.000Z');
    expect(buildProductEvent({ productId: 'widgets', event: 'purchase' }, at)?.timestamp).toBe(at.toISOString());
    expect(buildProductEvent({ productId: 'unregistered', event: 'purchase' }, at)).toBeUndefined();
  });
});

describe('ingestKeyFor', () => {
  it('returns the host key for the host product and the mapped key for another, else undefined', async () => {
    const { ingestKeyFor } = await import('./emitActiveEvent');
    resetConfig();
    expect(ingestKeyFor('bike4mind')).toBe(CONFIGURED.OVERWATCH_INGEST_KEY);
    expect(ingestKeyFor('widgets')).toBe(WIDGETS_KEY);
    expect(ingestKeyFor('unregistered')).toBeUndefined();
  });

  it('does not resolve a key via inherited Object.prototype properties', async () => {
    const { ingestKeyFor } = await import('./emitActiveEvent');
    resetConfig();
    expect(ingestKeyFor('constructor')).toBeUndefined();
    expect(ingestKeyFor('toString')).toBeUndefined();
    expect(ingestKeyFor('__proto__')).toBeUndefined();
  });
});

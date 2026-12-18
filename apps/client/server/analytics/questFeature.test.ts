// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { OVERWATCH_UNKNOWN_SESSION_ID } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';
import { ANALYTICS_EVENTS } from '@bike4mind/server-utils/types/analytics/index';

const { mockEmitProductEvent, mockActiveSubscriptions, mockPartnerEntitlements, originalStaffDomains } = vi.hoisted(
  () => {
    // The registry reads the staff domains once, when it loads, so they are set before any import.
    const originalStaffDomains = process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS;
    process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS = 'staff.example';
    return {
      mockEmitProductEvent: vi.fn(),
      mockActiveSubscriptions: vi.fn(),
      mockPartnerEntitlements: vi.fn(),
      originalStaffDomains,
    };
  }
);
vi.mock('@bike4mind/server-utils/analytics/emitActiveEvent', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/server-utils/analytics/emitActiveEvent')>()),
  emitProductEvent: mockEmitProductEvent,
}));

// The staff grant goes through the real entitlement resolver and registry, so its rules (the
// verified-email one among them) decide here as they do in production. The registry is handed the
// staff entitlement Overwatch declares, as a host's codegen writes it, and only the resolver's reads
// are stubbed: no subscriptions and no partner rule.
vi.mock('@bike4mind/server-utils/premium-generated/premiumEntitlementGrants.generated', () => ({
  premiumEntitlementGrants: { internalStaffEntitlements: ['rounds:play'] },
}));
vi.mock('@bike4mind/server-utils/entitlements/activeSubscriptions', () => ({
  getRequestActiveSubscriptions: mockActiveSubscriptions,
  getActiveSubscriptionsForUser: vi.fn(async () => []),
  getActiveSubscriptionsForOrganization: vi.fn(async () => []),
}));
vi.mock('@bike4mind/server-utils/entitlements/partnerRules', () => ({
  partnerEntitlementsForEmail: mockPartnerEntitlements,
}));
afterAll(() => {
  if (originalStaffDomains === undefined) delete process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS;
  else process.env.NEXT_PUBLIC_INTERNAL_STAFF_DOMAINS = originalStaffDomains;
});

import {
  QUEST_FEATURE_METADATA_FIELDS,
  QUEST_FEATURE_THROTTLE_MAX,
  __resetQuestFeatureThrottle,
  forwardQuestFeature,
  forwardQuestPage,
  hasRoundsAccess,
  questFeatureName,
  questPageFeature,
} from './questFeature';
import { VISIT_COOKIE, mintVisitId } from './visitSession';

type QuestRequest = Parameters<typeof forwardQuestFeature>[0];

function request(user: object | undefined, extra: { cookie?: string; apiKeyInfo?: unknown } = {}): QuestRequest {
  return {
    user,
    apiKeyInfo: extra.apiKeyInfo,
    headers: extra.cookie === undefined ? {} : { cookie: extra.cookie },
  } as unknown as QuestRequest;
}

const player = { id: 'user-1', isAdmin: false, tags: ['rounds'] };
/** A staff member who plays through the staff grant alone: no tag, not an admin. */
const staff = { id: 'staff-1', isAdmin: false, tags: [], email: 'pat@staff.example', emailVerified: true };
const T0 = Date.UTC(2026, 10, 12, 9, 0, 0);
const TEN_MINUTES = 10 * 60 * 1000;

beforeEach(() => {
  vi.clearAllMocks();
  mockEmitProductEvent.mockResolvedValue(undefined);
  mockActiveSubscriptions.mockResolvedValue([]);
  mockPartnerEntitlements.mockResolvedValue(new Set());
  __resetQuestFeatureThrottle();
});
afterEach(() => vi.restoreAllMocks());

describe('questFeatureName', () => {
  it.each([
    ['AI Image Generated', 'ai_image_generated'],
    ['Auto-Named Session Started', 'auto_named_session_started'],
    ['User API Key Rate Limit Reset', 'user_api_key_rate_limit_reset'],
    ['EMAIL_CHANGE_FAILED', 'email_change_failed'],
    ['billing_opened', 'billing_opened'],
    ['  Spaced -- out!  ', 'spaced_out'],
  ])('maps %j to %j', (type, feature) => {
    expect(questFeatureName(type)).toBe(feature);
  });

  it('gives every type the log-event route can accept its own feature, one a card can name', () => {
    const types = [...new Set<string>(Object.values(ANALYTICS_EVENTS))];
    const features = types.map(questFeatureName);
    for (const feature of features) {
      expect(QUEST_FEATURE_METADATA_FIELDS.feature.safeParse(feature).success, feature).toBe(true);
    }
    expect(new Set(features).size).toBe(types.length);
  });
});

describe('QUEST_FEATURE_METADATA_FIELDS', () => {
  it('declares feature as a card feature key: lowercase letters, digits and underscores, 64 at most', () => {
    const { feature } = QUEST_FEATURE_METADATA_FIELDS;
    expect(feature.safeParse('ai_image_generated').success).toBe(true);
    expect(feature.safeParse('a'.repeat(64)).success).toBe(true);
    expect(feature.safeParse('a'.repeat(65)).success).toBe(false);
    expect(feature.safeParse('').success).toBe(false);
    expect(feature.safeParse('AI Image Generated').success).toBe(false);
    expect(feature.safeParse('auto-named').success).toBe(false);
    expect(feature.safeParse('someone@example.com').success).toBe(false);
  });
});

describe('hasRoundsAccess', () => {
  it('refuses a request with no user', async () => {
    expect(await hasRoundsAccess(request(undefined))).toBe(false);
  });

  it('refuses an API key, even one whose owner carries the tag, holds the staff grant or is an admin', async () => {
    expect(await hasRoundsAccess(request(player, { apiKeyInfo: { id: 'key-1' } }))).toBe(false);
    expect(await hasRoundsAccess(request(staff, { apiKeyInfo: { id: 'key-2' } }))).toBe(false);
    expect(await hasRoundsAccess(request({ id: 'a1', isAdmin: true, tags: [] }, { apiKeyInfo: { id: 'key-3' } }))).toBe(
      false
    );
  });

  it('refuses a user with neither the tag, a developer tag, admin nor the staff grant', async () => {
    expect(await hasRoundsAccess(request({ id: 'u2', isAdmin: false, tags: ['overwatch'] }))).toBe(false);
    expect(await hasRoundsAccess(request({ id: 'u3' }))).toBe(false);
  });

  it('lets in the rounds tag, an admin and a developer', async () => {
    expect(await hasRoundsAccess(request(player))).toBe(true);
    expect(await hasRoundsAccess(request({ id: 'a1', isAdmin: true, tags: [] }))).toBe(true);
    expect(await hasRoundsAccess(request({ id: 'd1', isAdmin: false, tags: ['Developer'] }))).toBe(true);
    expect(await hasRoundsAccess(request({ id: 'd2', isAdmin: false, tags: ['dev'] }))).toBe(true);
  });

  it('matches the rounds tag in any case, never trimmed, and developer tags case-sensitively', async () => {
    expect(await hasRoundsAccess(request({ id: 'u4', tags: ['Rounds'] }))).toBe(true);
    expect(await hasRoundsAccess(request({ id: 'u5', tags: ['ROUNDS'] }))).toBe(true);
    expect(await hasRoundsAccess(request({ id: 'u6', tags: [' rounds'] }))).toBe(false);
    expect(await hasRoundsAccess(request({ id: 'u7', tags: ['rounds-beta'] }))).toBe(false);
    expect(await hasRoundsAccess(request({ id: 'u8', tags: null }))).toBe(false);
    expect(await hasRoundsAccess(request({ id: 'u9', tags: ['DEV'] }))).toBe(false);
  });

  it('lets in a staff member who holds only the staff grant', async () => {
    expect(await hasRoundsAccess(request(staff))).toBe(true);
    // The grant's key, like any entitlement key, also passes through from a tag of that name.
    expect(await hasRoundsAccess(request({ id: 'u10', tags: ['rounds:play'] }))).toBe(true);
  });

  it('refuses a staff email that is not verified, one on another domain, and an Overwatch-only user', async () => {
    expect(await hasRoundsAccess(request({ ...staff, emailVerified: false }))).toBe(false);
    expect(await hasRoundsAccess(request({ ...staff, emailVerified: null }))).toBe(false);
    expect(await hasRoundsAccess(request({ ...staff, email: 'pat@other.example' }))).toBe(false);
    expect(
      await hasRoundsAccess(
        request({ id: 'ow-1', tags: ['overwatch:pro'], email: 'sam@other.example', emailVerified: true })
      )
    ).toBe(false);
  });

  it('asks the resolver last: the checks that read nothing settle an API key, no user, an admin, a developer and the tag', async () => {
    await hasRoundsAccess(request(staff, { apiKeyInfo: { id: 'key-1' } }));
    await hasRoundsAccess(request(undefined));
    await hasRoundsAccess(request({ id: 'a1', isAdmin: true, tags: [] }));
    await hasRoundsAccess(request({ id: 'd1', isAdmin: false, tags: ['Developer'] }));
    await hasRoundsAccess(request(player));
    expect(mockActiveSubscriptions).not.toHaveBeenCalled();

    await hasRoundsAccess(request(staff));
    expect(mockActiveSubscriptions).toHaveBeenCalledTimes(1);
  });

  describe('asks the resolver only of a user who could hold the staff grant', () => {
    it('reads nothing for a user with nothing, another domain or overwatch:pro', async () => {
      expect(await hasRoundsAccess(request({ id: 'u3' }))).toBe(false);
      expect(await hasRoundsAccess(request({ id: 'u2', isAdmin: false, tags: ['overwatch'] }))).toBe(false);
      expect(await hasRoundsAccess(request({ ...staff, email: 'pat@other.example' }))).toBe(false);
      expect(
        await hasRoundsAccess(
          request({ id: 'ow-1', tags: ['overwatch:pro'], email: 'sam@other.example', emailVerified: true })
        )
      ).toBe(false);

      expect(mockActiveSubscriptions).not.toHaveBeenCalled();
      expect(mockPartnerEntitlements).not.toHaveBeenCalled();
    });

    it('refuses a staff email that is not verified, and reads nothing for it', async () => {
      expect(await hasRoundsAccess(request({ ...staff, emailVerified: false }))).toBe(false);
      expect(await hasRoundsAccess(request({ ...staff, emailVerified: null }))).toBe(false);
      expect(await hasRoundsAccess(request({ ...staff, emailVerified: undefined }))).toBe(false);

      expect(mockActiveSubscriptions).not.toHaveBeenCalled();
    });

    it('asks it for a verified staff email', async () => {
      expect(await hasRoundsAccess(request({ ...staff, email: 'Pat@STAFF.example' }))).toBe(true);
      expect(mockActiveSubscriptions).toHaveBeenCalledTimes(1);
    });

    it('asks it for a rounds:play tag, compared as the passthrough compares it', async () => {
      expect(await hasRoundsAccess(request({ id: 'u10', tags: ['rounds:play'] }))).toBe(true);
      expect(await hasRoundsAccess(request({ id: 'u11', tags: [' Rounds:Play '] }))).toBe(true);
      expect(mockActiveSubscriptions).toHaveBeenCalledTimes(2);

      expect(await hasRoundsAccess(request({ id: 'u12', tags: ['rounds:player'] }))).toBe(false);
      expect(mockActiveSubscriptions).toHaveBeenCalledTimes(2);
    });

    it('leaves the answer to the resolver, which still refuses when its read fails', async () => {
      mockActiveSubscriptions.mockRejectedValueOnce(new Error('database down'));
      await expect(hasRoundsAccess(request(staff))).rejects.toThrow('database down');
    });

    it('fails closed: a key conferred any other way, such as a partner rule, is never asked about', async () => {
      // Were the resolver asked, this partner rule would let the user in.
      mockPartnerEntitlements.mockResolvedValue(new Set(['rounds:play']));
      const partner = { id: 'p1', tags: [], email: 'lee@other.example', emailVerified: true };

      expect(await hasRoundsAccess(request(partner))).toBe(false);
      expect(mockActiveSubscriptions).not.toHaveBeenCalled();
    });
  });
});

describe('forwardQuestFeature', () => {
  it("sends a Rounds player's action as quest_feature_used under the host product, the user and the visit", async () => {
    const visitId = mintVisitId();

    await forwardQuestFeature(request(player, { cookie: `${VISIT_COOKIE}=${visitId}` }), 'AI Image Generated', T0);

    expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitProductEvent).toHaveBeenCalledWith({
      productId: 'bike4mind',
      event: 'quest_feature_used',
      userId: 'user-1',
      sessionId: visitId,
      metadata: { feature: 'ai_image_generated', internal: true },
      metadataFields: QUEST_FEATURE_METADATA_FIELDS,
    });
  });

  it('names no visit when the request carries none of ours', async () => {
    await forwardQuestFeature(request(player), 'AI Image Generated', T0);
    await forwardQuestFeature(request(player, { cookie: `${VISIT_COOKIE}=forged` }), 'Session Created', T0);

    expect(mockEmitProductEvent.mock.calls.map(([opts]) => opts.sessionId)).toEqual([
      OVERWATCH_UNKNOWN_SESSION_ID,
      OVERWATCH_UNKNOWN_SESSION_ID,
    ]);
  });

  it('marks every event internal, and keeps the synthetic lane of a test persona', async () => {
    await forwardQuestFeature(request({ id: 'admin-1', isAdmin: true }), 'AI Image Generated', T0);
    await forwardQuestFeature(request({ ...player, id: 'persona-1', isSynthetic: true }), 'AI Image Generated', T0);

    expect(mockEmitProductEvent.mock.calls.map(([opts]) => opts.metadata)).toEqual([
      { feature: 'ai_image_generated', internal: true },
      { feature: 'ai_image_generated', lane: 'synthetic', internal: true },
    ]);
  });

  it('sends the action of a staff member who plays through the staff grant alone', async () => {
    await forwardQuestFeature(request(staff), 'AI Image Generated', T0);

    expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitProductEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'quest_feature_used',
        userId: 'staff-1',
        metadata: { feature: 'ai_image_generated', internal: true },
      })
    );
  });

  it('forwards nothing for a user without Rounds access, an anonymous request or an API key', async () => {
    await forwardQuestFeature(
      request({ id: 'customer-1', isAdmin: false, tags: ['overwatch'] }),
      'Notebook Cloned',
      T0
    );
    await forwardQuestFeature(request({ id: 'customer-2' }), 'Notebook Cloned', T0);
    await forwardQuestFeature(request(undefined), 'Notebook Cloned', T0);
    await forwardQuestFeature(request(player, { apiKeyInfo: { id: 'key-1' } }), 'Notebook Cloned', T0);
    await forwardQuestFeature(request(staff, { apiKeyInfo: { id: 'key-2' } }), 'Notebook Cloned', T0);
    await forwardQuestFeature(
      request({ id: 'a1', isAdmin: true, tags: [] }, { apiKeyInfo: { id: 'key-3' } }),
      'Notebook Cloned',
      T0
    );

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  it('forwards nothing for a staff email that is not verified, or a user with only overwatch:pro', async () => {
    await forwardQuestFeature(request({ ...staff, emailVerified: false }), 'Notebook Cloned', T0);
    await forwardQuestFeature(
      request({ id: 'ow-1', tags: ['overwatch:pro'], email: 'sam@other.example', emailVerified: true }),
      'Notebook Cloned',
      T0
    );

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  it('logs and swallows a failed entitlement read, and sends nothing', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockActiveSubscriptions.mockRejectedValueOnce(new Error('database down'));

    await expect(forwardQuestFeature(request(staff), 'AI Image Generated', T0)).resolves.toBeUndefined();
    expect(mockEmitProductEvent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[b4m-analytics] quest feature not forwarded', { error: 'database down' });
  });

  it('forwards nothing for a type that gives no feature a card can name', async () => {
    await forwardQuestFeature(request(player), ' -- ', T0);
    await forwardQuestFeature(request(player), 'x'.repeat(65), T0);

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  it('sends a feature once per user per ten minutes', async () => {
    const other = { ...player, id: 'user-2' };

    await forwardQuestFeature(request(player), 'AI Image Generated', T0);
    await forwardQuestFeature(request(player), 'AI Image Generated', T0 + 1);
    await forwardQuestFeature(request(player), 'AI Image Generated', T0 + TEN_MINUTES - 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);

    await forwardQuestFeature(request(player), 'Session Created', T0 + 1);
    await forwardQuestFeature(request(other), 'AI Image Generated', T0 + 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(3);

    await forwardQuestFeature(request(player), 'AI Image Generated', T0 + TEN_MINUTES);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(4);
    await forwardQuestFeature(request(player), 'AI Image Generated', T0 + TEN_MINUTES + 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(4);
  });

  it('keeps the throttle bounded: a full map drops its oldest entry', async () => {
    for (let i = 0; i < QUEST_FEATURE_THROTTLE_MAX; i++) {
      await forwardQuestFeature(request(player), `feature ${i}`, T0);
    }
    await forwardQuestFeature(request(player), 'one more', T0);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(QUEST_FEATURE_THROTTLE_MAX + 1);

    await forwardQuestFeature(request(player), 'feature 500', T0 + 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(QUEST_FEATURE_THROTTLE_MAX + 1);
    await forwardQuestFeature(request(player), 'feature 0', T0 + 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(QUEST_FEATURE_THROTTLE_MAX + 2);
  });

  it('counts a feature sent again as the newest entry, so a full map drops an older one first', async () => {
    const later = T0 + TEN_MINUTES;
    await forwardQuestFeature(request(player), 'AI Image Generated', T0);
    await forwardQuestFeature(request(player), 'Session Created', T0);
    await forwardQuestFeature(request(player), 'AI Image Generated', later);
    // Two entries are held; fill the map, then one more drops the oldest.
    for (let i = 0; i < QUEST_FEATURE_THROTTLE_MAX - 1; i++) {
      await forwardQuestFeature(request(player), `feature ${i}`, later);
    }
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(QUEST_FEATURE_THROTTLE_MAX + 2);

    await forwardQuestFeature(request(player), 'AI Image Generated', later + 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(QUEST_FEATURE_THROTTLE_MAX + 2);
  });

  it('logs and swallows a failed emit', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockEmitProductEvent.mockRejectedValueOnce(new Error('ingest down'));

    await expect(forwardQuestFeature(request(player), 'AI Image Generated', T0)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[b4m-analytics] quest feature not forwarded', { error: 'ingest down' });
  });

  it('logs and swallows a malformed user rather than throwing', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});

    await expect(
      forwardQuestFeature(request({ id: 'user-3', tags: 'rounds' }), 'AI Image Generated', T0)
    ).resolves.toBeUndefined();
    expect(mockEmitProductEvent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('questPageFeature', () => {
  it.each([
    ['/', 'page_home'],
    ['/lakes', 'page_lakes'],
    ['/lakes/lake-42', 'page_lakes'],
    ['/data-lakes', 'page_data_lakes'],
    ['/integrations/slack/install', 'page_integrations'],
    ['/notebooks/n1?tab=files#top', 'page_notebooks'],
    ['/Agents/new', 'page_agents'],
    ['/agent-executions/', 'page_agent_executions'],
  ])('names %j %j', (path, feature) => {
    expect(questPageFeature(path)).toBe(feature);
  });

  it('names a page by its first segment alone, so an id after it never reaches the name', () => {
    expect(questPageFeature('/share/0123456789abcdef0123')).toBe('page_share');
    expect(questPageFeature('/lakes/6650f1c2a9b3c4d5e6f70812')).toBe('page_lakes');
  });

  it('names nothing when the first segment is secret-shaped, which the cleaner replaces', () => {
    expect(questPageFeature('/0123456789abcdef0123/x')).toBeUndefined();
    expect(questPageFeature('/6650f1c2-a9b3-4c4d-8e6f-7081a2b3c4d5')).toBeUndefined();
  });

  it('names nothing for a path the cleaner refuses, or one with no page name', () => {
    expect(questPageFeature('lakes')).toBeUndefined();
    expect(questPageFeature('https://example.com/lakes')).toBeUndefined();
    expect(questPageFeature('/people/someone@example.com')).toBeUndefined();
    expect(questPageFeature('')).toBeUndefined();
    expect(questPageFeature('//lakes')).toBeUndefined();
    expect(questPageFeature('/---')).toBeUndefined();
    expect(questPageFeature(42)).toBeUndefined();
  });

  it('names a first segment of up to 59 characters, the most a card feature takes after page_', () => {
    // Not a run of `a`, which is hex and so secret-shaped to the cleaner.
    expect(questPageFeature(`/${'x'.repeat(59)}`)).toBe(`page_${'x'.repeat(59)}`);
    expect(questPageFeature(`/${'x'.repeat(60)}`)).toBeUndefined();
  });

  it('gives every name a card can take', () => {
    for (const path of ['/', '/lakes/x', '/data-lakes', '/agent-executions']) {
      const feature = questPageFeature(path);
      expect(QUEST_FEATURE_METADATA_FIELDS.feature.safeParse(feature).success, path).toBe(true);
    }
  });
});

describe('forwardQuestPage', () => {
  it("sends a Rounds player's page as quest_feature_used with the page's feature, the user and the visit", async () => {
    const visitId = mintVisitId();

    await forwardQuestPage(request(player, { cookie: `${VISIT_COOKIE}=${visitId}` }), '/lakes/lake-42', T0);

    expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);
    expect(mockEmitProductEvent).toHaveBeenCalledWith({
      productId: 'bike4mind',
      event: 'quest_feature_used',
      userId: 'user-1',
      sessionId: visitId,
      metadata: { feature: 'page_lakes', internal: true },
      metadataFields: QUEST_FEATURE_METADATA_FIELDS,
    });
  });

  it('sends the page of a staff member who plays through the staff grant alone', async () => {
    await forwardQuestPage(request(staff), '/', T0);

    expect(mockEmitProductEvent).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'staff-1', metadata: { feature: 'page_home', internal: true } })
    );
  });

  it('sends nothing for a user without Rounds access, an anonymous request or an API key', async () => {
    await forwardQuestPage(request({ id: 'customer-1', tags: ['overwatch'] }), '/lakes', T0);
    await forwardQuestPage(request(undefined), '/lakes', T0);
    await forwardQuestPage(request(player, { apiKeyInfo: { id: 'key-1' } }), '/lakes', T0);
    await forwardQuestPage(
      request({ id: 'a1', isAdmin: true, tags: [] }, { apiKeyInfo: { id: 'key-2' } }),
      '/lakes',
      T0
    );

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
    expect(mockActiveSubscriptions).not.toHaveBeenCalled();
  });

  it('sends nothing for a path that names no page', async () => {
    await forwardQuestPage(request(player), '/0123456789abcdef0123', T0);
    await forwardQuestPage(request(player), 'https://example.com/', T0);

    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });

  it('sends a page once per user per ten minutes, whatever comes after its first segment', async () => {
    await forwardQuestPage(request(player), '/lakes/a', T0);
    await forwardQuestPage(request(player), '/lakes/b', T0 + 1);
    await forwardQuestPage(request(player), '/lakes', T0 + TEN_MINUTES - 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(1);

    await forwardQuestPage(request(player), '/agents', T0 + 1);
    await forwardQuestPage(request({ ...player, id: 'user-2' }), '/lakes', T0 + 1);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(3);

    await forwardQuestPage(request(player), '/lakes/c', T0 + TEN_MINUTES);
    expect(mockEmitProductEvent).toHaveBeenCalledTimes(4);
  });

  it('logs and swallows a failed emit', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockEmitProductEvent.mockRejectedValueOnce(new Error('ingest down'));

    await expect(forwardQuestPage(request(player), '/lakes', T0)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[b4m-analytics] quest feature not forwarded', { error: 'ingest down' });
  });

  it('logs and swallows a failed entitlement read', async () => {
    vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    mockActiveSubscriptions.mockRejectedValueOnce(new Error('database down'));

    await expect(forwardQuestPage(request(staff), '/lakes', T0)).resolves.toBeUndefined();
    expect(mockEmitProductEvent).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditHolderType } from '@bike4mind/common';
import { Logger } from '@bike4mind/observability';

const { getActiveSubscriptionsForUser, getRequestActiveSubscriptions, settingsMap, findByClientId } = vi.hoisted(
  () => ({
    findByClientId: vi.fn(),
    warn: vi.fn(),
    getActiveSubscriptionsForUser: vi.fn(),
    getRequestActiveSubscriptions: vi.fn(),
    settingsMap: vi.fn(),
  })
);

vi.mock('../entitlements/activeSubscriptions', () => ({
  getActiveSubscriptionsForUser,
  getRequestActiveSubscriptions,
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({ adminSettingsRepository: {} }));
vi.mock('@bike4mind/database/models/auth/OAuthClientModel', () => ({ oauthClientRepository: { findByClientId } }));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: settingsMap,
}));

import {
  applyUntrustedRateLimit,
  clearUnpaidAccountLimitsCache,
  resolveApiKeyTrust,
  resolveUntrustedKeyLimits,
} from './apiKeyTrust';
import type { ActiveSubscriptionsRequest } from '../entitlements/activeSubscriptions';

// Only handed through to the mocked reader, so an opaque stand-in is enough.
const request = {} as ActiveSubscriptionsRequest;

const DAY_MS = 24 * 60 * 60 * 1000;
const youngVerified = {
  id: 'user-1',
  isAdmin: false,
  emailVerified: true,
  apiKeyTrustApproved: false,
  lastCreditsPurchasedAt: null,
  createdAt: new Date(Date.now() - DAY_MS),
};
const oldVerified = { ...youngVerified, createdAt: new Date(Date.now() - 30 * DAY_MS) };
const keyLimit = { requestsPerMinute: 60, requestsPerDay: 1000 };

describe('resolveApiKeyTrust', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMap.mockResolvedValue({});
    getActiveSubscriptionsForUser.mockResolvedValue([]);
  });

  it('judges against the admin settings, falling back to their defaults', async () => {
    const { settings, assessment } = await resolveApiKeyTrust(youngVerified);
    expect(settings).toEqual({
      gateEnabled: true,
      minAccountAgeDays: 7,
      accountAgeTrustsKeys: true,
      maxActiveKeysUntrusted: 1,
      untrustedRateLimitPerMinute: 20,
      untrustedRequestsPerDay: 0,
      untrustedTokensPerMinute: 0,
      untrustedMaxConcurrent: 0,
    });
    expect(assessment).toMatchObject({ status: 'untrusted', reason: 'not_yet_trusted' });
  });

  it('treats any active subscription, own or an org seat, as paid', async () => {
    getActiveSubscriptionsForUser.mockResolvedValue([{ priceId: 'price_x' }]);
    const { assessment } = await resolveApiKeyTrust(youngVerified);
    expect(getActiveSubscriptionsForUser).toHaveBeenCalledWith('user-1');
    expect(assessment).toEqual({ status: 'trusted' });
  });

  it('reads subscriptions through the request memo when given a request', async () => {
    getRequestActiveSubscriptions.mockResolvedValue([{ priceId: 'price_x' }]);
    const { assessment } = await resolveApiKeyTrust(youngVerified, request);
    expect(getRequestActiveSubscriptions).toHaveBeenCalledWith(request);
    expect(getActiveSubscriptionsForUser).not.toHaveBeenCalled();
    expect(assessment).toEqual({ status: 'trusted' });
  });

  it('propagates a failed subscription read instead of guessing', async () => {
    getRequestActiveSubscriptions.mockRejectedValue(new Error('db down'));
    await expect(resolveApiKeyTrust(youngVerified, request)).rejects.toThrow('db down');
  });

  it('restores current behavior when the gate is switched off', async () => {
    settingsMap.mockResolvedValue({ apiKeyTrustGateEnabled: 'false' });
    const { assessment } = await resolveApiKeyTrust({ ...youngVerified, emailVerified: false });
    expect(assessment).toEqual({ status: 'trusted' });
  });

  it('keeps an old free account untrusted when account age does not lift key limits', async () => {
    settingsMap.mockResolvedValue({ apiKeyAccountAgeTrustsKeys: 'false' });
    const { assessment } = await resolveApiKeyTrust(oldVerified);
    expect(assessment).toEqual({ status: 'untrusted', reason: 'paid_standing_required', maxActiveKeys: 1 });
  });

  it('counts account age anyway when the caller asks to honor it', async () => {
    settingsMap.mockResolvedValue({ apiKeyAccountAgeTrustsKeys: 'false' });
    const { assessment } = await resolveApiKeyTrust(oldVerified, undefined, { honorAccountAge: true });
    expect(assessment).toEqual({ status: 'trusted' });
  });
});

describe('applyUntrustedRateLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingsMap.mockResolvedValue({});
    getActiveSubscriptionsForUser.mockResolvedValue([]);
  });

  it("clamps an untrusted owner's personal key to the untrusted per-minute ceiling", async () => {
    const limit = await applyUntrustedRateLimit(youngVerified, {
      rateLimit: keyLimit,
      billingOwnerType: CreditHolderType.User,
    });
    expect(limit).toEqual({ requestsPerMinute: 20, requestsPerDay: 1000 });
  });

  it('also clamps the per-day ceiling when the untrusted daily limit is on', async () => {
    settingsMap.mockResolvedValue({ apiKeyUntrustedRequestsPerDay: '200' });
    const limit = await applyUntrustedRateLimit(youngVerified, { rateLimit: keyLimit });
    expect(limit).toEqual({ requestsPerMinute: 20, requestsPerDay: 200 });
  });

  it("keeps a key's own lower daily limit", async () => {
    settingsMap.mockResolvedValue({ apiKeyUntrustedRequestsPerDay: '5000' });
    const limit = await applyUntrustedRateLimit(youngVerified, { rateLimit: keyLimit });
    expect(limit.requestsPerDay).toBe(1000);
  });

  it('leaves a trusted owner untouched when the untrusted daily limit is on', async () => {
    settingsMap.mockResolvedValue({ apiKeyUntrustedRequestsPerDay: '200' });
    expect(await applyUntrustedRateLimit(oldVerified, { rateLimit: keyLimit })).toBe(keyLimit);
  });

  it("keeps a key's own lower limit", async () => {
    const limit = await applyUntrustedRateLimit(youngVerified, {
      rateLimit: { requestsPerMinute: 5, requestsPerDay: 1000 },
    });
    expect(limit.requestsPerMinute).toBe(5);
  });

  it('leaves a trusted owner untouched', async () => {
    expect(await applyUntrustedRateLimit(oldVerified, { rateLimit: keyLimit })).toBe(keyLimit);
  });

  it('clamps an old free owner when account age does not lift key limits', async () => {
    settingsMap.mockResolvedValue({ apiKeyAccountAgeTrustsKeys: 'false', apiKeyUntrustedRequestsPerDay: '200' });
    const limit = await applyUntrustedRateLimit(oldVerified, { rateLimit: keyLimit });
    expect(limit).toEqual({ requestsPerMinute: 20, requestsPerDay: 200 });
  });

  it('flags an old free owner as untrusted for the completion quotas when account age does not lift key limits', async () => {
    settingsMap.mockResolvedValue({ apiKeyAccountAgeTrustsKeys: 'false' });
    const { ownerUntrusted } = await resolveUntrustedKeyLimits(oldVerified, { rateLimit: keyLimit });
    expect(ownerUntrusted).toBe(true);
  });

  it('leaves org-billed keys untouched without assessing the owner', async () => {
    const limit = await applyUntrustedRateLimit(youngVerified, {
      rateLimit: keyLimit,
      billingOwnerType: CreditHolderType.Organization,
    });
    expect(limit).toBe(keyLimit);
    expect(settingsMap).not.toHaveBeenCalled();
  });

  it('leaves a system-owned key untouched without assessing the owner, even with the daily limit on', async () => {
    settingsMap.mockResolvedValue({ apiKeyUntrustedRequestsPerDay: '200' });
    // The Overwatch ingest user: unverified, no plan, never an admin, so it would judge untrusted.
    const systemOwner = { ...youngVerified, emailVerified: false, isSystem: true };
    const result = await resolveUntrustedKeyLimits(systemOwner, { rateLimit: keyLimit });
    expect(result).toEqual({ rateLimit: keyLimit, ownerUntrusted: false });
    expect(settingsMap).not.toHaveBeenCalled();
  });
});

describe('resolveUntrustedKeyLimits with an exchange client', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const unpaidAccountLimits = { requestsPerMinute: 8, requestsPerDay: 80, tokensPerMinute: 900, maxConcurrent: 3 };
  const exchangeKey = { rateLimit: keyLimit, oauthExchangeClientId: 'client-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    warn = vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
    clearUnpaidAccountLimitsCache();
    settingsMap.mockResolvedValue({ apiKeyUntrustedRequestsPerDay: '200' });
    getActiveSubscriptionsForUser.mockResolvedValue([]);
  });

  it("replaces the global per-minute and per-day ceilings with the client's and returns its limits", async () => {
    findByClientId.mockResolvedValue({ unpaidAccountLimits });
    const result = await resolveUntrustedKeyLimits(youngVerified, exchangeKey);
    expect(result).toEqual({
      ownerUntrusted: true,
      unpaidAccountLimits,
      rateLimit: { requestsPerMinute: 8, requestsPerDay: 80 },
    });
  });

  it("still applies the key's own lower limit", async () => {
    findByClientId.mockResolvedValue({ unpaidAccountLimits });
    const result = await resolveUntrustedKeyLimits(youngVerified, {
      ...exchangeKey,
      rateLimit: { requestsPerMinute: 3, requestsPerDay: 40 },
    });
    expect(result.rateLimit).toEqual({ requestsPerMinute: 3, requestsPerDay: 40 });
  });

  it('lets a client set per-day to 0 to leave the day quota to the key', async () => {
    findByClientId.mockResolvedValue({ unpaidAccountLimits: { ...unpaidAccountLimits, requestsPerDay: 0 } });
    const result = await resolveUntrustedKeyLimits(youngVerified, exchangeKey);
    expect(result.rateLimit).toEqual({ requestsPerMinute: 8, requestsPerDay: 1000 });
  });

  it('uses the global values when the client has no limits', async () => {
    findByClientId.mockResolvedValue({});
    const result = await resolveUntrustedKeyLimits(youngVerified, exchangeKey);
    expect(result).toEqual({
      ownerUntrusted: true,
      rateLimit: { requestsPerMinute: 20, requestsPerDay: 200 },
    });
  });

  it('uses the global values and never looks a client up for a key that was not exchange-minted', async () => {
    const result = await resolveUntrustedKeyLimits(youngVerified, { rateLimit: keyLimit });
    expect(result.rateLimit).toEqual({ requestsPerMinute: 20, requestsPerDay: 200 });
    expect(findByClientId).not.toHaveBeenCalled();
  });

  it('leaves a trusted owner untouched without a client lookup', async () => {
    getActiveSubscriptionsForUser.mockResolvedValue([{ priceId: 'price_x' }]);
    const result = await resolveUntrustedKeyLimits(youngVerified, exchangeKey);
    expect(result).toEqual({ rateLimit: keyLimit, ownerUntrusted: false });
    expect(findByClientId).not.toHaveBeenCalled();
  });

  it('falls back to the global clamp and warns when the lookup throws, without caching the failure', async () => {
    findByClientId.mockRejectedValueOnce(new Error('db down'));
    const failed = await resolveUntrustedKeyLimits(youngVerified, exchangeKey);
    expect(failed.rateLimit).toEqual({ requestsPerMinute: 20, requestsPerDay: 200 });
    expect(failed.unpaidAccountLimits).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();

    findByClientId.mockResolvedValueOnce({ unpaidAccountLimits });
    expect((await resolveUntrustedKeyLimits(youngVerified, exchangeKey)).unpaidAccountLimits).toEqual(
      unpaidAccountLimits
    );
  });

  it('caches the client lookup between requests', async () => {
    findByClientId.mockResolvedValue({ unpaidAccountLimits });
    await resolveUntrustedKeyLimits(youngVerified, exchangeKey);
    await resolveUntrustedKeyLimits(youngVerified, exchangeKey);
    expect(findByClientId).toHaveBeenCalledOnce();
  });
});

describe('resolveUntrustedKeyLimits unpaidDailyLimit', () => {
  const unpaidOnly = { apiKeyAccountAgeTrustsKeys: 'false', apiKeyUntrustedRequestsPerDay: '7' };
  const unverified = { ...oldVerified, emailVerified: false };

  beforeEach(() => {
    vi.clearAllMocks();
    clearUnpaidAccountLimitsCache();
    settingsMap.mockResolvedValue(unpaidOnly);
    getActiveSubscriptionsForUser.mockResolvedValue([]);
  });

  it.each([
    ['verified', oldVerified, true],
    ['unverified', unverified, false],
  ])('is set for an unpaid %s owner whose key limit is higher', async (_case, owner, emailVerified) => {
    const limits = await resolveUntrustedKeyLimits(owner, { rateLimit: keyLimit });
    expect(limits.rateLimit.requestsPerDay).toBe(7);
    expect(limits.unpaidDailyLimit).toEqual({ emailVerified });
  });

  it.each([6, 7])("is absent when the key's own limit (%d) is not above the unpaid one", async requestsPerDay => {
    const limits = await resolveUntrustedKeyLimits(oldVerified, { rateLimit: { ...keyLimit, requestsPerDay } });
    expect(limits.rateLimit.requestsPerDay).toBe(requestsPerDay);
    expect(limits.unpaidDailyLimit).toBeUndefined();
  });

  it('is absent when the unpaid daily limit is off', async () => {
    settingsMap.mockResolvedValue({ ...unpaidOnly, apiKeyUntrustedRequestsPerDay: '0' });
    const limits = await resolveUntrustedKeyLimits(oldVerified, { rateLimit: keyLimit });
    expect(limits).toMatchObject({ ownerUntrusted: true, rateLimit: { requestsPerDay: 1000 } });
    expect(limits.unpaidDailyLimit).toBeUndefined();
  });

  it('is absent when account age also lifts the limit', async () => {
    settingsMap.mockResolvedValue({ ...unpaidOnly, apiKeyAccountAgeTrustsKeys: 'true' });
    const limits = await resolveUntrustedKeyLimits(youngVerified, { rateLimit: keyLimit });
    expect(limits.rateLimit.requestsPerDay).toBe(7);
    expect(limits.unpaidDailyLimit).toBeUndefined();
  });

  it('is absent for a former billing customer, who may have paid before', async () => {
    const limits = await resolveUntrustedKeyLimits(
      { ...oldVerified, stripeCustomerId: 'cus_x' },
      { rateLimit: keyLimit }
    );
    expect(limits.rateLimit.requestsPerDay).toBe(7);
    expect(limits.unpaidDailyLimit).toBeUndefined();
  });

  it.each([
    ['a purchase', { lastCreditsPurchasedAt: new Date() }, []],
    ['admin approval', { apiKeyTrustApproved: true }, []],
    ['an active plan', {}, [{ priceId: 'price_x' }]],
  ])('is absent for an unverified owner with %s, who only has to verify', async (_case, standing, plans) => {
    getActiveSubscriptionsForUser.mockResolvedValue(plans);
    const limits = await resolveUntrustedKeyLimits({ ...unverified, ...standing }, { rateLimit: keyLimit });
    expect(limits.rateLimit.requestsPerDay).toBe(7);
    expect(limits.unpaidDailyLimit).toBeUndefined();
  });

  it('is absent, without failing the request, when the plan read for an unverified owner fails', async () => {
    vi.spyOn(Logger.globalInstance, 'warn').mockImplementation(() => undefined);
    getActiveSubscriptionsForUser.mockRejectedValue(new Error('db down'));
    const limits = await resolveUntrustedKeyLimits(unverified, { rateLimit: keyLimit });
    expect(limits.rateLimit.requestsPerDay).toBe(7);
    expect(limits.unpaidDailyLimit).toBeUndefined();
  });

  it.each([
    ['a purchase', { lastCreditsPurchasedAt: new Date() }, []],
    ['an active plan', {}, [{ priceId: 'price_x' }]],
  ])('leaves a verified owner with %s at the key limit', async (_case, standing, plans) => {
    getActiveSubscriptionsForUser.mockResolvedValue(plans);
    const limits = await resolveUntrustedKeyLimits({ ...oldVerified, ...standing }, { rateLimit: keyLimit });
    expect(limits).toEqual({ rateLimit: keyLimit, ownerUntrusted: false });
  });

  it.each([
    ["the client's own unpaid limits", { requestsPerMinute: 3, requestsPerDay: 9 }, 9],
    ['the global unpaid limits', undefined, 7],
  ])('is absent for an exchange key under %s, whose quota is shared between keys', async (_case, own, perDay) => {
    findByClientId.mockResolvedValue({ unpaidAccountLimits: own });
    const limits = await resolveUntrustedKeyLimits(oldVerified, {
      rateLimit: keyLimit,
      oauthExchangeClientId: 'client-1',
    });
    expect(limits.rateLimit.requestsPerDay).toBe(perDay);
    expect(limits.unpaidDailyLimit).toBeUndefined();
  });
});

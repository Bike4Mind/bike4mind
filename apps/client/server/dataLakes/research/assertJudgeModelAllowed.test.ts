import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import { PAID_PLAN_ENTITLEMENT_KEY, type IDataLakeDocument } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  models: [] as Array<Record<string, unknown>>,
  entitlements: {} as Record<string, string[]>,
  effectiveKeys: vi.fn(async (_userId: string | null, _adapters: unknown) => ({})),
}));

// The admission and the free-tier rules run for real; only the stores and the catalog are stubbed.
vi.mock('@bike4mind/llm-adapters', () => ({
  buildApiKeyTable: () => ({}),
  getAvailableModels: async () => h.models,
}));
vi.mock('@bike4mind/auth/apiKeyService', () => ({ getEffectiveLLMApiKeys: h.effectiveKeys }));
vi.mock('@bike4mind/database/models/auth/ApiKeyModel', () => ({ apiKeyRepository: {} }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', () => ({
  adminSettingsRepository: { findOne: async () => null },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', () => ({ organizationRepository: {} }));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: async () => h.settings,
  getSettingsValue: (name: string, settings: Record<string, unknown>) => settings[name],
}));
vi.mock('@bike4mind/server-utils/billing/userLimitEvents', () => ({ recordPaidPlanRefusal: vi.fn() }));
vi.mock('@bike4mind/server-utils/entitlements/index', () => ({
  getUserEntitlements: async (user: { id: string }) => h.entitlements[user.id] ?? [],
}));
vi.mock('@bike4mind/server-utils/billing/reserveRequestCredits', () => ({ resolveRequestBillingOrgId: () => null }));
vi.mock('@bike4mind/services', () => ({
  dataLakeService: { isPlatformLake: (lake: { ownerKind?: string }) => lake.ownerKind === 'platform' },
}));

import { assertJudgeModelAllowed } from './assertJudgeModelAllowed';

const LISTED = 'claude-haiku-4-5-20251001';
const UNLISTED = 'global.anthropic.claude-sonnet-4-6';
const BLOCKED = 'claude-fable-5-2';
const DISABLED = 'disabled-text-model';
const IMAGE = 'some-image-model';

const lake = { id: 'lake-1', createdByUserId: 'owner-1' } as unknown as IDataLakeDocument;
const keyReq = { user: { id: 'u1', tags: [] }, apiKeyInfo: { keyId: 'k1' } } as unknown as Request;
const signedInReq = { user: { id: 'u1', tags: [] } } as unknown as Request;

const refusal = (model: string, req = keyReq) =>
  assertJudgeModelAllowed(req, lake, model).then(
    () => null,
    (error: { additionalInfo?: Record<string, unknown> }) => error.additionalInfo
  );

describe('assertJudgeModelAllowed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.entitlements = {};
    h.models = [
      { id: LISTED, type: 'text' },
      { id: UNLISTED, type: 'text' },
      { id: BLOCKED, type: 'text' },
      { id: DISABLED, type: 'text', disabled: true },
      { id: IMAGE, type: 'image' },
    ];
    h.settings = {
      freeTierModelGateEnabled: true,
      freeTierModelGateScope: 'media',
      freeTierAllowedModels: [LISTED],
      freeTierApiBlockedModels: ['claude-fable-*'],
      enforceCredits: false,
    };
  });

  it.each(['media', 'all'])('under the %s scope, admits a listed model and refuses a blocked one', async scope => {
    h.settings.freeTierModelGateScope = scope;
    expect(await refusal(LISTED)).toBeNull();
    expect(await refusal(BLOCKED)).toMatchObject({
      errorCode: 'model_requires_subscription',
      reason: 'api_key_model_requires_subscription',
    });
  });

  it('admits an unlisted text model while the gate covers media only, and not an image model', async () => {
    expect(await refusal(UNLISTED)).toBeNull();
    expect(await refusal(IMAGE)).toMatchObject({ errorCode: 'model_requires_subscription' });
  });

  it('refuses an unlisted text model while the gate covers all models', async () => {
    h.settings.freeTierModelGateScope = 'all';
    const info = await refusal(UNLISTED);
    expect(info).toMatchObject({ errorCode: 'model_requires_subscription' });
    expect(info).not.toHaveProperty('reason', 'api_key_model_requires_subscription');
  });

  it('gives the block reason for a text model added to the list', async () => {
    h.settings.freeTierApiBlockedModels = ['claude-sonnet-*'];
    expect(await refusal(UNLISTED)).toMatchObject({ reason: 'api_key_model_requires_subscription' });
  });

  it("follows the caller's plan, not the lake owner's", async () => {
    h.entitlements = { 'owner-1': [PAID_PLAN_ENTITLEMENT_KEY] };
    expect(await refusal(BLOCKED)).toMatchObject({ reason: 'api_key_model_requires_subscription' });
    h.entitlements = { u1: [PAID_PLAN_ENTITLEMENT_KEY] };
    expect(await refusal(BLOCKED)).toBeNull();
  });

  it('leaves a disabled model to the run, which falls back to the default', async () => {
    expect(await refusal(DISABLED)).toBeNull();
  });

  it('reads the catalog with the keys the run uses', async () => {
    await assertJudgeModelAllowed(keyReq, lake, LISTED);
    expect(h.effectiveKeys.mock.calls[0][0]).toBe('owner-1');
    await assertJudgeModelAllowed(keyReq, { ...lake, ownerKind: 'platform' } as IDataLakeDocument, LISTED);
    expect(h.effectiveKeys.mock.calls[1][0]).toBeNull();
  });

  it('checks nothing without a key or a model', async () => {
    expect(await refusal(BLOCKED, signedInReq)).toBeNull();
    await assertJudgeModelAllowed(keyReq, lake, undefined);
    expect(h.effectiveKeys).not.toHaveBeenCalled();
  });
});

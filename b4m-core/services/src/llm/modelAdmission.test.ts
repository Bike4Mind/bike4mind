import { describe, expect, it, vi } from 'vitest';
import {
  ChatModels,
  ModelBackend,
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
  PAID_PLAN_ENTITLEMENT_KEY,
  type FreeTierCall,
  type FreeTierFeatureAccess,
  type OrgModelPolicy,
  ServiceUnavailableError,
  type LLMModelConfig,
  type ModelInfo,
} from '@bike4mind/common';
import { BadRequestError, ForbiddenError, getLlmWithFallback } from '@bike4mind/utils';
import { Logger } from '@bike4mind/observability';
import {
  createModelAdmission,
  isApiKeyModelRequiresSubscriptionError,
  isApiKeyRequiresSubscriptionError,
  isFreeTierListedModel,
  isFreeTierModel,
  isOrgModelNotAllowedError,
  isUnpricedTextModel,
  loadFreeTierAllowedModels,
  loadModelConfigurations,
} from './modelAdmission';

const { getSettingsMap } = vi.hoisted(() => ({ getSettingsMap: vi.fn() }));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap,
}));

const priced = {
  id: 'priced',
  type: 'text',
  pricing: { 200_000: { input: 1e-6, output: 2e-6 } },
} as unknown as ModelInfo;
const unpriced = { id: 'unpriced', type: 'text', pricing: {} } as unknown as ModelInfo;
const free = {
  id: 'free',
  type: 'text',
  freeToRun: true,
  pricing: { 1: { input: 0, output: 0 } },
} as unknown as ModelInfo;
const disabled = { ...priced, id: 'disabled', disabled: true, disabledReason: 'gated' } as ModelInfo;
const image = { id: 'img', type: 'image', pricing: {} } as unknown as ModelInfo;
const models = [priced, unpriced, free, disabled, image];

const gated: LLMModelConfig = { id: 'priced', enabled: true, allowedEntitlements: ['pro'] } as LLMModelConfig;

describe('createModelAdmission', () => {
  it('admits a model with no config entry', async () => {
    await expect(createModelAdmission({ user: {}, configs: [] }).assert('anything')).resolves.toBeUndefined();
  });

  it('refuses a disabled catalog model with a 400 naming the reason', async () => {
    const err = await createModelAdmission({ user: { isAdmin: true }, configs: [], models })
      .assert('disabled')
      .catch(e => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toContain('gated');
  });

  it('refuses a non-entitled user with a 403 and admits an entitled one or an admin', async () => {
    const none = createModelAdmission({ user: { tags: [] }, configs: [gated], getEntitlements: async () => [] });
    await expect(none.assert('priced')).rejects.toBeInstanceOf(ForbiddenError);
    const entitled = createModelAdmission({
      user: { tags: [] },
      configs: [gated],
      getEntitlements: async () => ['pro'],
    });
    await expect(entitled.assert('priced')).resolves.toBeUndefined();
    const admin = createModelAdmission({ user: { isAdmin: true }, configs: [gated] });
    await expect(admin.admits('priced')).resolves.toBe(true);
  });

  it('resolves entitlements once, only when they can change the outcome, and fails safe to none', async () => {
    const getEntitlements = vi.fn().mockRejectedValue(new Error('db down'));
    const admission = createModelAdmission({
      user: { tags: [] },
      configs: [gated, { id: 'open', enabled: true } as LLMModelConfig],
      getEntitlements,
    });
    await expect(admission.admits('open')).resolves.toBe(false);
    expect(getEntitlements).not.toHaveBeenCalled();
    await expect(admission.admits('priced')).resolves.toBe(false);
    await expect(admission.admits('priced')).resolves.toBe(false);
    expect(getEntitlements).toHaveBeenCalledTimes(1);
  });

  it('refuses an unpriced text model only while credits are enforced', async () => {
    const on = createModelAdmission({ user: { isAdmin: true }, configs: [], models, enforceCredits: true });
    await expect(on.assert('unpriced')).rejects.toBeInstanceOf(ForbiddenError);
    await expect(on.admits('free')).resolves.toBe(true);
    await expect(on.admits('img')).resolves.toBe(true);
    const off = createModelAdmission({ user: {}, configs: [], models, enforceCredits: false });
    await expect(off.admits('unpriced')).resolves.toBe(true);
  });

  it('refuses every model for a moderated user, even an admin, from both assert and admits', async () => {
    const admission = createModelAdmission({ user: { isAdmin: true, isModerated: true }, configs: [] });
    const err = await admission.assert('anything').catch(e => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.message).toContain('AI features are disabled');
    await expect(admission.admits('anything')).rejects.toBeInstanceOf(ForbiddenError);
  });

  it.each([
    ['banned', { isBanned: true }],
    ['dispute-pending', { disputePending: true }],
    ['suspended', { moderation: { status: 'suspended' as const } }],
  ])('refuses every model for a %s user, even an admin, before resolving entitlements', async (_label, state) => {
    const getEntitlements = vi.fn().mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
    const admission = createModelAdmission({ user: { isAdmin: true, ...state }, configs: [], getEntitlements });
    await expect(admission.assert('anything')).rejects.toBeInstanceOf(ForbiddenError);
    await expect(admission.admits('anything')).rejects.toThrow('Please contact support');
    expect(getEntitlements).not.toHaveBeenCalled();
  });

  it('admits an active account with the block flags cleared', async () => {
    const admission = createModelAdmission({
      user: { isBanned: false, disputePending: false, moderation: { status: 'active' } },
      configs: [],
    });
    await expect(admission.assert('anything')).resolves.toBeUndefined();
  });

  it('admits as usual once moderation is lifted', async () => {
    const admission = createModelAdmission({ user: { isModerated: false }, configs: [] });
    await expect(admission.admits('anything')).resolves.toBe(true);
  });

  it.each([false, true])('holds all models pending signup review, with isAdmin=%s', async isAdmin => {
    const getEntitlements = vi.fn().mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
    const admission = createModelAdmission({
      user: { isAdmin, riskScore: { reviewState: 'pending' } },
      configs: [],
      models,
      enforceCredits: false,
      getEntitlements,
    });
    for (const model of models) {
      await expect(admission.assert(model.id)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(admission.admits(model.id)).rejects.toThrow('awaits review');
    }
    expect(getEntitlements).not.toHaveBeenCalled();
  });

  it('restores AI access on approval, reapplies the hold on undo, and keeps manual restrictions', async () => {
    const user: Parameters<typeof createModelAdmission>[0]['user'] = {
      isModerated: false,
      riskScore: { reviewState: 'pending' },
    };
    const admission = createModelAdmission({ user, configs: [] });
    await expect(admission.assert('free')).rejects.toThrow('awaits review');
    user.riskScore = { reviewState: 'approved' };
    await expect(admission.assert('free')).resolves.toBeUndefined();
    user.riskScore = { reviewState: 'pending' };
    await expect(admission.assert('free')).rejects.toThrow('awaits review');
    user.riskScore = { reviewState: 'approved' };
    user.isModerated = true;
    await expect(admission.assert('free')).rejects.toThrow('disabled on your account by an administrator');
  });
});

describe('isUnpricedTextModel', () => {
  it('flags a text model with a missing or zero price that is not freeToRun', () => {
    expect(isUnpricedTextModel(unpriced)).toBe(true);
    expect(isUnpricedTextModel({ ...priced, pricing: { 1: { input: 0, output: 0 } } } as ModelInfo)).toBe(true);
    expect(isUnpricedTextModel(priced)).toBe(false);
    expect(isUnpricedTextModel(free)).toBe(false);
    expect(isUnpricedTextModel({ id: 'local', type: 'text', freeToRun: true } as unknown as ModelInfo)).toBe(false);
    expect(isUnpricedTextModel(image)).toBe(false);
  });
});

describe('loadModelConfigurations', () => {
  it('reads the setting and falls back to none on a read failure', async () => {
    const configs = [gated];
    await expect(loadModelConfigurations({ findOne: async () => ({ settingValue: configs }) } as any)).resolves.toBe(
      configs
    );
    await expect(loadModelConfigurations({ findOne: () => Promise.reject(new Error('x')) } as any)).resolves.toEqual(
      []
    );
  });
});

describe('loadModelConfigurations failure logging', () => {
  it('warns with the error and still returns no configs on a rejected read', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    const failure = new Error('db down');
    await expect(
      loadModelConfigurations({ findOne: () => Promise.reject(failure) } as unknown as Parameters<
        typeof loadModelConfigurations
      >[0])
    ).resolves.toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('read failed'), failure);
    warn.mockRestore();
  });
});

describe('free-tier model gate', () => {
  const allowlist = new Set(['priced']);
  const premium = { ...priced, id: 'premium' } as ModelInfo;
  const catalog = [priced, premium, image];
  const freeUser = (getEntitlements: () => Promise<string[]> = async () => ['base']) =>
    createModelAdmission({
      user: { tags: [] },
      configs: [],
      models: catalog,
      freeTierAllowedModels: allowlist,
      getEntitlements,
    });

  it('refuses a free account a text model outside the allowlist with model_requires_subscription', async () => {
    const err = await freeUser()
      .assert('premium')
      .catch(e => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.additionalInfo).toEqual({ errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE });
    expect(err.message).toContain('paid plan');
  });

  it('reports a paid-only model as not admitted, without throwing, so a fallback skips it', async () => {
    await expect(freeUser().admits('premium')).resolves.toBe(false);
  });

  it('admits a free account an allowlisted model', async () => {
    const admission = freeUser();
    await expect(admission.admits('priced')).resolves.toBe(true);
    await expect(admission.admits('img')).resolves.toBe(false);
  });

  it('gates an id missing from the catalog', async () => {
    await expect(freeUser().admits('not-in-catalog')).resolves.toBe(false);
  });

  it('admits a paid account every model', async () => {
    await expect(freeUser(async () => ['base', PAID_PLAN_ENTITLEMENT_KEY]).admits('premium')).resolves.toBe(true);
  });

  describe('a granted model', () => {
    const grantedTo = (id: string, overrides: Partial<Parameters<typeof createModelAdmission>[0]> = {}) =>
      createModelAdmission({
        user: { tags: [] },
        configs: [],
        models: [...catalog, unpriced, disabled],
        freeTierAllowedModels: allowlist,
        getEntitlements: async () => ['base'],
        grantedModelId: id,
        call: { feature: 'chat', viaApiKey: false },
        ...overrides,
      });

    it('admits exactly that model in web chat', async () => {
      await expect(grantedTo('premium').admits('premium')).resolves.toBe(true);
      await expect(grantedTo('other').admits('premium')).resolves.toBe(false);
      await expect(grantedTo('premium').admits('img')).resolves.toBe(false);
    });

    it('admits it to no API key call and no other feature', async () => {
      await expect(
        grantedTo('premium', { call: { feature: 'chat', viaApiKey: true } }).admits('premium')
      ).resolves.toBe(false);
      await expect(
        grantedTo('premium', { call: { feature: 'tts', viaApiKey: false } }).admits('premium')
      ).resolves.toBe(false);
      await expect(grantedTo('premium', { call: undefined }).admits('premium')).resolves.toBe(false);
    });

    it('keeps every other rule', async () => {
      await expect(grantedTo('disabled').admits('disabled')).resolves.toBe(false);
      const configs = [{ id: 'premium', enabled: true, allowedEntitlements: ['pro'] } as LLMModelConfig];
      await expect(grantedTo('premium', { configs }).admits('premium')).resolves.toBe(false);
      const off = [{ id: 'premium', enabled: false } as LLMModelConfig];
      await expect(grantedTo('premium', { configs: off }).admits('premium')).resolves.toBe(false);
    });
  });

  it('exempts admins and developers without resolving entitlements', async () => {
    const getEntitlements = vi.fn(async () => []);
    for (const user of [{ isAdmin: true }, { tags: ['Developer'] }]) {
      const admission = createModelAdmission({
        user,
        configs: [],
        models: catalog,
        freeTierAllowedModels: allowlist,
        getEntitlements,
      });
      await expect(admission.admits('premium')).resolves.toBe(true);
    }
    expect(getEntitlements).not.toHaveBeenCalled();
  });

  it('fails closed when entitlements cannot be resolved', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    await expect(freeUser(() => Promise.reject(new Error('db down'))).admits('premium')).resolves.toBe(false);
    warn.mockRestore();
  });

  it('answers a failed entitlement read with a retryable 503, not the subscription refusal, and logs once', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    const admission = freeUser(() => Promise.reject(new Error('db down')));
    const err = await admission.assert('premium').catch(e => e);
    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err.additionalInfo?.errorCode).not.toBe(MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE);
    expect(err.message).toContain('Please try again');
    await expect(admission.admits('premium')).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('still admits an allowlisted model when the entitlement read fails', async () => {
    const getEntitlements = vi.fn(() => Promise.reject(new Error('db down')));
    await expect(freeUser(getEntitlements).admits('priced')).resolves.toBe(true);
    expect(getEntitlements).not.toHaveBeenCalled();
  });

  it('lands a free user on an allowlisted fallback when the primary is paid-only', async () => {
    const text = (id: string) =>
      ({
        id,
        name: id,
        type: 'text',
        backend: ModelBackend.Anthropic,
        pricing: { 200_000: { input: 1e-6, output: 2e-6 } },
      }) as unknown as ModelInfo;
    const paidOnly = text('paid-only');
    const otherPaid = text('other-paid');
    const allowlisted = text('allowlisted');
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
    const admission = createModelAdmission({
      user: { tags: [] },
      configs: [],
      models: [paidOnly, otherPaid, allowlisted],
      freeTierAllowedModels: new Set(['allowlisted']),
      getEntitlements: async () => ['base'],
    });

    const result = await getLlmWithFallback(
      paidOnly,
      undefined,
      [paidOnly, otherPaid, allowlisted],
      { anthropic: 'valid-key' } as Record<string, string>,
      logger,
      { forceSwitch: true, isAdmitted: admission.admits }
    );

    expect(result?.model.id).toBe('allowlisted');
  });

  it('admits every model while the gate is off', async () => {
    const admission = createModelAdmission({ user: { tags: [] }, configs: [], models: catalog });
    await expect(admission.admits('premium')).resolves.toBe(true);
  });

  describe('with text models open', () => {
    const textOpen = Object.assign(new Set(['priced']), { textModelsOpen: true as const });
    const admission = () =>
      createModelAdmission({
        user: { tags: [] },
        configs: [],
        models: catalog,
        freeTierAllowedModels: textOpen,
        getEntitlements: async () => ['base'],
      });

    it('admits a free account an unlisted text model', async () => {
      await expect(admission().assert('premium')).resolves.toBeUndefined();
    });

    it('still requires a paid plan for an unlisted media model', async () => {
      await expect(admission().assert('img')).rejects.toMatchObject({
        additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE },
      });
    });

    it('gates an id the catalog does not report as text', async () => {
      await expect(admission().admits('not-in-catalog')).resolves.toBe(false);
      await expect(
        createModelAdmission({ user: { tags: [] }, configs: [], freeTierAllowedModels: textOpen }).admits('premium')
      ).resolves.toBe(false);
    });

    it('still refuses an unpriced text model while credits are enforced', async () => {
      const err = await createModelAdmission({
        user: { tags: [] },
        configs: [],
        models: [unpriced],
        enforceCredits: true,
        freeTierAllowedModels: textOpen,
      })
        .assert('unpriced')
        .catch(e => e);
      expect(err).toBeInstanceOf(ForbiddenError);
      expect(err.message).toContain('no price');
    });
  });
});

describe('free-tier media admission', () => {
  it.each(['image', 'video', 'speech-to-text'] as const)(
    'requires a paid plan for an unlisted %s model before any credits can be spent',
    async type => {
      const model = { ...image, id: `premium-${type}`, type } as ModelInfo;
      const allowedModels = new Set(['priced']);
      expect(isFreeTierModel(model.id, allowedModels)).toBe(false);
      const admission = createModelAdmission({
        user: {},
        configs: [],
        models: [model],
        freeTierAllowedModels: allowedModels,
        getEntitlements: async () => ['base'],
      });
      await expect(admission.admits(model.id)).resolves.toBe(false);
      await expect(admission.assert(model.id)).rejects.toMatchObject({
        additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE },
      });
      expect(isFreeTierModel(model.id, new Set([model.id]))).toBe(true);
      await expect(
        createModelAdmission({
          user: {},
          configs: [],
          models: [model],
          freeTierAllowedModels: new Set([model.id]),
        }).assert(model.id)
      ).resolves.toBeUndefined();
      await expect(
        createModelAdmission({
          user: {},
          configs: [],
          models: [model],
          freeTierAllowedModels: allowedModels,
          getEntitlements: async () => [PAID_PLAN_ENTITLEMENT_KEY],
        }).assert(model.id)
      ).resolves.toBeUndefined();
    }
  );
});

describe('loadFreeTierAllowedModels', () => {
  const adminSettings = {} as Parameters<typeof loadFreeTierAllowedModels>[0];

  it('is undefined while the gate is off', async () => {
    getSettingsMap.mockResolvedValueOnce({ freeTierModelGateEnabled: 'false' });
    await expect(loadFreeTierAllowedModels(adminSettings)).resolves.toBeUndefined();
  });

  it('returns only the allowlist while the gate is on, never the Default API Model', async () => {
    getSettingsMap.mockResolvedValueOnce({
      freeTierModelGateEnabled: 'true',
      freeTierAllowedModels: JSON.stringify(['cheap']),
      DefaultAPIModel: ChatModels.CLAUDE_5_5_OPUS,
    });
    await expect(loadFreeTierAllowedModels(adminSettings)).resolves.toEqual(new Set(['cheap']));
  });

  it('marks text models open only when the gate scope is media', async () => {
    getSettingsMap.mockResolvedValueOnce({
      freeTierModelGateEnabled: 'true',
      freeTierModelGateScope: 'media',
      freeTierAllowedModels: JSON.stringify(['cheap']),
    });
    const media = await loadFreeTierAllowedModels(adminSettings);
    expect(media).toEqual(new Set(['cheap']));
    expect(media?.textModelsOpen).toBe(true);

    getSettingsMap.mockResolvedValueOnce({ freeTierModelGateEnabled: 'true', freeTierModelGateScope: 'all' });
    expect((await loadFreeTierAllowedModels(adminSettings))?.textModelsOpen).toBeUndefined();
  });

  it('propagates a settings read failure instead of opening the gate', async () => {
    getSettingsMap.mockRejectedValueOnce(new Error('db down'));
    await expect(loadFreeTierAllowedModels(adminSettings)).rejects.toThrow('db down');
  });
});

describe('organization model policy', () => {
  const openai = { ...priced, id: 'gpt', backend: ModelBackend.OpenAI } as ModelInfo;
  const anthropic = { ...priced, id: 'claude', backend: ModelBackend.Anthropic } as ModelInfo;
  const catalog = [openai, anthropic];
  const policy = (p: Partial<OrgModelPolicy>): OrgModelPolicy => ({
    allowedProviders: null,
    allowedModels: null,
    allowedTools: null,
    ...p,
  });

  it('checks the actual provider for each call even when candidates share one model id', async () => {
    const admission = createModelAdmission({
      user: {},
      configs: [],
      orgModelPolicy: policy({ allowedProviders: [ModelBackend.OpenAI] }),
    });
    const id = 'gpt-4o-mini-tts';
    await expect(admission.admits(id, { orgModelBackend: null })).resolves.toBe(false);
    await expect(admission.assert(id, { orgModelBackend: null })).rejects.toMatchObject({
      additionalInfo: { errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE },
    });
    await expect(admission.admits(id, { orgModelBackend: ModelBackend.OpenAI })).resolves.toBe(true);
    await expect(
      admission.assert('future-openai-tts', { orgModelBackend: ModelBackend.OpenAI })
    ).resolves.toBeUndefined();
  });

  it('uses provider-only metadata without treating an absent catalog row as priced or free-tier text', async () => {
    const base = {
      user: {},
      configs: [],
      enforceCredits: true,
      orgModelPolicy: policy({ allowedProviders: [ModelBackend.OpenAI] }),
      getOrgModelBackend: () => ModelBackend.OpenAI,
    };
    await expect(createModelAdmission(base).assert('unknown')).resolves.toBeUndefined();
    const freeTierAllowedModels = Object.assign(new Set<string>(), { textModelsOpen: true as const });
    await expect(createModelAdmission({ ...base, freeTierAllowedModels }).assert('unknown')).rejects.toMatchObject({
      additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE },
    });
    await expect(createModelAdmission({ ...base, models: [disabled] }).assert('disabled')).rejects.toBeInstanceOf(
      BadRequestError
    );
    await expect(createModelAdmission({ ...base, models: [unpriced] }).assert('unpriced')).rejects.toThrow(
      'no price configured'
    );
  });

  it('refuses a model from a provider outside allowedProviders with org_model_not_allowed', async () => {
    const admission = createModelAdmission({
      user: {},
      configs: [],
      models: catalog,
      orgModelPolicy: policy({ allowedProviders: [ModelBackend.Anthropic] }),
    });
    const err = await admission.assert('gpt').catch(e => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.additionalInfo?.errorCode).toBe(ORG_MODEL_NOT_ALLOWED_ERROR_CODE);
    expect(isOrgModelNotAllowedError(err)).toBe(true);
    await expect(admission.assert('claude')).resolves.toBeUndefined();
  });

  it('refuses a model outside allowedModels', async () => {
    const admission = createModelAdmission({
      user: {},
      configs: [],
      models: catalog,
      orgModelPolicy: policy({ allowedModels: ['claude'] }),
    });
    expect(isOrgModelNotAllowedError(await admission.assert('gpt').catch(e => e))).toBe(true);
    await expect(admission.assert('claude')).resolves.toBeUndefined();
  });

  it('refuses a model with no catalog entry once a provider list is set', async () => {
    const admission = createModelAdmission({
      user: {},
      configs: [],
      models: catalog,
      orgModelPolicy: policy({ allowedProviders: [ModelBackend.OpenAI] }),
    });
    expect(isOrgModelNotAllowedError(await admission.assert('unknown-model').catch(e => e))).toBe(true);
  });

  it('admits() is false so a fallback chain moves on to an allowed model', async () => {
    const admission = createModelAdmission({
      user: {},
      configs: [],
      models: catalog,
      orgModelPolicy: policy({ allowedModels: ['claude'] }),
    });
    await expect(admission.admits('gpt')).resolves.toBe(false);
    await expect(admission.admits('claude')).resolves.toBe(true);
  });

  it('holds admins to the policy', async () => {
    const admission = createModelAdmission({
      user: { isAdmin: true },
      configs: [],
      models: catalog,
      orgModelPolicy: policy({ allowedModels: ['claude'] }),
    });
    expect(isOrgModelNotAllowedError(await admission.assert('gpt').catch(e => e))).toBe(true);
  });

  it('refuses every model for an invalid stored policy and admits all for null', async () => {
    const invalid = createModelAdmission({ user: {}, configs: [], models: catalog, orgModelPolicy: 'invalid' });
    expect(isOrgModelNotAllowedError(await invalid.assert('claude').catch(e => e))).toBe(true);
    const open = createModelAdmission({ user: {}, configs: [], models: catalog, orgModelPolicy: null });
    await expect(open.assert('gpt')).resolves.toBeUndefined();
  });

  it('applies provider restrictions to runtime local image checkpoints and refuses the image test provider', async () => {
    const localImages = createModelAdmission({
      user: {},
      configs: [],
      orgModelPolicy: policy({ allowedProviders: [ModelBackend.LocalImage] }),
    });
    await expect(localImages.assert('local-image/sd-xl')).resolves.toBeUndefined();
    await expect(localImages.assert('test-image')).rejects.toMatchObject({
      additionalInfo: { errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE },
    });
    const openaiOnly = createModelAdmission({
      user: {},
      configs: [],
      orgModelPolicy: policy({ allowedProviders: [ModelBackend.OpenAI] }),
    });
    await expect(openaiOnly.assert('local-image/sd-xl')).rejects.toMatchObject({
      additionalInfo: { errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE },
    });
  });

  it('resolves a media model backend without a catalog entry, so an allowed provider admits it', async () => {
    const admission = createModelAdmission({
      user: {},
      configs: [],
      orgModelPolicy: policy({ allowedProviders: [ModelBackend.OpenAI] }),
    });
    await expect(admission.assert('gpt-image-1')).resolves.toBeUndefined();
    await expect(admission.assert('tts-1')).resolves.toBeUndefined();
    expect(isOrgModelNotAllowedError(await admission.assert('flux-pro').catch(e => e))).toBe(true);
    expect(isOrgModelNotAllowedError(await admission.assert('music_v1').catch(e => e))).toBe(true);
  });

  it('admits the successor of an allowlisted retired model', async () => {
    const successor = {
      ...priced,
      id: 'global.anthropic.claude-sonnet-5-5',
      backend: ModelBackend.Bedrock,
    } as ModelInfo;
    const admission = createModelAdmission({
      user: {},
      configs: [],
      models: [successor],
      orgModelPolicy: policy({ allowedModels: ['us.anthropic.claude-3-7-sonnet-20250219-v1:0'] }),
    });
    await expect(admission.assert(successor.id)).resolves.toBeUndefined();
    expect(isOrgModelNotAllowedError(await admission.assert('gpt').catch(e => e))).toBe(true);
  });

  it('does not classify other refusals as the org policy refusal', async () => {
    const err = await createModelAdmission({ user: { tags: [] }, configs: [gated], getEntitlements: async () => [] })
      .assert('priced')
      .catch(e => e);
    expect(isOrgModelNotAllowedError(err)).toBe(false);
  });
});

describe('free-tier rules per feature', () => {
  const clip = { id: 'clip', type: 'image' } as unknown as ModelInfo;
  const text = { ...priced, id: 'text' } as ModelInfo;
  const customList: FreeTierFeatureAccess = { tts: { models: ['clip'], allowApiKey: false } };
  const modelListOnly: FreeTierFeatureAccess = { tts: { models: ['clip'] } };
  const inheritNoKeys: FreeTierFeatureAccess = { tts: { models: 'inherit', allowApiKey: false } };
  const admissionFor = (
    featureRules: FreeTierFeatureAccess | undefined,
    call?: FreeTierCall,
    {
      user = {},
      keys = ['base'],
      textModelsOpen = false,
    }: { user?: object; keys?: string[]; textModelsOpen?: boolean } = {}
  ) =>
    createModelAdmission({
      user,
      configs: [],
      models: [clip, text],
      freeTierAllowedModels: Object.assign(new Set(['listed']), { featureRules, textModelsOpen }),
      call,
      getEntitlements: async () => keys,
    });

  // Columns: listed (platform allowlist), clip (custom list only), text (open under the media scope only).
  it.each([
    ['no rules', undefined, 'tts', false, [true, false, false], [true, false, true]],
    ['no rules', undefined, 'tts', true, [true, false, false], [true, false, true]],
    ['a custom list', customList, 'tts', false, [false, true, false], [false, true, false]],
    ['a custom list', customList, 'tts', true, [false, false, false], [false, false, false]],
    ['a custom list', customList, 'music', true, [true, false, false], [true, false, true]],
    ['a custom list', customList, undefined, true, [true, false, false], [true, false, true]],
    ['an inherited list', inheritNoKeys, 'tts', false, [true, false, false], [true, false, true]],
    ['an inherited list', inheritNoKeys, 'tts', true, [false, false, false], [false, false, false]],
  ] as const)('with %s (%j), feature %s, API key %s', async (_label, rules, feature, viaApiKey, all, media) => {
    for (const [textModelsOpen, expected] of [
      [false, all],
      [true, media],
    ] as const) {
      const call = { feature, viaApiKey };
      const free = admissionFor(rules, call, { textModelsOpen });
      const paid = admissionFor(rules, call, { textModelsOpen, keys: [PAID_PLAN_ENTITLEMENT_KEY] });
      const admin = admissionFor(rules, call, { textModelsOpen, user: { isAdmin: true } });
      for (const [index, id] of ['listed', 'clip', 'text'].entries()) {
        await expect(free.admits(id)).resolves.toBe(expected[index]);
        await expect(paid.admits(id)).resolves.toBe(true);
        await expect(admin.admits(id)).resolves.toBe(true);
      }
    }
  });

  it('lets one check override the feature and key of the admission', async () => {
    const admission = admissionFor(customList, { feature: 'music', viaApiKey: true });
    await expect(admission.admits('clip')).resolves.toBe(false);
    await expect(admission.admits('clip', { feature: 'tts' })).resolves.toBe(false);
    await expect(admission.admits('clip', { feature: 'tts', viaApiKey: false })).resolves.toBe(true);
  });

  it.each([
    ['a browser session', inheritNoKeys, false, false, [], [], 'listed', true],
    ['an admin-scoped key', inheritNoKeys, true, false, [], [], 'listed', true],
    ['a key with no admin scope', inheritNoKeys, true, true, [], [], 'listed', false],
    ['a paid key owner', inheritNoKeys, true, true, [PAID_PLAN_ENTITLEMENT_KEY], [], 'listed', true],
    ['a developer key owner', inheritNoKeys, true, true, [], ['Developer'], 'listed', true],
    ['a key under a custom list', modelListOnly, true, true, [], [], 'listed', false],
    ['a key with no feature rule', {}, true, true, [], [], 'clip', true],
  ] as const)(
    'applies the configured feature rule for %s with a queued admin owner',
    async (_label, featureRules, viaApiKey, featureAdminRoleWithheld, keys, tags, id, allowed) => {
      const admission = createModelAdmission({
        user: { isAdmin: true, tags: [...tags] },
        configs: [],
        freeTierAllowedModels: Object.assign(new Set(['listed']), { featureRules }),
        call: { feature: 'tts', viaApiKey },
        featureAdminRoleWithheld,
        getEntitlements: async () => [...keys],
      });
      await expect(admission.admits(id)).resolves.toBe(allowed);
    }
  );

  it('names the API key for every model once the rule refuses keys, and the model otherwise', async () => {
    const refusal = (id: string, call: FreeTierCall) => admissionFor(customList, call).assert(id);
    for (const id of ['clip', 'text']) {
      await expect(refusal(id, { feature: 'tts', viaApiKey: true })).rejects.toMatchObject({
        message: expect.stringContaining('with an API key requires a paid plan'),
        additionalInfo: {
          errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
          reason: 'api_key_requires_subscription',
        },
      });
    }
    for (const call of [
      { feature: 'tts', viaApiKey: false },
      { feature: 'music', viaApiKey: true },
    ] as const) {
      const error = await refusal('text', call).catch(e => e);
      expect(error.message).toContain('Model "text" requires a paid plan');
      expect(error.additionalInfo).toEqual({ errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE });
    }
  });

  it('answers a failed entitlement read on a rule refusal with a retryable 503', async () => {
    const admission = createModelAdmission({
      user: {},
      configs: [],
      freeTierAllowedModels: Object.assign(new Set(['clip']), { featureRules: inheritNoKeys }),
      call: { feature: 'tts', viaApiKey: true },
      getEntitlements: async () => {
        throw new Error('db down');
      },
    });
    await expect(admission.assert('clip')).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('loads the rules with the allowlist, and none for an empty setting or a closed gate', async () => {
    const adminSettings = {} as Parameters<typeof loadFreeTierAllowedModels>[0];
    const load = (settings: Record<string, string>) => {
      getSettingsMap.mockResolvedValueOnce({ freeTierModelGateEnabled: 'true', ...settings });
      return loadFreeTierAllowedModels(adminSettings);
    };
    const stored = JSON.stringify(customList);
    expect((await load({ freeTierFeatureAccess: stored }))?.featureRules).toEqual(customList);
    expect((await load({ freeTierFeatureAccess: stored, freeTierModelGateScope: 'media' }))?.textModelsOpen).toBe(true);
    expect((await load({ freeTierFeatureAccess: '{}' }))?.featureRules).toBeUndefined();
    expect((await load({}))?.featureRules).toBeUndefined();
    expect(await load({ freeTierFeatureAccess: stored, freeTierModelGateEnabled: 'false' })).toBeUndefined();
  });
});

describe('models blocked for free API use', () => {
  const text = (id: string, overrides: Partial<ModelInfo> = {}) =>
    ({ ...priced, id, name: id, backend: ModelBackend.Anthropic, ...overrides }) as ModelInfo;
  const blocked = 'claude-fable-5-2';
  const catalog = [text(blocked), text('claude-haiku-5-5'), text('claude-opus-5')];
  const viaKey: FreeTierCall = { feature: 'chat', viaApiKey: true };
  const viaSession: FreeTierCall = { feature: 'chat', viaApiKey: false, directApi: true };
  const openings = {
    'the allowlist': { listed: [blocked, 'claude-haiku-5-5'] },
    'open text models': { listed: ['claude-haiku-5-5'], textModelsOpen: true },
    'a custom chat list': { listed: [], featureRules: { chat: { models: [blocked, 'claude-haiku-5-5'] } } },
  };
  type Opening = { listed: string[]; textModelsOpen?: boolean; featureRules?: FreeTierFeatureAccess };
  const admissionFor = (
    { listed, ...rest }: Opening,
    {
      call = viaKey,
      user = {},
      keys = ['base'],
      ...input
    }: Partial<Parameters<typeof createModelAdmission>[0]> & { keys?: string[] } = {}
  ) =>
    createModelAdmission({
      user,
      configs: [],
      models: catalog,
      freeTierAllowedModels: Object.assign(new Set(listed), { ...rest, apiBlockedModels: ['claude-fable-*'] }),
      call,
      getEntitlements: async () => keys,
      ...input,
    });

  describe.each(Object.entries<Opening>(openings))('with the model opened by %s', (_label, opening) => {
    it('refuses it to an API key call and leaves the other models open', async () => {
      const admission = admissionFor(opening);
      const error = await admission.assert(blocked).catch(e => e);
      expect(error).toBeInstanceOf(ForbiddenError);
      expect(error.message).toBe(
        `Model "${blocked}" is not available to free accounts through the API. Buy any credits or upgrade your plan to use it, or choose another model.`
      );
      expect(error.additionalInfo).toEqual({
        errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
        reason: 'api_key_model_requires_subscription',
      });
      expect(isApiKeyModelRequiresSubscriptionError(error)).toBe(true);
      expect(isApiKeyRequiresSubscriptionError(error)).toBe(false);
      await expect(admission.admits('claude-haiku-5-5')).resolves.toBe(true);
    });

    it('refuses it to a signed-in completions call and leaves the other models open', async () => {
      const admission = admissionFor(opening, { call: viaSession });
      const error = await admission.assert(blocked).catch(e => e);
      expect(error).toBeInstanceOf(ForbiddenError);
      expect(error.message).toBe(
        `Model "${blocked}" is not available to free accounts through the completions API, which the CLI and the Desktop app use. You can still use it in web chat. Buy any credits or upgrade your plan to use it here, or choose another model.`
      );
      expect(error.additionalInfo).toEqual({
        errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
        reason: 'api_key_model_requires_subscription',
      });
      await expect(admission.admits('claude-haiku-5-5')).resolves.toBe(true);
    });

    it('gives a key call to the completions endpoint the key message', async () => {
      await expect(admissionFor(opening, { call: { ...viaKey, directApi: true } }).assert(blocked)).rejects.toThrow(
        'through the API'
      );
    });

    it('admits it in web chat', async () => {
      await expect(
        admissionFor(opening, { call: { feature: 'chat', viaApiKey: false } }).admits(blocked)
      ).resolves.toBe(true);
      await expect(admissionFor(opening, { call: { feature: 'chat' } }).admits(blocked)).resolves.toBe(true);
    });

    it.each([
      ['a paid account', { keys: [PAID_PLAN_ENTITLEMENT_KEY] }],
      ['an admin', { user: { isAdmin: true } }],
      ['a developer', { user: { tags: ['Developer'] } }],
    ])('admits it for %s with an API key or signed in', async (_who, input) => {
      await expect(admissionFor(opening, input).admits(blocked)).resolves.toBe(true);
      await expect(admissionFor(opening, { ...input, call: viaSession }).admits(blocked)).resolves.toBe(true);
    });
  });

  it('gives the same reason when the model is not on the allowlist either', async () => {
    await expect(admissionFor({ listed: ['claude-haiku-5-5'] }).assert(blocked)).rejects.toMatchObject({
      additionalInfo: { reason: 'api_key_model_requires_subscription' },
    });
  });

  it('does not point a signed-in call at web chat for a model that is closed there too', async () => {
    const error = await admissionFor({ listed: ['claude-haiku-5-5'] }, { call: viaSession })
      .assert(blocked)
      .catch(e => e);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect(error.message).not.toContain('web chat');
    expect(error.additionalInfo).toEqual({ errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE });
  });

  it('does not apply the no-API-key rule of the feature to a signed-in call', async () => {
    const opening = { listed: ['claude-haiku-5-5'], featureRules: { chat: { allowApiKey: false } } };
    await expect(admissionFor(opening, { call: viaSession }).admits('claude-haiku-5-5')).resolves.toBe(true);
    await expect(admissionFor(opening).admits('claude-haiku-5-5')).resolves.toBe(false);
  });

  it('keeps the feature refusal when the feature takes no API key calls at all', async () => {
    const admission = admissionFor({ listed: [blocked], featureRules: { chat: { allowApiKey: false } } });
    await expect(admission.assert(blocked)).rejects.toMatchObject({
      additionalInfo: { reason: 'api_key_requires_subscription' },
    });
  });

  it('holds queued work of a key without the admin scope to the list', async () => {
    const user = { isAdmin: true };
    const queued = (input: object) => admissionFor(openings['the allowlist'], { user, ...input }).admits(blocked);
    await expect(queued({ featureAdminRoleWithheld: true })).resolves.toBe(false);
    await expect(queued({ featureAdminRoleWithheld: false })).resolves.toBe(true);
    await expect(queued({ featureAdminRoleWithheld: true, keys: [PAID_PLAN_ENTITLEMENT_KEY] })).resolves.toBe(true);
  });

  it('answers a failed entitlement read with a retryable 503', async () => {
    const warn = vi.spyOn(Logger, 'warn').mockImplementation(() => {});
    const admission = admissionFor(openings['the allowlist'], {
      getEntitlements: () => Promise.reject(new Error('db down')),
    });
    await expect(admission.assert(blocked)).rejects.toBeInstanceOf(ServiceUnavailableError);
    warn.mockRestore();
  });

  it('is skipped by fallback selection in favour of a model that is not blocked', async () => {
    const primary = text('primary');
    const candidates = [primary, text(blocked), text('claude-haiku-5-5')];
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
    const fallbackWith = async (call: FreeTierCall) => {
      const admission = admissionFor({ listed: [], textModelsOpen: true }, { call, models: candidates });
      const result = await getLlmWithFallback(
        primary,
        blocked,
        candidates,
        { anthropic: 'valid-key' } as Record<string, string>,
        logger,
        { forceSwitch: true, isAdmitted: admission.admits }
      );
      return result?.model.id;
    };
    await expect(fallbackWith({ feature: 'chat', viaApiKey: false })).resolves.toBe(blocked);
    await expect(fallbackWith(viaKey)).resolves.toBe('claude-haiku-5-5');
  });

  it('locks the model in lists for API callers only', () => {
    const allowed = Object.assign(new Set<string>(), { textModelsOpen: true, apiBlockedModels: ['claude-fable-*'] });
    expect(isFreeTierListedModel(text(blocked), allowed, { viaApiKey: true })).toBe(false);
    expect(isFreeTierListedModel(text(blocked), allowed, { directApi: true })).toBe(false);
    expect(isFreeTierListedModel(text(blocked), allowed, { viaApiKey: false, directApi: false })).toBe(true);
    expect(isFreeTierListedModel(text(blocked), allowed)).toBe(true);
  });

  it('locks a listed image model for key callers, not for a signed-in client', () => {
    const image = text('claude-fable-image', { type: 'image' });
    const allowed = Object.assign(new Set([image.id]), { apiBlockedModels: ['claude-fable-*'] });
    expect(isFreeTierListedModel(image, allowed, { viaApiKey: true })).toBe(false);
    expect(isFreeTierListedModel(image, allowed, { directApi: true })).toBe(true);
  });

  describe('loading', () => {
    const adminSettings = {} as Parameters<typeof loadFreeTierAllowedModels>[0];
    const load = async (stored?: string) => {
      getSettingsMap.mockResolvedValueOnce({
        freeTierModelGateEnabled: 'true',
        ...(stored !== undefined && { freeTierApiBlockedModels: stored }),
      });
      return (await loadFreeTierAllowedModels(adminSettings))?.apiBlockedModels;
    };
    const defaults = ['claude-fable-*', 'claude-mythos-*', 'gpt-*-astra*'];

    it('reads the stored list, and an empty one as no block', async () => {
      await expect(load('["claude-opus-*"]')).resolves.toEqual(['claude-opus-*']);
      await expect(load('[]')).resolves.toBeUndefined();
    });

    it.each([undefined, '', 'not json', '{}', 'null', '["*"]', '[1]'])(
      'uses the default list for a stored %j',
      async stored => {
        await expect(load(stored)).resolves.toEqual(defaults);
      }
    );

    it('asks for the setting by name', async () => {
      await load();
      expect(getSettingsMap.mock.lastCall?.[1].names).toContain('freeTierApiBlockedModels');
    });
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FREE_TIER_FEATURES, MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE, type FreeTierFeature } from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  user: vi.fn(),
  imageServices: {} as Record<string, unknown>,
  dailyLimits: {} as Record<string, unknown>,
  spendFor: vi.fn(),
}));

vi.mock('sst', () => {
  const stub: object = new Proxy({}, { get: (_, key) => (key === 'then' ? undefined : `mock-${String(key)}`) });
  return { Resource: new Proxy({}, { get: () => stub }) };
});
vi.mock('../utils/storage/index', () => ({ getFilesStorage: vi.fn(), getGeneratedImageStorage: vi.fn() }));
vi.mock('@bike4mind/services/llm/ImageGeneration', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm/ImageGeneration')>()),
  ImageGenerationService: class {
    constructor(options: { assertModelAdmission: unknown; assertDailyLimit: unknown }) {
      mocks.imageServices.generation = options.assertModelAdmission;
      mocks.dailyLimits.generation = options.assertDailyLimit;
    }
  },
}));
vi.mock('@bike4mind/services/llm/ImageEdit', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/services/llm/ImageEdit')>()),
  ImageEditService: class {
    constructor(options: { assertModelAdmission: unknown; assertDailyLimit: unknown }) {
      mocks.imageServices.edit = options.assertModelAdmission;
      mocks.dailyLimits.edit = options.assertDailyLimit;
    }
  },
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/auth/UserModel')>()),
  userRepository: { findById: mocks.user },
}));
vi.mock('@bike4mind/database/models/billing/UsageEventModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/billing/UsageEventModel')>()),
  usageEventRepository: { findDailySpendByUserForFeatures: mocks.spendFor },
}));
vi.mock('../utils/userRateTier', () => ({ resolveUserRateTier: async () => 'free' }));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/ops/AdminSettingsModel')>()),
  adminSettingsRepository: { findOne: async () => null },
}));
vi.mock('../billing/userLimitEvents', async importOriginal => ({
  ...(await importOriginal<typeof import('../billing/userLimitEvents')>()),
  recordPaidPlanRefusal: vi.fn(),
  recordUserLimitEvent: vi.fn(),
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: mocks.settings,
}));
vi.mock('../entitlements/index', () => ({ getUserEntitlements: async () => ['base'] }));

import { getImageEdit } from '../imageGenerations/imageEdit';
import { getImageGeneration } from '../imageGenerations/imageGeneration';
import { getCreateSoundEffectJobDeps, getCreateSpeechJobDeps } from './audioJobWiring';
import { getCreateImageJobsDeps, getCreateMusicJobDeps, getCreateVideoJobDeps } from './wiring';

type Assert = ReturnType<typeof getCreateSpeechJobDeps>['assertModelAdmission'];

const wired: [string, FreeTierFeature, () => Assert][] = [
  ['speech jobs', 'tts', () => getCreateSpeechJobDeps().assertModelAdmission],
  ['sound effect jobs', 'soundEffects', () => getCreateSoundEffectJobDeps().assertModelAdmission],
  ['music jobs', 'music', () => getCreateMusicJobDeps().assertModelAdmission],
  ['video jobs', 'video', () => getCreateVideoJobDeps().assertModelAdmission],
  ['image jobs', 'image', () => getCreateImageJobsDeps().assertModelAdmission],
  ['image generation', 'image', () => (getImageGeneration(), mocks.imageServices.generation as Assert)],
  ['image edits', 'image', () => (getImageEdit(), mocks.imageServices.edit as Assert)],
];
const refused = { statusCode: 403, additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE } };
const store = (rules: object) =>
  mocks.settings.mockResolvedValue({
    freeTierModelGateEnabled: 'true',
    freeTierAllowedModels: '["listed"]',
    freeTierFeatureAccess: JSON.stringify(rules),
  });

describe('free-tier feature bound to each media service', () => {
  beforeEach(() => {
    mocks.user.mockResolvedValue({ id: 'user-1' });
    store(Object.fromEntries(FREE_TIER_FEATURES.map(f => [f, { models: [`only-${f}`], allowApiKey: false }])));
  });

  it.each(wired)('%s follow the %s rule and no other', async (_name, feature, getAssert) => {
    const assert = getAssert();
    await expect(assert('user-1', `only-${feature}`)).resolves.toBeUndefined();
    for (const other of FREE_TIER_FEATURES.filter(f => f !== feature)) {
      await expect(assert('user-1', `only-${other}`)).rejects.toMatchObject(refused);
    }
    await expect(assert('user-1', `only-${feature}`, false, null, undefined, true)).rejects.toMatchObject(refused);
  });

  it.each(wired)('%s keep the platform allowlist without rules', async (_name, _feature, getAssert) => {
    store({});
    await expect(getAssert()('user-1', 'listed', false, null, undefined, true)).resolves.toBeUndefined();
    await expect(getAssert()('user-1', 'unlisted')).rejects.toMatchObject(refused);
  });

  it('judges an alternate speech vendor under the tts rule', async () => {
    const { isModelAdmitted } = getCreateSpeechJobDeps();
    await expect(isModelAdmitted('user-1', 'only-tts')).resolves.toBe(true);
    await expect(isModelAdmitted('user-1', 'only-tts', false, null, undefined, true)).resolves.toBe(false);
    await expect(isModelAdmitted('user-1', 'only-soundEffects')).resolves.toBe(false);
  });

  it('applies the scoped key rule to audio jobs and speech fallback models for a promoted mission owner', async () => {
    mocks.user.mockResolvedValue({ id: 'user-1', isAdmin: true });
    const speech = getCreateSpeechJobDeps(true);
    const sound = getCreateSoundEffectJobDeps(true);
    await expect(speech.assertModelAdmission('user-1', 'only-tts', false, null, undefined, true)).rejects.toMatchObject(
      refused
    );
    await expect(speech.isModelAdmitted('user-1', 'only-tts', false, null, undefined, true)).resolves.toBe(false);
    await expect(
      sound.assertModelAdmission('user-1', 'only-soundEffects', false, null, undefined, true)
    ).rejects.toMatchObject(refused);
    await expect(
      getCreateSpeechJobDeps(false).assertModelAdmission('user-1', 'only-tts', false, null, undefined, true)
    ).resolves.toBeUndefined();
  });

  it('refuses speech while only the voice rule opens the vendor', async () => {
    store({ voiceConversation: { models: ['elevenlabs'], allowApiKey: false } });
    await expect(getCreateSpeechJobDeps().assertModelAdmission('user-1', 'elevenlabs')).rejects.toMatchObject(refused);
  });
});

type DailyCheck = (userId: string, organizationId: string | null) => Promise<unknown>;
const fromJob =
  (deps: () => Pick<ReturnType<typeof getCreateSpeechJobDeps>, 'checkDailySpendCap'>): DailyCheck =>
  async (userId, billingOrganizationId) => {
    const refusal = await deps().checkDailySpendCap!({ userId, billingOrganizationId });
    if (refusal) throw new Error(refusal.message);
  };

describe('free-tier daily limit bound to each media service', () => {
  const limited: [string, FreeTierFeature, () => DailyCheck, string[]][] = [
    ['speech jobs', 'tts', () => fromJob(getCreateSpeechJobDeps), ['text_to_speech']],
    ['sound effect jobs', 'soundEffects', () => fromJob(getCreateSoundEffectJobDeps), ['sound_effects']],
    ['music jobs', 'music', () => fromJob(getCreateMusicJobDeps), ['music_generation']],
    ['video jobs', 'video', () => fromJob(getCreateVideoJobDeps), ['video_generation']],
    ['image jobs', 'image', () => fromJob(getCreateImageJobsDeps), ['image_generation', 'image_edit']],
    [
      'image generation',
      'image',
      () => (getImageGeneration(), mocks.dailyLimits.generation as DailyCheck),
      ['image_generation', 'image_edit'],
    ],
    [
      'image edits',
      'image',
      () => (getImageEdit(), mocks.dailyLimits.edit as DailyCheck),
      ['image_generation', 'image_edit'],
    ],
  ];
  const storeRules = (rules: object) =>
    mocks.settings.mockResolvedValue({
      enforceCredits: 'true',
      freeTierDailySpendCapCredits: '0',
      freeTierDailySystemCostCapUsd: '0',
      freeTierFeatureAccess: JSON.stringify(rules),
    });

  beforeEach(() => {
    mocks.spendFor.mockReset().mockResolvedValue(20);
  });

  it.each(limited)('%s follow the %s limit and no other', async (_name, feature, getCheck, usage) => {
    storeRules({ [feature]: { dailyLimit: 20 } });
    await expect(getCheck()('user-1', null)).rejects.toThrow(/^Daily free-tier .* limit reached/);
    expect(mocks.spendFor).toHaveBeenCalledWith('user-1', expect.any(Date), usage);
    await expect(getCheck()('user-1', 'org-1')).resolves.toBeUndefined();

    mocks.spendFor.mockClear();
    const others = FREE_TIER_FEATURES.filter(f => f !== feature && f !== 'voiceConversation');
    storeRules(Object.fromEntries(others.map(f => [f, { dailyLimit: 1 }])));
    await expect(getCheck()('user-1', null)).resolves.toBeUndefined();
    storeRules({});
    await expect(getCheck()('user-1', null)).resolves.toBeUndefined();
    expect(mocks.spendFor).not.toHaveBeenCalled();
  });
});

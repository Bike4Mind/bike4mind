vi.mock('./reserveRequestCredits', () => ({ reserveRequestCredits: vi.fn() }));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  MUSIC_MODEL_IDS,
  ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
  PAID_PLAN_ENTITLEMENT_KEY,
  VIDEO_MODEL_IDS,
} from '@bike4mind/common';

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  entitlements: vi.fn(),
  settings: vi.fn(),
  org: vi.fn(),
}));
vi.mock('@bike4mind/database/models/auth/UserModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/auth/UserModel')>()),
  userRepository: { findById: mocks.user },
}));
vi.mock('@bike4mind/database/models/infra/ops/AdminSettingsModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/ops/AdminSettingsModel')>()),
  adminSettingsRepository: { findOne: async () => null },
}));
vi.mock('@bike4mind/database/models/infra/admin/OrganizationModel', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/database/models/infra/admin/OrganizationModel')>()),
  organizationRepository: { findById: mocks.org },
}));
vi.mock('@bike4mind/database/models/billing/UserLimitEventModel', () => ({
  userLimitEventRepository: { record: vi.fn() },
}));
vi.mock('@bike4mind/utils/settings', async importOriginal => ({
  ...(await importOriginal<typeof import('@bike4mind/utils/settings')>()),
  getSettingsMap: mocks.settings,
}));
vi.mock('../entitlements/index', () => ({ getUserEntitlements: mocks.entitlements }));
import { createModelAdmission } from './modelAdmission';
import { listUsableMusicModels, type MusicModelAvailabilityDeps } from '../musicGenerations/listUsableMusicModels';
import { listUsableVideoModels, type VideoModelAvailabilityDeps } from '../videoGenerations/listUsableVideoModels';
import {
  assertMediaModelAdmission,
  filterAdmittedMediaModels,
  isMediaModelAdmitted,
  mediaModelAdmissionFor,
} from './assertMediaModelAdmission';

describe('media model admission', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue({ id: 'user-1', currentCredits: 10_000 });
    mocks.entitlements.mockResolvedValue(['base']);
    mocks.settings.mockResolvedValue({
      freeTierModelGateEnabled: 'true',
      freeTierAllowedModels: '["cheap-text"]',
      enforceCredits: 'true',
    });
  });

  it.each(['image-model', 'video-model', 'music_v1', 'eleven_text_to_sound_v2', 'tts-1', 'gpt-realtime-1.5'])(
    'refuses a free account with credits from %s with the existing paid-plan code',
    async modelId => {
      await expect(assertMediaModelAdmission('user-1', modelId)).rejects.toMatchObject({
        additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE },
      });
      expect(mocks.user).toHaveBeenCalledWith('user-1');
    }
  );

  it('uses a loaded user document without re-fetching it', async () => {
    const user = { id: 'user-1', currentCredits: 10_000 } as Parameters<typeof filterAdmittedMediaModels>[0];
    await expect(assertMediaModelAdmission(user, 'image-model')).rejects.toMatchObject({
      additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE },
    });
    expect(mocks.user).not.toHaveBeenCalled();
  });

  it('filters video/music picker choices with the same admission rule', async () => {
    const models = [{ id: 'music_v1' }, { id: 'video-model' }];
    const user = { id: 'user-1' } as Parameters<typeof filterAdmittedMediaModels>[0];
    expect(await filterAdmittedMediaModels(user, models)).toEqual([]);
    mocks.settings.mockResolvedValue({
      freeTierModelGateEnabled: 'true',
      freeTierAllowedModels: '["music_v1"]',
    });
    expect(await filterAdmittedMediaModels(user, models)).toEqual([{ id: 'music_v1' }]);
  });

  it('preserves an API key caller whose admin role was withheld on the request', async () => {
    mocks.user.mockImplementation(async () => ({ id: 'user-1', isAdmin: true, currentCredits: 10_000 }));
    await expect(assertMediaModelAdmission('user-1', 'image-model', true)).rejects.toMatchObject({
      additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE },
    });
    await expect(assertMediaModelAdmission('user-1', 'image-model', false)).resolves.toBeUndefined();
  });

  it('allows the same media model with a paid plan', async () => {
    mocks.entitlements.mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
    await expect(assertMediaModelAdmission('user-1', 'image-model')).resolves.toBeUndefined();
  });

  it('applies the billing organization model policy when an org id is given', async () => {
    mocks.entitlements.mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
    mocks.org.mockResolvedValue({ id: 'org-1', modelPolicy: { allowedModels: ['video-model'] } });
    await expect(assertMediaModelAdmission('user-1', 'image-model', false, 'org-1')).rejects.toMatchObject({
      additionalInfo: { errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE },
    });
    expect(mocks.org).toHaveBeenCalledWith('org-1');
    await expect(assertMediaModelAdmission('user-1', 'video-model', false, 'org-1')).resolves.toBeUndefined();
    await expect(assertMediaModelAdmission('user-1', 'image-model', false, null)).resolves.toBeUndefined();
  });

  it('admits an allowed provider media model under a provider allowlist and refuses the others', async () => {
    mocks.entitlements.mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
    mocks.org.mockResolvedValue({ id: 'org-1', modelPolicy: { allowedProviders: ['openai'] } });
    for (const modelId of ['gpt-image-1', 'tts-1-hd', 'gpt-4o-mini-tts']) {
      await expect(assertMediaModelAdmission('user-1', modelId, false, 'org-1')).resolves.toBeUndefined();
    }
    for (const modelId of ['flux-pro', 'music_v1', 'eleven_text_to_sound_v2']) {
      await expect(assertMediaModelAdmission('user-1', modelId, false, 'org-1')).rejects.toMatchObject({
        additionalInfo: { errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE },
      });
    }
    const user = { id: 'user-1' } as Parameters<typeof filterAdmittedMediaModels>[0];
    mocks.org.mockResolvedValue({ id: 'org-1', modelPolicy: { allowedProviders: ['xai'] } });
    const videos = [{ id: 'grok-imagine-video-1.5' }, { id: 'flux-3-video' }];
    expect(await filterAdmittedMediaModels(user, videos, 'org-1')).toEqual([{ id: 'grok-imagine-video-1.5' }]);
  });

  it('judges an org provider allowlist by the dispatch vendor when one is given', async () => {
    mocks.entitlements.mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
    mocks.org.mockResolvedValue({ id: 'org-1', modelPolicy: { allowedProviders: ['openai'] } });
    // An OpenAI model id sent to a vendor outside ModelBackend (null) is refused, whatever its id suggests.
    await expect(assertMediaModelAdmission('user-1', 'gpt-4o-mini-tts', false, 'org-1', null)).rejects.toMatchObject({
      additionalInfo: { errorCode: ORG_MODEL_NOT_ALLOWED_ERROR_CODE },
    });
    expect(await isMediaModelAdmitted('user-1', 'gpt-4o-mini-tts', false, 'org-1', null)).toBe(false);
    expect(await isMediaModelAdmitted('user-1', 'gpt-4o-mini-tts', false, 'org-1')).toBe(true);
    expect(await isMediaModelAdmitted('user-1', 'eleven_multilingual_v2', false, 'org-1', null)).toBe(false);
  });

  it('fails closed with a retryable error if plan lookup fails', async () => {
    mocks.entitlements.mockRejectedValue(new Error('unavailable'));
    await expect(assertMediaModelAdmission('user-1', 'image-model')).rejects.toMatchObject({ statusCode: 503 });
  });

  it('admits Gemini music consistently in job admission and picker filtering', async () => {
    mocks.entitlements.mockResolvedValue([PAID_PLAN_ENTITLEMENT_KEY]);
    mocks.org.mockResolvedValue({ id: 'org-1', modelPolicy: { allowedProviders: ['gemini'] } });
    const user = { id: 'user-1' } as Parameters<typeof filterAdmittedMediaModels>[0];
    await expect(assertMediaModelAdmission(user, 'lyria-3.5', false, 'org-1')).resolves.toBeUndefined();
    expect(
      await filterAdmittedMediaModels(
        user,
        [{ id: 'lyria-3.5' }, { id: 'lyria-3-clip-preview' }, { id: 'music_v2_5' }, { id: 'test-music' }],
        'org-1'
      )
    ).toEqual([{ id: 'lyria-3.5' }, { id: 'lyria-3-clip-preview' }]);
  });
});

describe('media model admission under a feature rule', () => {
  const user = { id: 'user-1' } as Parameters<typeof filterAdmittedMediaModels>[0];
  const refused = { additionalInfo: { errorCode: MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE } };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue(user);
    mocks.entitlements.mockResolvedValue(['base']);
    mocks.settings.mockResolvedValue({
      freeTierModelGateEnabled: 'true',
      freeTierAllowedModels: '["cheap-text"]',
      freeTierFeatureAccess: '{"music":{"models":["music_v1"],"allowApiKey":false}}',
    });
  });

  it('binds the feature, and refuses an API key call the rule closes', async () => {
    const music = mediaModelAdmissionFor('music');
    await expect(music.assert('user-1', 'music_v1')).resolves.toBeUndefined();
    await expect(music.assert('user-1', 'music_v1', false, null, undefined, true)).rejects.toMatchObject(refused);
    await expect(music.isAdmitted('user-1', 'music_v1')).resolves.toBe(true);
    await expect(music.isAdmitted('user-1', 'music_v1', false, null, undefined, true)).resolves.toBe(false);

    const video = mediaModelAdmissionFor('video');
    await expect(video.assert('user-1', 'music_v1')).rejects.toMatchObject(refused);
    await expect(video.isAdmitted('user-1', 'music_v1')).resolves.toBe(false);
  });

  it('applies the rule to a listing only when the feature is named', async () => {
    const models = [{ id: 'music_v1' }, { id: 'cheap-text' }];
    expect(await filterAdmittedMediaModels(user, models)).toEqual([{ id: 'cheap-text' }]);
    expect(await filterAdmittedMediaModels(user, models, null, { feature: 'music' })).toEqual([{ id: 'music_v1' }]);
    expect(await filterAdmittedMediaModels(user, models, null, { feature: 'music', viaApiKey: true })).toEqual([]);
  });

  const usableDeps = {
    providers: { get: () => ({}) },
    getSettings: async () => ({
      musicGeneration: { enabledModels: Object.fromEntries(MUSIC_MODEL_IDS.map(id => [id, true])) },
      videoGeneration: { enabledModels: Object.fromEntries(VIDEO_MODEL_IDS.map(id => [id, true])) },
    }),
    resolveApiKey: async () => 'k',
  };
  const listings = {
    music: () => listUsableMusicModels('user-1', usableDeps as unknown as MusicModelAvailabilityDeps),
    video: () => listUsableVideoModels('user-1', usableDeps as unknown as VideoModelAvailabilityDeps),
  };

  it.each(
    (['music', 'video'] as const).flatMap(feature =>
      [{}, { models: 'custom' }, { allowApiKey: false }, { models: 'custom', allowApiKey: false }].map(rule => ({
        feature,
        rule,
      }))
    )
  )('lists the $feature models a job may use under $rule', async ({ feature, rule }) => {
    mocks.settings.mockResolvedValue({ freeTierModelGateEnabled: 'false' });
    const all = (await listings[feature]()).map(model => model.id);
    expect(all.length).toBeGreaterThan(1);
    const [first, ...rest] = all;
    mocks.settings.mockResolvedValue({
      freeTierModelGateEnabled: 'true',
      freeTierAllowedModels: JSON.stringify([first]),
      freeTierFeatureAccess: JSON.stringify({ [feature]: { ...rule, ...('models' in rule && { models: rest }) } }),
    });

    const listed = (await listings[feature]()).map(({ id }) => ({ id }));
    for (const viaApiKey of [false, true]) {
      const offered = await filterAdmittedMediaModels(user, listed, null, { feature, viaApiKey });
      const admitted: string[] = [];
      for (const id of all) {
        const verdict = mediaModelAdmissionFor(feature).isAdmitted('user-1', id, false, null, undefined, viaApiKey);
        if (await verdict) admitted.push(id);
      }
      expect(offered.map(model => model.id)).toEqual(admitted);
      if (!viaApiKey) expect(listed).toEqual(offered);
    }
  });

  it('keeps the platform allowlist for a two-argument admission', async () => {
    const admission = await createModelAdmission(user, undefined);
    await expect(admission.admits('music_v1')).resolves.toBe(false);
    await expect(admission.admits('cheap-text')).resolves.toBe(true);
  });
});

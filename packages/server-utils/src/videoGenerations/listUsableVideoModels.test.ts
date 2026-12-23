import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  usdToCredits,
  VIDEO_MODEL_CATALOG,
  VIDEO_MODEL_STRENGTHS,
  VideoModelSchema,
  type VideoModelId,
  type VideoProviderId,
} from '@bike4mind/common';
import { createVideoProviderRegistry, TestVideoProvider, type VideoProvider } from '@bike4mind/utils/videoProviders';
import { EXPIRED_API_KEY } from '@bike4mind/auth/apiKeyService';
vi.mock('../billing/assertMediaModelAdmission', () => ({ isMediaModelAdmitted: vi.fn() }));

import { isMediaModelAdmitted } from '../billing/assertMediaModelAdmission';
import { hasUsableKey, listUsableVideoModels, toPublicVideoModel } from './listUsableVideoModels';

// The real Gemini adapter is registered by a later task; the listing only needs a provider that serves its catalog model.
const fakeGemini = (): VideoProvider => ({
  mode: 'async',
  id: 'gemini-omni',
  models: ['gemini-omni-1.1-flash'],
  submit: vi.fn(),
  poll: vi.fn(),
  fetchOutput: vi.fn(),
});

const fakeVeo = (): VideoProvider => ({
  mode: 'async',
  id: 'veo',
  models: ['veo-3.1-fast-generate-preview'],
  submit: vi.fn(),
  poll: vi.fn(),
  fetchOutput: vi.fn(),
});

const deps = (
  overrides: {
    enabled?: Record<string, boolean>;
    keys?: Partial<Record<VideoProviderId, string | null>>;
    withTest?: boolean;
    withVeo?: boolean;
  } = {}
) => ({
  providers: createVideoProviderRegistry([
    fakeGemini(),
    ...(overrides.withTest ? [new TestVideoProvider()] : []),
    ...(overrides.withVeo ? [fakeVeo()] : []),
  ]),
  getSettings: vi.fn(async () => ({
    enforceCredits: true,
    videoGeneration: { enabledModels: overrides.enabled ?? {} },
  })),
  resolveApiKey: vi.fn(async (providerId: VideoProviderId, _userId: string) =>
    overrides.keys?.[providerId] === undefined ? 'k' : overrides.keys[providerId]
  ),
});

describe('listUsableVideoModels', () => {
  beforeEach(() => {
    vi.mocked(isMediaModelAdmitted).mockReset().mockResolvedValue(true);
  });

  it('lists enabled, registered models with a usable key, priced in credits per second', async () => {
    const models = await listUsableVideoModels('u1', deps());
    expect(models.map(m => m.id)).toEqual(['gemini-omni-1.1-flash']);
    expect(VideoModelSchema.parse(models[0])).toEqual(models[0]);
    expect(models[0].credits_per_second).toEqual({ '720p': usdToCredits(0.1014) });
    expect(models[0].input_roles).toEqual([{ role: 'first_frame', max: 1 }]);
    expect(models[0]).toMatchObject({
      provider_label: 'Google',
      blurb: VIDEO_MODEL_STRENGTHS['gemini-omni-1.1-flash'],
    });
  });

  it('omits an unregistered provider, a disabled model and a provider without a key', async () => {
    expect((await listUsableVideoModels('u1', deps({ withTest: true }))).map(m => m.id)).toEqual([
      'test-video',
      'gemini-omni-1.1-flash',
    ]);
    expect(await listUsableVideoModels('u1', deps({ enabled: { 'gemini-omni-1.1-flash': false } }))).toEqual([]);
    expect(await listUsableVideoModels('u1', deps({ keys: { 'gemini-omni': null } }))).toEqual([]);
    expect(await listUsableVideoModels('u1', deps({ keys: { 'gemini-omni': EXPIRED_API_KEY } }))).toEqual([]);
    expect(
      (await listUsableVideoModels('u1', deps({ withTest: true, keys: { 'gemini-omni': null } }))).map(m => m.id)
    ).toEqual(['test-video']);
  });

  it('omits Gemini Omni when an admin turns it off', async () => {
    const d = deps({ enabled: { 'gemini-omni-1.1-flash': false }, withTest: true });
    expect((await listUsableVideoModels('u1', d)).map(m => m.id)).toEqual(['test-video']);
    expect(d.resolveApiKey).not.toHaveBeenCalledWith('gemini-omni', 'u1');
  });

  // Every surface that picks a video model (agent tool, desktop, voice, Slack, Studio) reads this listing.
  it('never lists a retired model, even when its provider is registered and an admin enabled it', async () => {
    const d = deps({ withVeo: true, enabled: { 'veo-3.1-fast-generate-preview': true } });
    expect((await listUsableVideoModels('u1', d)).map(m => m.id)).toEqual(['gemini-omni-1.1-flash']);
    expect(d.resolveApiKey).not.toHaveBeenCalledWith('veo', 'u1');
  });

  it('resolves one key per registered provider for the listing user', async () => {
    const d = deps({ withTest: true });
    await listUsableVideoModels('u1', d);
    expect(d.resolveApiKey).toHaveBeenCalledTimes(2);
    expect(d.resolveApiKey).toHaveBeenCalledWith('test', 'u1');
    expect(d.resolveApiKey).toHaveBeenCalledWith('gemini-omni', 'u1');
  });
});

describe('listUsableVideoModels model access', () => {
  beforeEach(() => {
    vi.mocked(isMediaModelAdmitted).mockReset();
  });

  it('skips a model the caller is refused and keeps the next one', async () => {
    vi.mocked(isMediaModelAdmitted).mockImplementation(async (_user, modelId) => modelId !== 'gemini-omni-1.1-flash');
    const models = await listUsableVideoModels('u1', deps({ withTest: true }), { organizationId: 'org-1' });
    expect(models.map(m => m.id)).toEqual(['test-video']);
    expect(isMediaModelAdmitted).toHaveBeenCalledWith('u1', 'test-video', undefined, 'org-1', undefined, {
      feature: 'video',
    });
  });

  it('lists nothing when the caller is refused every model', async () => {
    vi.mocked(isMediaModelAdmitted).mockResolvedValue(false);
    expect(await listUsableVideoModels('u1', deps({ withTest: true }))).toEqual([]);
  });
});

describe('toPublicVideoModel card copy', () => {
  it('publishes keyframe support and HD draft pricing only for capable models', () => {
    const model = toPublicVideoModel('flux-3-video');
    expect(VideoModelSchema.parse(model)).toEqual(model);
    expect(model).toMatchObject({
      keyframes: { max: 10 },
      draft: {
        resolutions: ['720p'],
        credits_per_second: usdToCredits(0.06),
      },
    });
    expect(toPublicVideoModel('gemini-omni-1.1-flash')).toMatchObject({ keyframes: null, draft: null });
  });

  it('pins a non-empty blurb and provider label on every catalog model', () => {
    for (const id of Object.keys(VIDEO_MODEL_CATALOG) as VideoModelId[]) {
      const model = toPublicVideoModel(id);
      expect(model.blurb, id).toEqual(expect.any(String));
      expect(model.blurb?.length, id).toBeGreaterThan(0);
      expect(model.provider_label, id).toEqual(expect.any(String));
      expect(model.provider_label?.length, id).toBeGreaterThan(0);
    }
  });
});

describe('hasUsableKey', () => {
  it('is false when no key resolves and true when one does', async () => {
    expect(await hasUsableKey('gemini-omni', 'u1', deps({ keys: { 'gemini-omni': null } }))).toBe(false);
    expect(await hasUsableKey('gemini-omni', 'u1', deps())).toBe(true);
  });
});

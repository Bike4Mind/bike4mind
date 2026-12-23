import { describe, expect, it } from 'vitest';
import {
  FREE_TIER_FEATURES,
  FreeTierFeatureAccessSchema,
  resolveFreeTierModels,
  type FreeTierModelSet,
} from './freeTierFeatureAccess';
import { settingsMap } from './schemas/settings';

const platform: FreeTierModelSet = Object.assign(new Set(['cheap']), { textModelsOpen: true });

describe('FreeTierFeatureAccessSchema', () => {
  it('accepts no rules, an empty rule and a partial rule', () => {
    for (const value of [{}, { tts: {} }, { chat: { allowApiKey: false } }, { image: { models: 'inherit' } }]) {
      expect(FreeTierFeatureAccessSchema.parse(value)).toEqual(value);
    }
  });

  it('trims and dedupes a custom list', () => {
    expect(FreeTierFeatureAccessSchema.parse({ tts: { models: [' a ', 'a', 'b'] } })).toEqual({
      tts: { models: ['a', 'b'] },
    });
  });

  it.each([
    ['an empty list', { tts: { models: [] } }],
    ['an empty id', { tts: { models: [''] } }],
    ['a whitespace id', { tts: { models: ['a', '  '] } }],
    ['an unknown keyword', { tts: { models: 'all' } }],
    ['an unknown feature', { telepathy: {} }],
    ['an unknown field', { tts: { allowApiKeys: false } }],
    ['a non-boolean switch', { tts: { allowApiKey: 'false' } }],
  ])('rejects %s', (_label, value) => {
    expect(FreeTierFeatureAccessSchema.safeParse(value).success).toBe(false);
  });
});

describe('resolveFreeTierModels', () => {
  it.each(FREE_TIER_FEATURES)('returns the platform set itself for %s without a rule', feature => {
    for (const viaApiKey of [undefined, false, true]) {
      expect(resolveFreeTierModels(platform, {}, { feature, viaApiKey })).toBe(platform);
      expect(resolveFreeTierModels(platform, undefined, { feature, viaApiKey })).toBe(platform);
      expect(resolveFreeTierModels(platform, { [feature]: {} }, { feature, viaApiKey })).toBe(platform);
    }
  });

  it('ignores every rule when the call names no feature', () => {
    const rules = { chat: { models: ['other'], allowApiKey: false } };
    expect(resolveFreeTierModels(platform, rules)).toBe(platform);
    expect(resolveFreeTierModels(platform, rules, { viaApiKey: true })).toBe(platform);
  });

  it('replaces the platform set with a custom list and closes open text models', () => {
    const resolved = resolveFreeTierModels(platform, { chat: { models: ['other'] } }, { feature: 'chat' });
    expect([...resolved]).toEqual(['other']);
    expect(resolved.textModelsOpen).toBeUndefined();
  });

  it('opens nothing to an API key call only when the rule turns keys off', () => {
    const rules = { chat: { models: 'inherit' as const, allowApiKey: false } };
    const viaKey = resolveFreeTierModels(platform, rules, { feature: 'chat', viaApiKey: true });
    expect(viaKey.size).toBe(0);
    expect(viaKey.textModelsOpen).toBeUndefined();
    expect(resolveFreeTierModels(platform, rules, { feature: 'chat' })).toBe(platform);
    expect(resolveFreeTierModels(platform, { chat: { allowApiKey: true } }, { feature: 'chat', viaApiKey: true })).toBe(
      platform
    );
  });

  it('opens a model for voice on the web alone, starting from the default allowlist', () => {
    const defaults = new Set(settingsMap.freeTierAllowedModels.defaultValue);
    const rules = { voiceConversation: { models: ['elevenlabs'], allowApiKey: false } };
    const admits = (call: Parameters<typeof resolveFreeTierModels>[2]) =>
      resolveFreeTierModels(defaults, rules, call).has('elevenlabs');
    expect(admits({ feature: 'voiceConversation' })).toBe(true);
    expect(admits({ feature: 'voiceConversation', viaApiKey: true })).toBe(false);
    expect(admits({ feature: 'tts' })).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import {
  FREE_TIER_FEATURES,
  FreeTierFeatureAccessSchema,
  readStoredFreeTierFeatureAccess,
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

describe('readStoredFreeTierFeatureAccess', () => {
  const voice = { models: ['elevenlabs'], allowApiKey: false };

  it('reads a valid value like the write schema does, from an object or a JSON string', () => {
    const value = { voiceConversation: voice, tts: { models: [' a ', 'a'] }, chat: {} };
    const rules = FreeTierFeatureAccessSchema.parse(value);
    expect(readStoredFreeTierFeatureAccess(value)).toEqual({ rules, discarded: [] });
    expect(readStoredFreeTierFeatureAccess(JSON.stringify(value))).toEqual({ rules, discarded: [] });
  });

  it.each([undefined, null, '', '  ', {}, '{}'])('reads %j as no rules, with nothing discarded', stored => {
    expect(readStoredFreeTierFeatureAccess(stored)).toEqual({ rules: {}, discarded: [] });
  });

  it.each([['not json'], [[]], [5]])('refuses API keys for every feature on an unreadable value %j', stored => {
    const { rules, discarded } = readStoredFreeTierFeatureAccess(stored);
    expect(discarded).toEqual(['(whole value)']);
    for (const feature of FREE_TIER_FEATURES) {
      expect(resolveFreeTierModels(platform, rules, { feature })).toBe(platform);
      expect(resolveFreeTierModels(platform, rules, { feature, viaApiKey: true }).size).toBe(0);
    }
  });

  it('keeps the known fields and features beside unknown ones', () => {
    const stored = { voiceConversation: { ...voice, futureField: 5 }, futureFeature: { models: ['x'] } };
    expect(readStoredFreeTierFeatureAccess(stored)).toEqual({
      rules: { voiceConversation: voice },
      discarded: ['voiceConversation.futureField', 'futureFeature'],
    });
  });

  it.each([
    [{ models: [] }, []],
    [{ models: ['clip', '', 5, ' b '] }, ['clip', 'b']],
    [{ models: 'all' }, []],
    [{ models: { list: ['clip'] } }, []],
  ])('opens only the usable ids of a feature stored as %j', (malformed, usable) => {
    const { rules, discarded } = readStoredFreeTierFeatureAccess({ tts: malformed, voiceConversation: voice });
    expect(rules.voiceConversation).toEqual(voice);
    expect(discarded).toEqual(['tts.models']);
    for (const viaApiKey of [false, true]) {
      const resolved = resolveFreeTierModels(platform, rules, { feature: 'tts', viaApiKey });
      expect([...resolved]).toEqual(usable);
      expect(resolved.textModelsOpen).toBeUndefined();
    }
  });

  it.each([['paid'], [null], [['clip']]])(
    'gives a feature stored as %j the platform allowlist without API keys and leaves the other rules alone',
    malformed => {
      const { rules, discarded } = readStoredFreeTierFeatureAccess({ tts: malformed, voiceConversation: voice });
      expect(rules.voiceConversation).toEqual(voice);
      expect(discarded).toEqual(['tts']);
      expect(resolveFreeTierModels(platform, rules, { feature: 'tts' })).toBe(platform);
      expect(resolveFreeTierModels(platform, rules, { feature: 'tts', viaApiKey: true }).size).toBe(0);
    }
  );

  it.each([-1, 1.5, '50', null, {}])(
    'reads an unreadable daily limit %j as the smallest one, never as no limit',
    value => {
      const { rules, discarded } = readStoredFreeTierFeatureAccess({ image: { models: ['a'], dailyLimit: value } });
      expect(rules).toEqual({ image: { models: ['a'], dailyLimit: 1 } });
      expect(discarded).toEqual(['image.dailyLimit']);
    }
  );

  it.each([0, 1, 250])('reads a daily limit of %i as stored, and refuses it on save only when malformed', value => {
    const stored = { chat: { dailyLimit: value } };
    expect(readStoredFreeTierFeatureAccess(stored)).toEqual({ rules: stored, discarded: [] });
    expect(FreeTierFeatureAccessSchema.safeParse(stored).success).toBe(true);
    expect(FreeTierFeatureAccessSchema.safeParse({ chat: { dailyLimit: value + 0.5 } }).success).toBe(false);
  });

  it('limits every credit feature when a rule or the whole value is unreadable', () => {
    expect(readStoredFreeTierFeatureAccess({ tts: 'paid' }).rules.tts).toEqual({ allowApiKey: false, dailyLimit: 1 });
    const { rules } = readStoredFreeTierFeatureAccess('not json');
    for (const feature of FREE_TIER_FEATURES.filter(f => f !== 'voiceConversation')) {
      expect(rules[feature]).toEqual({ allowApiKey: false, dailyLimit: 1 });
    }
    const voiceRule = { allowApiKey: false, dailyLimit: 1, maxConcurrent: 0 };
    expect(rules.voiceConversation).toEqual(voiceRule);
    expect(readStoredFreeTierFeatureAccess({ voiceConversation: 'paid' }).rules.voiceConversation).toEqual(voiceRule);
  });

  it('bounds the voice limits, takes maxConcurrent for voice alone, and reads an unusable one as its strictest', () => {
    const saves = (value: unknown) => FreeTierFeatureAccessSchema.safeParse(value).success;
    expect(saves({ voiceConversation: { dailyLimit: 1440, maxConcurrent: 1000 } })).toBe(true);
    expect(saves({ voiceConversation: { dailyLimit: 0, maxConcurrent: 0 } })).toBe(true);
    expect(saves({ voiceConversation: { dailyLimit: 1441 } })).toBe(false);
    expect(saves({ voiceConversation: { maxConcurrent: 1001 } })).toBe(false);
    expect(saves({ tts: { maxConcurrent: 1 } })).toBe(false);
    expect(readStoredFreeTierFeatureAccess({ voiceConversation: { dailyLimit: 1441, maxConcurrent: 'x' } })).toEqual({
      rules: { voiceConversation: { dailyLimit: 1, maxConcurrent: 0 } },
      discarded: ['voiceConversation.dailyLimit', 'voiceConversation.maxConcurrent'],
    });
  });

  it('refuses API keys when the switch is unreadable, and keeps a readable one beside unreadable models', () => {
    const { rules } = readStoredFreeTierFeatureAccess({
      tts: { models: ['clip'], allowApiKey: 'false' },
      image: { models: [], allowApiKey: false },
    });
    for (const feature of ['tts', 'image'] as const) {
      expect(resolveFreeTierModels(platform, rules, { feature, viaApiKey: true }).size).toBe(0);
    }
    expect([...resolveFreeTierModels(platform, rules, { feature: 'tts' })]).toEqual(['clip']);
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

import { describe, expect, it } from 'vitest';
import { resolveVoiceFreeLimits } from './voiceFreeLimits';

const resolve = (settings: Record<string, unknown>) => {
  const { dailyMinutes, calls } = resolveVoiceFreeLimits(settings as Record<string, string>);
  return [dailyMinutes, calls.maxConcurrentCalls, calls.freeMaxConcurrentCalls];
};

const old = (minutes: unknown, platform: unknown, reserved: unknown) => ({
  freeTierDailyVoiceMinutes: minutes,
  voicePlatformMaxConcurrentCalls: platform,
  voicePaidReservedCalls: reserved,
});
const voice = (rule: unknown) => ({ freeTierFeatureAccess: { voiceConversation: rule } });

describe('resolveVoiceFreeLimits', () => {
  it.each([
    ['nothing stored', {}, [10, 10, 8]],
    ['stored old settings', old('25', '20', '5'), [25, 20, 15]],
    ['zeros', old(0, 10, 0), [0, 10, 10]],
    ['a reserve over the cap', old(10, 2, 5), [10, 2, 0]],
    ['blank old settings', old('', '', ''), [10, 10, 8]],
  ])('without a voice limit in the rules, reads the old settings: %s', (_name, settings, expected) => {
    expect(resolve(settings)).toEqual(expected);
    expect(resolve({ ...settings, freeTierFeatureAccess: {} })).toEqual(expected);
    expect(resolve({ ...settings, freeTierFeatureAccess: { chat: { dailyLimit: 3 } } })).toEqual(expected);
    expect(resolve({ ...settings, ...voice({ allowApiKey: false }) })).toEqual(expected);
  });

  it.each([
    ['both', { dailyLimit: 30, maxConcurrent: 4 }, [30, 20, 4]],
    ['zeros', { dailyLimit: 0, maxConcurrent: 0 }, [0, 20, 0]],
    ['minutes alone', { dailyLimit: 30 }, [30, 20, 15]],
    ['calls alone', { maxConcurrent: 4 }, [25, 20, 4]],
    ['unreadable limits', { dailyLimit: 'x', maxConcurrent: -1 }, [1, 20, 0]],
  ])('takes each limit the rule sets over the old setting: %s', (_name, rule, expected) => {
    expect(resolve({ ...old(25, 20, 5), ...voice(rule) })).toEqual(expected);
  });
});

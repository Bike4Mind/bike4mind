import { describe, it, expect } from 'vitest';
import { API_SERVICE_GROUPS, SettingKeySchema, settingsMap } from './settings';
import {
  DEFAULT_REALTIME_VOICE_HUE,
  DEFAULT_REALTIME_VOICES_SETTING,
  REALTIME_VOICES_MAX,
  buildRealtimeVoiceOptions,
  isAllowedRealtimeVoiceSampleUrl,
  type RealtimeVoiceEntry,
  type RealtimeVoicesSetting,
} from './realtimeVoices';

const schema = settingsMap.voiceRealtimeVoices.schema;
const NOVA: RealtimeVoiceEntry = {
  id: 'nova-voice-id',
  name: 'Nova',
  label: 'Nova',
  description: 'Calm',
  hue: 300,
  sampleUrl: 'https://api.us.elevenlabs.io/v1/voices/nova/preview.mp3',
  enabled: true,
};
const withVoices = (voices: RealtimeVoiceEntry[]): RealtimeVoicesSetting => ({
  ...DEFAULT_REALTIME_VOICES_SETTING,
  voices,
});
const issuePaths = (value: unknown) => {
  const result = schema.safeParse(value);
  return result.success ? [] : result.error.issues.map(issue => issue.path.join('.'));
};

describe('voiceRealtimeVoices setting', () => {
  it('is a server-only Voice Session object setting with its own admin UI', () => {
    expect(SettingKeySchema.safeParse('voiceRealtimeVoices').success).toBe(true);
    expect(settingsMap.voiceRealtimeVoices).toMatchObject({
      type: 'object',
      hideFromSettingsList: true,
      group: API_SERVICE_GROUPS.VOICE_SESSION.id,
    });
    expect(settingsMap.voiceRealtimeVoices.userReadable).toBeFalsy();
    expect(API_SERVICE_GROUPS.VOICE_SESSION.settings.map(s => s.key)).toContain('voiceRealtimeVoices');
  });

  it('defaults to the stock voices, all enabled, with the agent voice labelled Roger and no sample', () => {
    const value = settingsMap.voiceRealtimeVoices.defaultValue;
    expect(value).toBe(DEFAULT_REALTIME_VOICES_SETTING);
    expect(value.defaultVoice).toEqual({ label: 'Roger', description: 'The standard voice' });
    expect(value.voices.map(voice => [voice.id, voice.label, voice.hue, voice.enabled])).toEqual([
      ['EXAVITQu4vr4xnSDxMaL', 'Sarah', 45, true],
      ['bIHbv24MWmeRgasZH58o', 'Will', 170, true],
      ['cgSgspJ2msm6clMCkdW9', 'Jessica', 90, true],
    ]);
    value.voices.forEach(voice => expect(voice.sampleUrl).toContain(voice.id));
  });

  it('accepts the default as an object and as the JSON string it is stored as', () => {
    expect(schema.parse(DEFAULT_REALTIME_VOICES_SETTING)).toEqual(DEFAULT_REALTIME_VOICES_SETTING);
    expect(schema.parse(JSON.stringify(DEFAULT_REALTIME_VOICES_SETTING))).toEqual(DEFAULT_REALTIME_VOICES_SETTING);
  });

  it('accepts an added voice and a sample on the agent voice', () => {
    const value = {
      defaultVoice: { ...DEFAULT_REALTIME_VOICES_SETTING.defaultVoice, sampleUrl: NOVA.sampleUrl },
      voices: [...DEFAULT_REALTIME_VOICES_SETTING.voices, NOVA],
    };
    expect(schema.safeParse(value).success).toBe(true);
  });

  it('rejects two voices with one id', () => {
    expect(issuePaths(withVoices([NOVA, { ...NOVA, label: 'Other' }]))).toEqual(['voices.1.id']);
  });

  it('rejects two voices with one label in any letter case, the agent voice included', () => {
    expect(issuePaths(withVoices([NOVA, { ...NOVA, id: 'other', label: 'nova' }]))).toEqual(['voices.1.label']);
    expect(issuePaths(withVoices([{ ...NOVA, label: 'ROGER' }]))).toEqual(['voices.0.label']);
  });

  it.each([
    ['plain http', 'http://storage.googleapis.com/a.mp3'],
    ['a host the app cannot play from', 'https://example.com/a.mp3'],
    ['a non-default port', 'https://storage.googleapis.com:8443/a.mp3'],
    ['not a URL', 'sample.mp3'],
  ])('rejects a sample on %s', (_, sampleUrl) => {
    expect(issuePaths(withVoices([{ ...NOVA, sampleUrl }]))).toEqual(['voices.0.sampleUrl']);
    expect(
      issuePaths({ ...DEFAULT_REALTIME_VOICES_SETTING, defaultVoice: { label: 'Roger', description: '', sampleUrl } })
    ).toEqual(['defaultVoice.sampleUrl']);
  });

  it('rejects values past the limits', () => {
    const many = Array.from({ length: REALTIME_VOICES_MAX + 1 }, (_, i) => ({ ...NOVA, id: `v${i}`, label: `L${i}` }));
    expect(issuePaths(withVoices(many))).toEqual(['voices']);
    expect(issuePaths(withVoices([{ ...NOVA, id: 'x'.repeat(65) }]))).toEqual(['voices.0.id']);
    expect(issuePaths(withVoices([{ ...NOVA, id: '' }]))).toEqual(['voices.0.id']);
    expect(issuePaths(withVoices([{ ...NOVA, name: 'x'.repeat(41) }]))).toEqual(['voices.0.name']);
    expect(issuePaths(withVoices([{ ...NOVA, label: '' }]))).toEqual(['voices.0.label']);
    expect(issuePaths(withVoices([{ ...NOVA, description: 'x'.repeat(81) }]))).toEqual(['voices.0.description']);
    expect(issuePaths(withVoices([{ ...NOVA, hue: 361 }]))).toEqual(['voices.0.hue']);
    expect(issuePaths(withVoices([{ ...NOVA, hue: -1 }]))).toEqual(['voices.0.hue']);
  });
});

describe('isAllowedRealtimeVoiceSampleUrl', () => {
  it.each([
    'https://storage.googleapis.com/eleven-public-prod/premade/voices/a/b.mp3',
    'https://api.us.elevenlabs.io/v1/voices/a/preview',
    'https://bucket.s3.amazonaws.com/a.mp3',
    'https://d111111abcdef8.cloudfront.net/a.mp3',
  ])('allows %s', url => {
    expect(isAllowedRealtimeVoiceSampleUrl(url)).toBe(true);
  });

  it('refuses a look-alike host', () => {
    expect(isAllowedRealtimeVoiceSampleUrl('https://googleapis.com.example.com/a.mp3')).toBe(false);
    expect(isAllowedRealtimeVoiceSampleUrl('https://notelevenlabs.io/a.mp3')).toBe(false);
  });
});

describe('buildRealtimeVoiceOptions', () => {
  const setting = withVoices([...DEFAULT_REALTIME_VOICES_SETTING.voices, { ...NOVA, enabled: false }]);

  it('lists the agent voice first, then every enabled voice in order, without the enabled flag', () => {
    const options = buildRealtimeVoiceOptions(setting);
    expect(options[0]).toEqual({
      id: null,
      name: 'Default',
      label: 'Roger',
      description: 'The standard voice',
      hue: DEFAULT_REALTIME_VOICE_HUE,
    });
    expect(options.map(option => option.label)).toEqual(['Roger', 'Sarah', 'Will', 'Jessica']);
    expect(options[1]).not.toHaveProperty('enabled');
  });

  it("carries the agent voice's sample when it has one", () => {
    const sampleUrl = NOVA.sampleUrl!;
    const [own] = buildRealtimeVoiceOptions({ ...setting, defaultVoice: { ...setting.defaultVoice, sampleUrl } });
    expect(own.sampleUrl).toBe(sampleUrl);
  });

  it('keeps only the voices whose label the agent lists, matched exactly', () => {
    const options = buildRealtimeVoiceOptions(setting, { voiceOverride: true, liveVoiceLabels: ['Will', 'sarah'] });
    expect(options.map(option => option.label)).toEqual(['Roger', 'Will']);
  });

  it('offers only the agent voice when the agent takes no other', () => {
    const options = buildRealtimeVoiceOptions(setting, { voiceOverride: false, liveVoiceLabels: ['Sarah'] });
    expect(options.map(option => option.id)).toEqual([null]);
  });
});

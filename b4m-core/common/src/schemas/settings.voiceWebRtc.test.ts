import { describe, it, expect } from 'vitest';
import { API_SERVICE_GROUPS, SettingKeySchema, settingsMap } from './settings';

describe('voiceWebRtcEnabled', () => {
  it('is a Voice Session switch that is off by default', () => {
    expect(SettingKeySchema.safeParse('voiceWebRtcEnabled').success).toBe(true);
    expect(settingsMap.voiceWebRtcEnabled).toMatchObject({
      type: 'boolean',
      defaultValue: false,
      group: API_SERVICE_GROUPS.VOICE_SESSION.id,
    });
    expect(API_SERVICE_GROUPS.VOICE_SESSION.settings.map(s => s.key)).toContain('voiceWebRtcEnabled');
  });
});

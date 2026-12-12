import { describe, it, expect } from 'vitest';
import { API_SERVICE_GROUPS, SettingKeySchema, settingsMap } from './settings';

describe('realtime voice settings', () => {
  const groupKeys = API_SERVICE_GROUPS.VOICE_SESSION.settings.map(s => s.key);

  it('voiceRealtimeEnabled is a client-readable Voice Session switch that is off by default', () => {
    expect(SettingKeySchema.safeParse('voiceRealtimeEnabled').success).toBe(true);
    expect(settingsMap.voiceRealtimeEnabled).toMatchObject({
      type: 'boolean',
      defaultValue: false,
      userReadable: true,
      group: API_SERVICE_GROUPS.VOICE_SESSION.id,
    });
    expect(groupKeys).toContain('voiceRealtimeEnabled');
  });

  it('voiceRealtimeAgentId is an empty server-only string by default', () => {
    expect(SettingKeySchema.safeParse('voiceRealtimeAgentId').success).toBe(true);
    expect(settingsMap.voiceRealtimeAgentId).toMatchObject({
      type: 'string',
      defaultValue: '',
      group: API_SERVICE_GROUPS.VOICE_SESSION.id,
    });
    expect(settingsMap.voiceRealtimeAgentId.userReadable).toBeFalsy();
    expect(groupKeys).toContain('voiceRealtimeAgentId');
  });
});

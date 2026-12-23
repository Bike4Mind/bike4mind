import { describe, it, expect } from 'vitest';
import { API_SERVICE_GROUPS, SettingKeySchema, settingsMap } from './settings';

describe('emailSendRatePerSecond setting', () => {
  it('is an Admin number setting in the Server Administration group, 10 by default', () => {
    expect(SettingKeySchema.safeParse('emailSendRatePerSecond').success).toBe(true);
    expect(settingsMap.emailSendRatePerSecond).toMatchObject({ type: 'number', category: 'Admin', defaultValue: 10 });
    expect(settingsMap.emailSendRatePerSecond.group).toBe(API_SERVICE_GROUPS.ADMIN.id);
    expect(API_SERVICE_GROUPS.ADMIN.settings.map(s => s.key)).toContain('emailSendRatePerSecond');
  });

  it('defaults a missing or cleared value to 10', () => {
    expect(settingsMap.emailSendRatePerSecond.schema.parse(undefined)).toBe(10);
    expect(settingsMap.emailSendRatePerSecond.schema.parse('')).toBe(10);
  });

  it.each([1, 14, 50, '25'])('accepts %j', value => {
    expect(settingsMap.emailSendRatePerSecond.schema.safeParse(value).success).toBe(true);
  });

  it.each([0, -5, 2.5, 51, 'fast'])('rejects %j', value => {
    expect(settingsMap.emailSendRatePerSecond.schema.safeParse(value).success).toBe(false);
  });
});

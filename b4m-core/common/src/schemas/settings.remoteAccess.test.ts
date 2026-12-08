import { describe, expect, it } from 'vitest';
import { FULL_ADMIN_SETTING_KEYS } from '../adminPermissions';
import { API_SERVICE_GROUPS, SettingKeySchema, publicSafeSettingKeys, settingsMap } from './settings';

describe('remoteAccessEnabled', () => {
  it('is an Admin boolean that defaults to off', () => {
    expect(SettingKeySchema.safeParse('remoteAccessEnabled').success).toBe(true);
    expect(settingsMap.remoteAccessEnabled).toMatchObject({ type: 'boolean', category: 'Admin', defaultValue: false });
    expect(API_SERVICE_GROUPS.ADMIN.settings.map(setting => setting.key)).toContain('remoteAccessEnabled');
  });

  it('only a full admin may turn it on, and it is not published to clients', () => {
    expect(FULL_ADMIN_SETTING_KEYS.has('remoteAccessEnabled')).toBe(true);
    expect(new Set<string>(publicSafeSettingKeys()).has('remoteAccessEnabled')).toBe(false);
  });
});

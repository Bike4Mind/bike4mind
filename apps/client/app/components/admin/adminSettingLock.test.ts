import { afterEach, describe, it, expect } from 'vitest';
import {
  makeContributedBooleanSetting,
  registerContributedSettings,
  resetContributedSettings,
} from '@bike4mind/common';
import { FULL_ADMIN_ONLY_SETTING_NOTE, fullAdminOnlySettingNote } from './adminSettingLock';

const delegate = { isAdmin: false, adminPermissions: ['settings:manage'] };

afterEach(() => resetContributedSettings());

describe('fullAdminOnlySettingNote', () => {
  it('locks a full-admin-only key for a delegate', () => {
    expect(fullAdminOnlySettingNote(delegate, 'enforceMFA')).toBe(FULL_ADMIN_ONLY_SETTING_NOTE);
  });

  it('leaves other keys editable for a delegate', () => {
    expect(fullAdminOnlySettingNote(delegate, 'DefaultAPIModel')).toBeUndefined();
  });

  it('locks a contributed setting tagged fullAdminOnly for a delegate only', () => {
    registerContributedSettings([
      makeContributedBooleanSetting({ key: 'extensionGuarded', name: 'x', description: 'x', fullAdminOnly: true }),
    ]);
    expect(fullAdminOnlySettingNote(delegate, 'extensionGuarded')).toBe(FULL_ADMIN_ONLY_SETTING_NOTE);
    expect(fullAdminOnlySettingNote({ isAdmin: true }, 'extensionGuarded')).toBeUndefined();
  });

  it('leaves every key editable for a full admin', () => {
    expect(fullAdminOnlySettingNote({ isAdmin: true }, 'enforceMFA')).toBeUndefined();
  });
});

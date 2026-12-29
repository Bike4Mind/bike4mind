import { afterEach, describe, expect, it } from 'vitest';
import {
  allSettingDefinitions,
  isFullAdminOnlySetting,
  makeContributedBooleanSetting,
  makeContributedNumberSetting,
  registerContributedSettings,
  resetContributedSettings,
} from './schemas/settings';
import { isSignupGrantGuardedSaveKey } from './signupGrantGuard';
import {
  activeTemporaryChange,
  canSetTemporarily,
  isTemporaryEndInRange,
  TEMPORARY_SETTING_MAX_MS,
  TEMPORARY_SETTING_MIN_MS,
  valueAfterTemporaryChange,
  type TemporarySettingChange,
} from './temporarySetting';

const marker = (overrides: Partial<TemporarySettingChange> = {}): TemporarySettingChange => ({
  value: 5,
  previousValue: 200,
  hadRow: true,
  endsAt: new Date('2027-01-04T09:30:00Z'),
  setBy: { userId: 'u1', name: 'Alex' },
  ...overrides,
});

afterEach(() => resetContributedSettings());

describe('canSetTemporarily', () => {
  it.each(['MaxContentLength', 'EnableArtifacts', 'EnableMementos'])('allows %s', key => {
    expect(canSetTemporarily(key)).toBe(true);
  });

  it.each([
    'enforceCredits',
    'pricePerCredit',
    'forcedRetrievalMinSimilarityPct',
    'signupGrantInitialCredits',
    'signupGrantUnprotectedMaxCredits',
    'signupGrantRiskPolicy',
    'defaultTags',
    'anthropicDemoKey',
    'notASetting',
    'constructor',
  ])('refuses %s', key => {
    expect(canSetTemporarily(key)).toBe(false);
  });

  it('never allows a setting with a rule that a change back would skip', () => {
    const allowed = allSettingDefinitions().filter(definition => canSetTemporarily(definition.key));
    expect(allowed.length).toBeGreaterThan(0);
    for (const definition of allowed) {
      expect(['number', 'boolean']).toContain(definition.type);
      expect(definition.isSensitive ?? false).toBe(false);
      expect(definition.changesCustomerPrice ?? false).toBe(false);
      expect(definition.clearDeletesRow ?? false).toBe(false);
      expect(isFullAdminOnlySetting(definition.key)).toBe(false);
      expect(isSignupGrantGuardedSaveKey(definition.key)).toBe(false);
    }
  });

  it('applies the same rules to a contributed setting', () => {
    const base = { name: 'x', description: 'x' };
    registerContributedSettings([
      makeContributedBooleanSetting({ ...base, key: 'extensionFlag', defaultValue: false }),
      makeContributedNumberSetting({ ...base, key: 'extensionGuarded', defaultValue: 1, fullAdminOnly: true }),
      makeContributedNumberSetting({ ...base, key: 'extensionPrice', defaultValue: 1, changesCustomerPrice: true }),
    ]);
    expect(canSetTemporarily('extensionFlag')).toBe(true);
    expect(canSetTemporarily('extensionGuarded')).toBe(false);
    expect(canSetTemporarily('extensionPrice')).toBe(false);
  });
});

describe('isTemporaryEndInRange', () => {
  const now = new Date('2026-12-28T09:30:00Z');
  it.each([
    [TEMPORARY_SETTING_MIN_MS, true],
    [TEMPORARY_SETTING_MIN_MS - 1, false],
    [TEMPORARY_SETTING_MAX_MS, true],
    [TEMPORARY_SETTING_MAX_MS + 1, false],
    [-1, false],
    [Number.NaN, false],
  ])('%d ms from now is %s', (offset, expected) => {
    expect(isTemporaryEndInRange(new Date(now.getTime() + offset), now)).toBe(expected);
  });
});

describe('activeTemporaryChange', () => {
  it('returns the marker while the row still holds the temporary value', () => {
    const change = marker();
    expect(activeTemporaryChange({ settingValue: 5, temporaryChange: change })).toBe(change);
  });

  it.each([
    ['another writer changed the value', { settingValue: 9, temporaryChange: marker() }],
    ['the marker was cleared', { settingValue: 5, temporaryChange: null }],
    ['there is no row', undefined],
  ])('returns null when %s', (_label, row) => {
    expect(activeTemporaryChange(row)).toBeNull();
  });
});

describe('valueAfterTemporaryChange', () => {
  const key = 'MaxContentLength';
  it('reads the stored value the way the setting does', () => {
    expect(valueAfterTemporaryChange(key, { hadRow: true, previousValue: 200 })).toBe(200);
    expect(valueAfterTemporaryChange(key, { hadRow: true, previousValue: '200' })).toBe(200);
    expect(valueAfterTemporaryChange('EnableArtifacts', { hadRow: true, previousValue: 'false' })).toBe(false);
  });
  it('falls back to the default when nothing was saved before', () => {
    expect(valueAfterTemporaryChange(key, { hadRow: false, previousValue: null })).toBe(50000);
  });
});

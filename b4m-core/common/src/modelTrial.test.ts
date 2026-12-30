import { describe, expect, it } from 'vitest';
import { readModelTrialSettings } from './modelTrial';
import { settingsMap } from './schemas/settings';

const read = (values: Record<string, unknown>) => readModelTrialSettings(key => values[key]);
const set = { modelTrialTriesPerAccount: 3, modelTrialModelId: ' better ', modelTrialDailyBudgetUsd: 5 };

describe('readModelTrialSettings', () => {
  it('reads the three settings', () => {
    expect(read(set)).toEqual({ triesPerAccount: 3, modelId: 'better', dailyBudgetUsd: 5 });
  });

  it.each([
    ['tries', { modelTrialTriesPerAccount: 0 }],
    ['a whole number of tries', { modelTrialTriesPerAccount: 1.5 }],
    ['the model', { modelTrialModelId: ' ' }],
    ['the budget', { modelTrialDailyBudgetUsd: 0 }],
    ['a finite budget', { modelTrialDailyBudgetUsd: Infinity }],
    ['a stored value', { modelTrialModelId: undefined }],
  ])('is off without %s', (_label, change) => {
    expect(read({ ...set, ...change })).toBeNull();
  });

  it('is off at the setting defaults', () => {
    expect(readModelTrialSettings(key => settingsMap[key].defaultValue)).toBeNull();
  });
});

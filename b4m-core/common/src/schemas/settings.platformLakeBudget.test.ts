import { describe, it, expect } from 'vitest';
import { PLATFORM_LAKE_RESEARCH_BUDGET_MONTHLY_USD_DEFAULT } from '../types/entities/DataLakeResearchTypes';
import { SettingKeySchema, settingsMap } from './settings';

describe('platformLakeResearchBudgetMonthlyUsdDefault', () => {
  const key = 'platformLakeResearchBudgetMonthlyUsdDefault';

  it('is a registered number setting defaulting to $50', () => {
    expect(SettingKeySchema.safeParse(key).success).toBe(true);
    expect(settingsMap[key]).toMatchObject({ type: 'number', defaultValue: 50 });
    expect(PLATFORM_LAKE_RESEARCH_BUDGET_MONTHLY_USD_DEFAULT).toBe(50);
  });

  it('accepts 0 and rejects a negative value', () => {
    const schema = settingsMap[key].schema;
    expect(schema.safeParse(0).success).toBe(true);
    expect(schema.safeParse(-1).success).toBe(false);
  });
});

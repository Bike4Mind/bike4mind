import { describe, expect, it } from 'vitest';
import type { AnalyticsByCountry, CountryRow } from '@client/app/utils/analyticsByCountry';
import { countryValues, MIN_MAP_KNOWN_SHARE, shouldShowCountryMap, topCountries } from './whereUsersAre';

const row = (country: string, value: number): CountryRow => ({ country, value, previous: null, share: null });

describe('shouldShowCountryMap', () => {
  it('shows the map from 30% known-country coverage up', () => {
    expect(shouldShowCountryMap(MIN_MAP_KNOWN_SHARE)).toBe(true);
    expect(shouldShowCountryMap(0.9)).toBe(true);
  });

  it('hides the map below 30% coverage or without data', () => {
    expect(shouldShowCountryMap(0.29)).toBe(false);
    expect(shouldShowCountryMap(0)).toBe(false);
    expect(shouldShowCountryMap(null)).toBe(false);
  });
});

describe('topCountries', () => {
  it('keeps the five largest countries with a count in the current period', () => {
    const data = {
      countries: [row('US', 9), row('IN', 7), row('GB', 5), row('JP', 4), row('DE', 3), row('BR', 2), row('FR', 0)],
    } as AnalyticsByCountry;
    expect(topCountries(data).map(entry => entry.country)).toEqual(['US', 'IN', 'GB', 'JP', 'DE']);
    expect(topCountries({ countries: [row('US', 1), row('FR', 0)] } as AnalyticsByCountry)).toHaveLength(1);
  });
});

describe('countryValues', () => {
  it('maps each country to its value', () => {
    expect(countryValues([row('US', 9), row('JP', 4)])).toEqual({ US: 9, JP: 4 });
  });
});

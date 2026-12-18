import type { AnalyticsByCountry, CountryRow } from '@client/app/utils/analyticsByCountry';

/** Below this share of users with a known country, a map would mostly show what is missing. */
export const MIN_MAP_KNOWN_SHARE = 0.3;
export const WHERE_USERS_TOP_COUNT = 5;

export const shouldShowCountryMap = (knownShare: number | null): boolean =>
  knownShare !== null && knownShare >= MIN_MAP_KNOWN_SHARE;

/** The largest known countries; the server already sorts them largest first. */
export const topCountries = (data: AnalyticsByCountry, count = WHERE_USERS_TOP_COUNT): CountryRow[] =>
  data.countries.filter(row => row.value > 0).slice(0, count);

/** Country to value, for the map's shading. */
export const countryValues = (rows: readonly CountryRow[]): Record<string, number> =>
  Object.fromEntries(rows.map(row => [row.country, row.value]));

import { ANALYTICS_UNKNOWN_COUNTRY, AuthEventModel, User } from '@bike4mind/database';

const DAY_MS = 24 * 60 * 60 * 1000;
const USER_BATCH = 1000;
const OBJECT_ID = /^[a-f\d]{24}$/i;
const COUNTRY_CODE = /^[A-Z]{2}$/;
/** CloudFront sends XX when it cannot place a viewer; ZZ is the user-assigned "unknown" code. */
const NOT_A_COUNTRY = ['XX', 'ZZ'];

/** How far back a sign-in still decides a user's country; matches AuthEvent retention (AuthEventModel.ts). */
export const COUNTRY_LOOKBACK_DAYS = 90;

/** An ISO 3166-1 alpha-2 code, or null for anything that does not name a country. */
export const normalizeCountry = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return COUNTRY_CODE.test(code) && !NOT_A_COUNTRY.includes(code) ? code : null;
};

/**
 * The country rule shared by the analytics rollup and the users list filter: where the user last signed
 * in (within COUNTRY_LOOKBACK_DAYS), else where they signed up, else unknown.
 */
export const userCountry = (lastLoginCountry: unknown, signupCountry: unknown): string =>
  normalizeCountry(lastLoginCountry) ?? normalizeCountry(signupCountry) ?? ANALYTICS_UNKNOWN_COUNTRY;

type CountryOptions = { deadlineMs: number };

async function lastLoginCountries(userIds: string[], asOf: Date, { deadlineMs }: CountryOptions) {
  const since = new Date(asOf.getTime() - COUNTRY_LOOKBACK_DAYS * DAY_MS);
  const countries = new Map<string, string>();
  for (let i = 0; i < userIds.length; i += USER_BATCH) {
    // Served by the { userId, createdAt } index; a sign-in without a usable country does not hide an older one.
    const rows = await AuthEventModel.aggregate<{ _id: string; country: string }>([
      {
        $match: {
          userId: { $in: userIds.slice(i, i + USER_BATCH) },
          type: 'login',
          createdAt: { $gte: since, $lt: asOf },
          country: { $regex: COUNTRY_CODE, $nin: NOT_A_COUNTRY },
        },
      },
      { $sort: { userId: 1, createdAt: -1 } },
      { $group: { _id: '$userId', country: { $first: '$country' } } },
    ]).option({ maxTimeMS: deadlineMs });
    for (const row of rows) countries.set(row._id, row.country);
  }
  return countries;
}

async function signupCountries(userIds: string[], { deadlineMs }: CountryOptions) {
  const valid = userIds.filter(id => OBJECT_ID.test(id));
  const countries = new Map<string, unknown>();
  for (let i = 0; i < valid.length; i += USER_BATCH) {
    const rows = await User.find({ _id: { $in: valid.slice(i, i + USER_BATCH) } })
      .select('signupMeta.country')
      .maxTimeMS(deadlineMs)
      .lean<{ _id: unknown; signupMeta?: { country?: unknown } | null }[]>();
    for (const row of rows) countries.set(String(row._id), row.signupMeta?.country);
  }
  return countries;
}

/** Each user's country (see userCountry) as of `asOf`: only sign-ins before it count. */
export async function resolveUserCountries(
  userIds: Iterable<string>,
  asOf: Date,
  options: CountryOptions
): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  const logins = await lastLoginCountries(ids, asOf, options);
  const signups = await signupCountries(
    ids.filter(id => !logins.has(id)),
    options
  );
  return new Map(ids.map(id => [id, userCountry(logins.get(id), signups.get(id))]));
}

/** Users per country, largest first; every id lands in exactly one bucket, so the counts sum to the id count. */
export function countByCountry(userIds: Iterable<string>, countries: Map<string, string>): Record<string, number> {
  const counts = new Map<string, number>();
  for (const id of new Set(userIds)) {
    const country = countries.get(id) ?? ANALYTICS_UNKNOWN_COUNTRY;
    counts.set(country, (counts.get(country) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/** A signup cohort split by country and verdict; sums to the cohort's legit and suspected counts. */
export function signupsByCountry(
  legitIds: readonly string[],
  suspectedIds: readonly string[],
  countries: Map<string, string>
): Record<string, { legit: number; suspected: number }> {
  const out: Record<string, { legit: number; suspected: number }> = {};
  const add = (id: string, verdict: 'legit' | 'suspected') => {
    const country = countries.get(id) ?? ANALYTICS_UNKNOWN_COUNTRY;
    out[country] ??= { legit: 0, suspected: 0 };
    out[country][verdict] += 1;
  };
  for (const id of legitIds) add(id, 'legit');
  for (const id of suspectedIds) add(id, 'suspected');
  return out;
}

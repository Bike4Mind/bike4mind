import { describe, expect, it } from 'vitest';
import { ANALYTICS_UNKNOWN_COUNTRY } from '@bike4mind/database';
import { COUNTRY_FILTER_UNKNOWN, AdminUsersQuerySchema } from '../../app/utils/adminUsersFilter';
import { userCountry } from '../../analytics/countryRollup';
import { buildAdminUsersMatch } from './adminUsersQuery';

const idOf = (n: number) => String(n).padStart(24, 'a');
type Condition = Record<string, unknown>;
type User = { id: string; signup: unknown };

const hasRegex = (value: unknown, condition: unknown): boolean => {
  const { $regex, $options } = condition as { $regex: string; $options: string };
  return typeof value === 'string' && new RegExp($regex, $options).test(value);
};

/** A just-enough evaluator for the operators the Country condition uses. */
function matches(condition: Condition, user: User): boolean {
  return Object.entries(condition).every(([key, expected]) => {
    if (key === '$or') return (expected as Condition[]).some(branch => matches(branch, user));
    if (key === '$nor') return !(expected as Condition[]).some(branch => matches(branch, user));
    if (key === '_id') {
      const { $in, $nin } = expected as { $in?: { objectId: string }[]; $nin?: { objectId: string }[] };
      const listed = (ids: { objectId: string }[]) => ids.some(entry => entry.objectId === user.id);
      return ($in ? listed($in) : true) && ($nin ? !listed($nin) : true);
    }
    if (key === 'signupMeta.country') return hasRegex(user.signup, expected);
    throw new Error(`unexpected key ${key}`);
  });
}

const LOGINS: [string, string | undefined][] = [
  ['same', 'US'],
  ['different', 'JP'],
  ['none', undefined],
];
const SIGNUPS: [string, unknown][] = [
  ['valid', 'US'],
  ['lowercase', 'us'],
  ['padded', ' US '],
  ['xx', 'XX'],
  ['zz', 'zz'],
  ['three letters', 'USA'],
  ['non-string', 42],
  ['missing', undefined],
];

describe('country filter condition', () => {
  const cases = LOGINS.flatMap(([loginLabel, login]) =>
    SIGNUPS.map(([signupLabel, signup]) => ({ name: `${loginLabel} login, ${signupLabel} signup`, login, signup }))
  );
  const users = cases.map((entry, index) => ({ ...entry, id: idOf(index) }));
  const logins = users.filter(user => user.login);
  const countryLoginUserIds = (country: string) => ({
    matching: logins.filter(user => user.login === country).map(user => user.id),
    other: logins.filter(user => user.login !== country).map(user => user.id),
  });
  const context = (country: string) => ({
    now: new Date('2026-10-27T12:00:00.000Z'),
    organizationIds: [],
    toObjectId: (id: string) => ({ objectId: id }),
    countryLoginUserIds: countryLoginUserIds(country),
  });

  it.each(['US', 'JP', COUNTRY_FILTER_UNKNOWN])('selects exactly the users userCountry puts in %s', country => {
    const condition = (buildAdminUsersMatch({ country }, context(country)).$and as Condition[])[0];
    for (const user of users) {
      expect(matches(condition, { id: user.id, signup: user.signup }), user.name).toBe(
        userCountry(user.login, user.signup) === country
      );
    }
  });

  it('shares its unknown value with the analytics rollup', () => {
    expect(COUNTRY_FILTER_UNKNOWN).toBe(ANALYTICS_UNKNOWN_COUNTRY);
  });

  it('drops ids that are not ObjectIds and needs the ids resolved', () => {
    const [condition] = buildAdminUsersMatch(
      { country: 'US' },
      { ...context('US'), countryLoginUserIds: { matching: ['nope', idOf(1)], other: [] } }
    ).$and as Condition[];
    expect(JSON.stringify(condition)).toContain(`{"_id":{"$in":[{"objectId":"${idOf(1)}"}]}}`);
    expect(() => buildAdminUsersMatch({ country: 'US' }, { ...context('US'), countryLoginUserIds: undefined })).toThrow(
      'countryLoginUserIds'
    );
  });
});

describe('country filter schema', () => {
  it.each(['US', 'JP', 'unknown'])('accepts %s', country => {
    expect(AdminUsersQuerySchema.parse({ country }).country).toBe(country);
  });

  it.each(['us', 'USA', 'XX', 'ZZ', '', 'Unknown', 'U1'])('rejects %p', country => {
    expect(AdminUsersQuerySchema.safeParse({ country }).success).toBe(false);
  });
});

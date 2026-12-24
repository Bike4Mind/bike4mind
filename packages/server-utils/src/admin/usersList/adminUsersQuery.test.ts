import { describe, expect, it } from 'vitest';
import { ForbiddenError } from '@bike4mind/common';
import { AdminUsersQuerySchema, assertCanFilterByPlan, canReadUserPlans } from '../../app/utils/adminUsersFilter';
import { ACQUISITION_FOLDED_FIELD_LIMIT } from '../../lib/subscriptions/acquisitionLimits';
import {
  adminUsersSort,
  buildAdminUsersMatch,
  organizationNamesOf,
  type AdminUsersQueryContext,
} from './adminUsersQuery';

const now = new Date('2026-10-27T12:00:00.000Z');
const context: AdminUsersQueryContext = {
  now,
  organizationIds: ['org-1'],
  toObjectId: id => ({ objectId: id }),
};

const conditionsOf = (match: Record<string, unknown>) => (match.$and ?? []) as Record<string, unknown>[];

describe('buildAdminUsersMatch', () => {
  it('matches everyone for an empty filter', () => {
    expect(buildAdminUsersMatch({}, context)).toEqual({});
  });

  it('searches name, username and email, and the id when the term is one', () => {
    const [byText] = conditionsOf(buildAdminUsersMatch({ search: 'a.b' }, context));
    expect(byText).toEqual({
      $or: [
        { name: { $regex: 'a\\.b', $options: 'i' } },
        { username: { $regex: 'a\\.b', $options: 'i' } },
        { email: { $regex: 'a\\.b', $options: 'i' } },
      ],
    });

    const id = '0123456789abcdef01234567';
    const [byId] = conditionsOf(buildAdminUsersMatch({ search: id }, context));
    expect((byId.$or as unknown[]).at(-1)).toEqual({ _id: { objectId: id } });
  });

  it('matches the provider end-user id when the term is a 64-hex digest, case-insensitively', () => {
    const digest = 'AB'.repeat(32);
    const [byDigest] = conditionsOf(buildAdminUsersMatch({ search: digest }, context));
    expect((byDigest.$or as unknown[]).at(-1)).toEqual({ providerEndUserId: digest.toLowerCase() });

    const [byText] = conditionsOf(buildAdminUsersMatch({ search: 'ab'.repeat(31) }, context));
    expect(JSON.stringify(byText)).not.toContain('providerEndUserId');
  });

  it('also matches the platform account behind a platform end-user digest', () => {
    const digest = 'cd'.repeat(32);
    const owner = '0123456789abcdef01234567';
    const [byDigest] = conditionsOf(
      buildAdminUsersMatch({ search: digest }, { ...context, platformEndUserOwnerIds: [owner, 'not-an-id'] })
    );
    expect((byDigest.$or as unknown[]).slice(-2)).toEqual([
      { providerEndUserId: digest },
      { _id: { $in: [{ objectId: owner }] } },
    ]);
  });

  it('reads the Admin tag as the isAdmin flag', () => {
    expect(conditionsOf(buildAdminUsersMatch({ tags: ['Admin'] }, context))).toEqual([{ isAdmin: true }]);
    expect(conditionsOf(buildAdminUsersMatch({ tags: ['Admin', 'beta'] }, context))).toEqual([
      { $or: [{ isAdmin: true }, { tags: { $in: ['beta'] } }] },
    ]);
  });

  it('narrows by organization ids, plus unassigned users when asked', () => {
    expect(conditionsOf(buildAdminUsersMatch({ orgSearch: ['Acme', 'Unassigned'] }, context))).toEqual([
      { $or: [{ organizationId: { $in: ['org-1'] } }, { organizationId: null }] },
    ]);
    expect(buildAdminUsersMatch({ orgSearch: ['all'] }, context)).toEqual({});
  });

  it.each([
    ['active', { isBanned: { $ne: true }, isModerated: { $ne: true } }],
    ['suspended', { isBanned: true }],
    ['restricted', { isModerated: true, isBanned: { $ne: true } }],
  ] as const)('maps status %s', (status, expected) => {
    expect(conditionsOf(buildAdminUsersMatch({ status }, context))).toEqual([expected]);
  });

  it('matches an email domain and its subdomains but not a lookalike', () => {
    const [condition] = conditionsOf(buildAdminUsersMatch({ emailDomain: 'example.com' }, context));
    const { $regex, $options } = condition.email as { $regex: string; $options: string };
    const pattern = new RegExp($regex, $options);
    expect(pattern.test('bot@example.com')).toBe(true);
    expect(pattern.test('bot@mail.EXAMPLE.com')).toBe(true);
    expect(pattern.test('bot@notexample.com')).toBe(false);
    expect(pattern.test('bot@example.com.evil')).toBe(false);
  });

  it('treats email signup as no identity provider', () => {
    expect(conditionsOf(buildAdminUsersMatch({ signupMethod: 'email' }, context))).toEqual([
      { $or: [{ authProviders: { $exists: false } }, { authProviders: { $size: 0 } }] },
    ]);
    expect(conditionsOf(buildAdminUsersMatch({ signupMethod: 'github' }, context))).toEqual([
      { 'authProviders.strategy': 'github' },
    ]);
  });

  it('maps verified, signed-up window and risk band', () => {
    expect(conditionsOf(buildAdminUsersMatch({ verified: 'no', signedUp: 'hour', risk: 'high' }, context))).toEqual([
      { emailVerified: { $ne: true } },
      { createdAt: { $gte: new Date('2026-10-27T11:00:00.000Z') } },
      { 'signupGrantAssessment.band': 'review' },
    ]);
  });

  it('matches the holders of one admin role', () => {
    expect(conditionsOf(buildAdminUsersMatch({ adminRole: '0123456789abcdef01234567' }, context))).toEqual([
      { adminRoleIds: { objectId: '0123456789abcdef01234567' } },
    ]);
  });

  it('matches the accounts that signed up through one client, stating the partial index filter', () => {
    expect(conditionsOf(buildAdminUsersMatch({ signupClient: 'b4m_app_0011aabb' }, context))).toEqual([
      { signupClientId: { $type: 'string', $eq: 'b4m_app_0011aabb' } },
    ]);
  });

  it('maps the signup chart window, end exclusive, alongside a signed-up window', () => {
    expect(
      conditionsOf(
        buildAdminUsersMatch(
          { signedUp: 'hour', createdFrom: '2026-10-27T10:00:00.000Z', createdTo: '2026-10-27T11:00:00.000Z' },
          context
        )
      )
    ).toEqual([
      { createdAt: { $gte: new Date('2026-10-27T11:00:00.000Z') } },
      { createdAt: { $gte: new Date('2026-10-27T10:00:00.000Z'), $lt: new Date('2026-10-27T11:00:00.000Z') } },
    ]);
    expect(conditionsOf(buildAdminUsersMatch({ createdTo: '2026-10-27T11:00:00.000Z' }, context))).toEqual([
      { createdAt: { $lt: new Date('2026-10-27T11:00:00.000Z') } },
    ]);
  });

  it('maps the internal and synthetic flags, an absent flag counting as no', () => {
    expect(conditionsOf(buildAdminUsersMatch({ isInternal: 'yes', isSynthetic: 'no' }, context))).toEqual([
      { isInternal: true },
      { isSynthetic: { $ne: true } },
    ]);
    expect(conditionsOf(buildAdminUsersMatch({ isInternal: 'no', isSynthetic: 'yes' }, context))).toEqual([
      { isInternal: { $ne: true } },
      { isSynthetic: true },
    ]);
  });

  it('maps the last-active and first-value windows, end exclusive', () => {
    const from = '2026-10-01T00:00:00.000Z';
    const to = '2026-10-08T00:00:00.000Z';
    expect(
      conditionsOf(
        buildAdminUsersMatch(
          { lastActiveFrom: from, lastActiveTo: to, firstValueFrom: from, firstValueTo: to },
          context
        )
      )
    ).toEqual([
      { lastActiveAt: { $gte: new Date(from), $lt: new Date(to) } },
      { firstValueAt: { $gte: new Date(from), $lt: new Date(to) } },
    ]);
  });
});

describe('AdminUsersQuerySchema date ranges', () => {
  const from = '2026-10-01T00:00:00.000Z';
  const to = '2026-10-08T00:00:00.000Z';

  it.each([
    ['lastActiveFrom', 'lastActiveTo'],
    ['firstValueFrom', 'firstValueTo'],
  ])('accepts a %s..%s window and rejects a half, empty, malformed or reversed one', (fromKey, toKey) => {
    expect(AdminUsersQuerySchema.safeParse({ [fromKey]: from, [toKey]: to }).success).toBe(true);
    expect(AdminUsersQuerySchema.safeParse({ [fromKey]: from }).success).toBe(false);
    expect(AdminUsersQuerySchema.safeParse({ [toKey]: to }).success).toBe(false);
    expect(AdminUsersQuerySchema.safeParse({ [fromKey]: '', [toKey]: to }).success).toBe(false);
    expect(AdminUsersQuerySchema.safeParse({ [fromKey]: '2026-10-01', [toKey]: to }).success).toBe(false);
    expect(AdminUsersQuerySchema.safeParse({ [fromKey]: to, [toKey]: from }).success).toBe(false);
    expect(AdminUsersQuerySchema.safeParse({ [fromKey]: from, [toKey]: from }).success).toBe(false);
  });

  it('accepts only yes or no for the internal and synthetic flags', () => {
    expect(AdminUsersQuerySchema.parse({ isInternal: 'yes', isSynthetic: 'no' })).toMatchObject({
      isInternal: 'yes',
      isSynthetic: 'no',
    });
    expect(AdminUsersQuerySchema.safeParse({ isInternal: 'true' }).success).toBe(false);
    expect(AdminUsersQuerySchema.safeParse({ isSynthetic: '' }).success).toBe(false);
  });
});

describe('organizationNamesOf', () => {
  it('returns null when the filter does not narrow by organization', () => {
    expect(organizationNamesOf({})).toBeNull();
    expect(organizationNamesOf({ orgSearch: ['all', 'Acme'] })).toBeNull();
    expect(organizationNamesOf({ orgSearch: ['Acme', 'Unassigned'] })).toEqual(['Acme']);
  });
});

describe('buildAdminUsersMatch hasApiKey', () => {
  const keyed = { ...context, liveApiKeyUserIds: ['b'.repeat(24), 'not-an-object-id'] };

  it('matches the resolved live-key holders by _id, skipping ids that are not ObjectIds', () => {
    expect(conditionsOf(buildAdminUsersMatch({ hasApiKey: 'yes' }, keyed))).toEqual([
      { _id: { $in: [{ objectId: 'b'.repeat(24) }] } },
    ]);
    expect(conditionsOf(buildAdminUsersMatch({ hasApiKey: 'no' }, keyed))).toEqual([
      { _id: { $nin: [{ objectId: 'b'.repeat(24) }] } },
    ]);
  });

  it('refuses a key filter whose holders were not resolved', () => {
    expect(() => buildAdminUsersMatch({ hasApiKey: 'yes' }, context)).toThrow('liveApiKeyUserIds');
  });
});

describe('buildAdminUsersMatch plan', () => {
  const paid = 'b'.repeat(24);
  const comped = 'c'.repeat(24);
  const resolved = { ...context, planUserIds: { paid: [paid, 'not-an-object-id'], comped: [comped] } };

  it('matches the resolved plan holders by _id, never the legacy level', () => {
    expect(conditionsOf(buildAdminUsersMatch({ plan: 'paid' }, resolved))).toEqual([
      { _id: { $in: [{ objectId: paid }] } },
    ]);
    expect(conditionsOf(buildAdminUsersMatch({ plan: 'comped' }, resolved))).toEqual([
      { _id: { $in: [{ objectId: comped }] } },
    ]);
    expect(conditionsOf(buildAdminUsersMatch({ plan: 'free' }, resolved))).toEqual([
      { _id: { $nin: [{ objectId: paid }, { objectId: comped }] } },
    ]);
  });

  it('refuses a plan filter whose holders were not resolved', () => {
    expect(() => buildAdminUsersMatch({ plan: 'paid' }, context)).toThrow('planUserIds');
  });

  it('reads an old level value as the matching plan', () => {
    expect(AdminUsersQuerySchema.parse({ plan: 'PaidUser' }).plan).toBe('paid');
    expect(AdminUsersQuerySchema.parse({ plan: 'DemoUser' }).plan).toBe('free');
    expect(AdminUsersQuerySchema.safeParse({ plan: 'VIPUser' }).success).toBe(false);
  });

  it('reads plans only with the subscription read permission', () => {
    const delegate = (...adminPermissions: string[]) => ({ isAdmin: false, adminPermissions });
    expect(canReadUserPlans({ isAdmin: true })).toBe(true);
    expect(canReadUserPlans(delegate('support:read'))).toBe(true);
    expect(canReadUserPlans(delegate('credits:adjust'))).toBe(true);
    expect(canReadUserPlans(delegate('users:moderate'))).toBe(false);
    expect(() => assertCanFilterByPlan({ plan: 'free' }, false)).toThrow(ForbiddenError);
    expect(() => assertCanFilterByPlan({}, false)).not.toThrow();
    expect(() => assertCanFilterByPlan({ plan: 'paid' }, true)).not.toThrow();
  });
});

describe('buildAdminUsersMatch analytics cohorts', () => {
  const id = 'c'.repeat(24);
  const createdFrom = '2026-10-01T00:00:00.000Z';
  const createdTo = '2026-11-01T00:00:00.000Z';
  const resolved = {
    ...context,
    verdictUserIds: [id, 'not-an-object-id'],
    activeUserIds: ['d'.repeat(24)],
    funnelStepUserIds: [],
    acquisitionUserIds: ['e'.repeat(24)],
  };

  it('matches the resolved acquisition row by _id, and needs it resolved', () => {
    expect(
      conditionsOf(buildAdminUsersMatch({ acqUnattributed: 'true', createdFrom, createdTo }, resolved)).at(-1)
    ).toEqual({ _id: { $in: [{ objectId: 'e'.repeat(24) }] } });
    expect(() => buildAdminUsersMatch({ acqSource: 'ads', createdFrom, createdTo }, context)).toThrow(
      'acquisitionUserIds'
    );
  });

  it('matches the resolved verdict cohort by _id inside the created window', () => {
    expect(conditionsOf(buildAdminUsersMatch({ verdict: 'legit', createdFrom, createdTo }, resolved))).toEqual([
      { createdAt: { $gte: new Date(createdFrom), $lt: new Date(createdTo) } },
      { _id: { $in: [{ objectId: id }] } },
    ]);
  });

  it('matches the users active in the window', () => {
    expect(conditionsOf(buildAdminUsersMatch({ activeFrom: '2026-10-03', activeTo: '2026-10-03' }, resolved))).toEqual([
      { _id: { $in: [{ objectId: 'd'.repeat(24) }] } },
    ]);
  });

  it('matches nobody when the funnel step resolved to no users', () => {
    expect(conditionsOf(buildAdminUsersMatch({ funnelStep: 'paid', createdFrom, createdTo }, resolved)).at(-1)).toEqual(
      {
        _id: { $in: [] },
      }
    );
  });

  it('matches the accounts the AI advisory flags, with no window of its own', () => {
    expect(conditionsOf(buildAdminUsersMatch({ aiVerdict: 'abuse' }, { ...context, aiAbuseUserIds: [id] }))).toEqual([
      { _id: { $in: [{ objectId: id }] } },
    ]);
    expect(() => buildAdminUsersMatch({ aiVerdict: 'abuse' }, context)).toThrow('aiAbuseUserIds');
  });

  it('refuses a cohort filter whose users were not resolved', () => {
    expect(() => buildAdminUsersMatch({ verdict: 'suspected', createdFrom, createdTo }, context)).toThrow(
      'verdictUserIds'
    );
    expect(() => buildAdminUsersMatch({ activeFrom: '2026-10-01', activeTo: '2026-10-07' }, context)).toThrow(
      'activeUserIds'
    );
    expect(() => buildAdminUsersMatch({ funnelStep: 'signedUp', createdFrom, createdTo }, context)).toThrow(
      'funnelStepUserIds'
    );
  });
});

describe('adminUsersSort', () => {
  it('breaks ties on _id in the same direction', () => {
    expect(adminUsersSort('currentCredits', 'asc')).toEqual({ currentCredits: 1, _id: 1 });
    expect(adminUsersSort('createdAt', 'desc')).toEqual({ createdAt: -1, _id: -1 });
  });
});

describe('AdminUsersQuerySchema', () => {
  it('defaults to the first page of 25, newest first', () => {
    expect(AdminUsersQuerySchema.parse({})).toMatchObject({
      page: 1,
      limit: 25,
      sortField: 'createdAt',
      sortOrder: 'desc',
    });
  });

  it('accepts only the list page sizes and known sorts', () => {
    expect(AdminUsersQuerySchema.parse({ limit: '100' }).limit).toBe(100);
    expect(AdminUsersQuerySchema.safeParse({ limit: '10' }).success).toBe(false);
    expect(AdminUsersQuerySchema.safeParse({ sortField: 'password' }).success).toBe(false);
  });

  it('normalizes a domain and rejects one that is not', () => {
    expect(AdminUsersQuerySchema.parse({ emailDomain: ' Example.COM ' }).emailDomain).toBe('example.com');
    expect(AdminUsersQuerySchema.safeParse({ emailDomain: 'a$b' }).success).toBe(false);
  });

  const month = { createdFrom: '2026-10-01T00:00:00.000Z', createdTo: '2026-11-01T00:00:00.000Z' };
  const issuesOf = (query: Record<string, string>) => {
    const parsed = AdminUsersQuerySchema.safeParse(query);
    return parsed.success ? [] : parsed.error.issues.map(issue => issue.message);
  };

  it('takes a verdict or funnel step only with a created window of at most 93 days', () => {
    expect(AdminUsersQuerySchema.parse({ ...month, verdict: 'legit', funnelStep: 'cameBack' })).toMatchObject({
      verdict: 'legit',
      funnelStep: 'cameBack',
    });
    expect(issuesOf({ verdict: 'legit', createdFrom: month.createdFrom })).toEqual([
      'verdict needs both createdFrom and createdTo',
    ]);
    expect(issuesOf({ funnelStep: 'paid' })).toEqual(['funnelStep needs both createdFrom and createdTo']);
    expect(
      issuesOf({ verdict: 'legit', createdFrom: month.createdFrom, createdTo: '2027-01-03T00:00:00.000Z' })
    ).toEqual([expect.stringContaining('at most 93 days')]);
    expect(issuesOf({ verdict: 'legit', createdFrom: month.createdTo, createdTo: month.createdFrom })).toHaveLength(1);
    // The window alone keeps its old meaning, with no span cap.
    expect(issuesOf({ createdFrom: '2020-01-01T00:00:00.000Z', createdTo: month.createdTo })).toEqual([]);
  });

  it('takes an active window of real UTC days, both ends, in order, at most 366 days', () => {
    expect(AdminUsersQuerySchema.parse({ activeFrom: '2026-10-03', activeTo: '2026-10-03' })).toMatchObject({
      activeFrom: '2026-10-03',
      activeTo: '2026-10-03',
    });
    expect(issuesOf({ activeFrom: '2025-10-01', activeTo: '2026-10-01' })).toEqual([]);
    expect(issuesOf({ activeFrom: '2025-10-01', activeTo: '2026-10-02' })).toEqual([
      expect.stringContaining('at most 366 days'),
    ]);
    expect(issuesOf({ activeFrom: '2026-10-03' })).toEqual(['activeFrom and activeTo must be set together']);
    expect(issuesOf({ activeTo: '2026-10-03' })).toEqual(['activeFrom and activeTo must be set together']);
    expect(issuesOf({ activeFrom: '2026-10-04', activeTo: '2026-10-03' })).toEqual([
      'activeTo must not be before activeFrom',
    ]);
    expect(issuesOf({ activeFrom: '2026-02-30', activeTo: '2026-03-01' })).toHaveLength(1);
    expect(issuesOf({ activeFrom: '2026-10-03T00:00:00Z', activeTo: '2026-10-04' })).toHaveLength(1);
  });

  it('takes an acquisition row only with a created window of at most 93 days', () => {
    expect(
      AdminUsersQuerySchema.parse({
        ...month,
        acqTouch: 'last',
        acqSource: ' ads ',
        acqConverted: 'true',
        acqWindow: '7',
      })
    ).toMatchObject({ acqTouch: 'last', acqSource: 'ads', acqConverted: 'true', acqWindow: '7' });
    expect(issuesOf({ acqSource: 'ads' })).toEqual(['acqSource needs both createdFrom and createdTo']);
    expect(issuesOf({ acqUnattributed: 'true' })).toEqual(['acqUnattributed needs both createdFrom and createdTo']);
    expect(issuesOf({ createdFrom: '2026-01-01T00:00:00.000Z', createdTo: month.createdTo, acqSource: 'ads' })).toEqual(
      [expect.stringContaining('93 days')]
    );
  });

  it.each(['acqSource', 'acqMedium', 'acqCampaign'] as const)('bounds a folded %s without truncation', key => {
    const value = 'i̇'.repeat(128);
    const query = { ...month, acqSource: 'ads', [key]: value };
    expect(AdminUsersQuerySchema.parse(query)[key]).toBe(value);
    expect(issuesOf({ ...query, [key]: value + 'x' })).toHaveLength(1);
  });

  it('rejects an empty or over-long part, a stray acq key and an unattributed row with a source', () => {
    expect(issuesOf({ ...month, acqSource: '   ' })).toHaveLength(1);
    expect(issuesOf({ ...month, acqSource: 'a'.repeat(ACQUISITION_FOLDED_FIELD_LIMIT + 1) })).toHaveLength(1);
    expect(issuesOf({ ...month, acqMedium: 'cpc' })).toEqual(['acqMedium needs acqSource or acqUnattributed']);
    expect(issuesOf({ ...month, acqUnattributed: 'true', acqSource: 'ads' })).toEqual([
      'acqUnattributed excludes acqSource',
    ]);
    expect(issuesOf({ ...month, acqUnattributed: 'true', acqCampaign: 'spring' })).toEqual([
      'acqCampaign excludes acqUnattributed',
    ]);
    expect(issuesOf({ ...month, acqSource: 'ads', acqWindow: '14' })).toHaveLength(1);
    expect(issuesOf({ ...month, acqUnattributed: 'yes' })).toHaveLength(1);
  });

  it('rejects unknown verdicts and funnel steps', () => {
    expect(issuesOf({ ...month, verdict: 'unclassified' })).toHaveLength(1);
    expect(issuesOf({ ...month, funnelStep: 'bought' })).toHaveLength(1);
  });
});

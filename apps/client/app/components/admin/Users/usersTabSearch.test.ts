import { describe, expect, it } from 'vitest';
import { ADMIN_TAB_PARAM, ADMIN_USERS_TAB_SLUG } from '@bike4mind/common';
import {
  type UsersListParams,
  CLEARED_FILTER_PARAMS,
  DEFAULT_USERS_PARAMS,
  USERS_SEARCH_PARSERS,
  countActiveFilters,
  isSameUsersView,
  migrateStoredUsersParams,
  usersViewFromSearch,
  usersTabLinkSearch,
  usersViewToSearch,
} from './usersTabSearch';

const UNSET_FILTERS = {
  status: undefined,
  plan: undefined,
  emailDomain: undefined,
  signupMethod: undefined,
  verified: undefined,
  hasApiKey: undefined,
  signedUp: undefined,
  risk: undefined,
};
const DEFAULT_VIEW = {
  page: 1,
  limit: 25,
  sortField: 'createdAt',
  sortOrder: 'desc',
  orgSearch: ['all'],
  tags: [],
  groupBy: undefined,
  ...UNSET_FILTERS,
};
const UNWRITTEN = {
  limit: undefined,
  sort: undefined,
  order: undefined,
  org: undefined,
  tags: undefined,
  groupBy: undefined,
  recentSignups: undefined,
  domain: undefined,
  method: undefined,
  keys: undefined,
  status: undefined,
  plan: undefined,
  verified: undefined,
  signedUp: undefined,
  risk: undefined,
};

describe('USERS_SEARCH_PARSERS', () => {
  it('coerces valid values and drops invalid ones', () => {
    expect(USERS_SEARCH_PARSERS.page('3')).toBe(3);
    expect(USERS_SEARCH_PARSERS.page(0)).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.page(1e21)).toBeUndefined();

    expect(USERS_SEARCH_PARSERS.limit(50)).toBe(50);
    expect(USERS_SEARCH_PARSERS.limit(10)).toBeUndefined();

    expect(USERS_SEARCH_PARSERS.sort('lastActiveAt')).toBe('lastActiveAt');
    expect(USERS_SEARCH_PARSERS.sort('password')).toBeUndefined();

    expect(USERS_SEARCH_PARSERS.status('suspended')).toBe('suspended');
    expect(USERS_SEARCH_PARSERS.status('deleted')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.domain(' Example.COM ')).toBe('example.com');
    expect(USERS_SEARCH_PARSERS.domain('a b')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.keys('yes')).toBe('yes');
    expect(USERS_SEARCH_PARSERS.risk('extreme')).toBeUndefined();

    expect(USERS_SEARCH_PARSERS.userId('0123456789abcdef01234567')).toBe('0123456789abcdef01234567');
    expect(USERS_SEARCH_PARSERS.userId('0123456789ABCDEF01234567')).toBe('0123456789abcdef01234567');
    expect(USERS_SEARCH_PARSERS.userId('../organizations')).toBeUndefined();
  });

  it('reads a list from an array or a lone string, dropping non-strings and blanks', () => {
    expect(USERS_SEARCH_PARSERS.tags(['Admin', '', 7, 'Beta'])).toEqual(['Admin', 'Beta']);
    expect(USERS_SEARCH_PARSERS.org('Acme')).toEqual(['Acme']);
    expect(USERS_SEARCH_PARSERS.tags({ not: 'a list' })).toBeUndefined();
  });
});

describe('usersViewFromSearch', () => {
  it('is undefined when the URL carries no view param, so the stored view is restored', () => {
    expect(usersViewFromSearch({ tab: 'users', userId: 'u1' })).toBeUndefined();
    expect(usersViewFromSearch({ page: 'abc', order: 'sideways' })).toBeUndefined();
  });

  it('fills every missing view param with its default, unset filters included', () => {
    expect(usersViewFromSearch({ page: 3, tags: ['Admin'], status: 'restricted', domain: 'example.com' })).toEqual({
      ...DEFAULT_VIEW,
      page: 3,
      tags: ['Admin'],
      status: 'restricted',
      emailDomain: 'example.com',
    });
  });

  it('opens an old last-hour link as the Signed up filter', () => {
    expect(usersViewFromSearch({ recentSignups: 'hour', groupBy: 'emailDomain' })).toMatchObject({
      signedUp: 'hour',
      groupBy: 'emailDomain',
    });
  });
});

describe('usersViewToSearch', () => {
  it('writes only page for the default view', () => {
    expect(usersViewToSearch(DEFAULT_USERS_PARAMS)).toEqual({ ...UNWRITTEN, page: 1 });
  });

  it('writes every non-default value and never the free-text search', () => {
    const params: UsersListParams = {
      ...DEFAULT_USERS_PARAMS,
      page: 2,
      limit: 100,
      sortField: 'currentCredits',
      sortOrder: 'asc',
      orgSearch: ['Acme', 'Unassigned'],
      tags: ['Admin'],
      status: 'suspended',
      emailDomain: 'example.com',
      signupMethod: 'github',
      hasApiKey: 'no',
      signedUp: 'week',
      search: 'someone@example.org',
    };
    const search = usersViewToSearch(params);
    expect(search).toEqual({
      ...UNWRITTEN,
      page: 2,
      limit: 100,
      sort: 'currentCredits',
      order: 'asc',
      org: ['Acme', 'Unassigned'],
      tags: ['Admin'],
      status: 'suspended',
      domain: 'example.com',
      method: 'github',
      keys: 'no',
      signedUp: 'week',
    });
    expect(JSON.stringify(search)).not.toContain('someone');
  });

  it('round-trips through usersViewFromSearch', () => {
    const params = { ...DEFAULT_USERS_PARAMS, page: 4, sortOrder: 'asc' as const, risk: 'high' as const };
    const view = usersViewFromSearch(usersViewToSearch(params));
    expect(view && isSameUsersView(view, params)).toBe(true);
  });
});

describe('filters', () => {
  it('counts and clears every filter but keeps sort and grouping', () => {
    const params = {
      ...DEFAULT_USERS_PARAMS,
      sortField: 'name' as const,
      groupBy: 'emailDomain' as const,
      status: 'active' as const,
      tags: ['Beta'],
      orgSearch: ['Acme'],
    };
    expect(countActiveFilters(params)).toBe(3);
    const cleared = { ...params, ...CLEARED_FILTER_PARAMS };
    expect(countActiveFilters(cleared)).toBe(0);
    expect(cleared).toMatchObject({ sortField: 'name', groupBy: 'emailDomain', page: 1 });
  });
});

describe('migrateStoredUsersParams', () => {
  it('carries an old stored view onto the new page sizes and Signed up filter', () => {
    expect(
      migrateStoredUsersParams({
        page: 3,
        limit: 10,
        sortField: 'name',
        orgSearch: ['Acme'],
        recentSignups: 'hour',
        search: 'bots',
      })
    ).toMatchObject({ page: 3, limit: 25, sortField: 'name', orgSearch: ['Acme'], signedUp: 'hour', search: 'bots' });
    expect(migrateStoredUsersParams({})).toEqual(DEFAULT_USERS_PARAMS);
  });
});

describe('created-at window params', () => {
  it('accepts only ISO instants and normalizes them', () => {
    expect(USERS_SEARCH_PARSERS.createdFrom('2026-01-01T09:00:00+09:00')).toBe('2026-01-01T00:00:00.000Z');
    expect(USERS_SEARCH_PARSERS.createdFrom('2026-01-01')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.createdTo('yesterday')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.createdTo(42)).toBeUndefined();
  });

  it('round-trips through the URL as part of the view', () => {
    const view = usersViewFromSearch({
      createdFrom: '2026-01-01T00:00:00.000Z',
      createdTo: '2026-01-01T01:00:00.000Z',
    });
    expect(view).toMatchObject({
      page: 1,
      createdFrom: '2026-01-01T00:00:00.000Z',
      createdTo: '2026-01-01T01:00:00.000Z',
    });
    expect(usersViewToSearch({ ...DEFAULT_USERS_PARAMS, ...view })).toMatchObject({
      createdFrom: '2026-01-01T00:00:00.000Z',
      createdTo: '2026-01-01T01:00:00.000Z',
    });
  });
});

describe('account-type and activity window params', () => {
  const search = {
    internal: 'yes',
    synthetic: 'no',
    lastActiveFrom: '2026-01-01T00:00:00.000Z',
    lastActiveTo: '2026-01-08T00:00:00.000Z',
    firstValueFrom: '2025-12-01T00:00:00.000Z',
    firstValueTo: '2026-01-01T00:00:00.000Z',
  };

  it('round-trips through the URL as part of the view', () => {
    const view = usersViewFromSearch(search);
    expect(view).toMatchObject({
      isInternal: 'yes',
      isSynthetic: 'no',
      lastActiveFrom: search.lastActiveFrom,
      lastActiveTo: search.lastActiveTo,
      firstValueFrom: search.firstValueFrom,
      firstValueTo: search.firstValueTo,
    });
    expect(usersViewToSearch({ ...DEFAULT_USERS_PARAMS, ...view })).toMatchObject(search);
  });

  it('drops invalid values and counts each window once', () => {
    expect(usersViewFromSearch({ page: 1, internal: 'maybe', lastActiveFrom: '2026-01-01' })).toMatchObject({
      isInternal: undefined,
      lastActiveFrom: undefined,
    });
    expect(countActiveFilters({ ...DEFAULT_USERS_PARAMS, ...usersViewFromSearch(search) })).toBe(4);
  });
});

describe('AI advisory link', () => {
  it('accepts only the abuse verdict', () => {
    expect(USERS_SEARCH_PARSERS.aiVerdict('abuse')).toBe('abuse');
    expect(USERS_SEARCH_PARSERS.aiVerdict('legitimate_automation')).toBeUndefined();
  });

  it('links to the Users tab with only the given filter over the default view', () => {
    const search = usersTabLinkSearch({ aiVerdict: 'abuse' });
    expect(search).toMatchObject({ [ADMIN_TAB_PARAM]: ADMIN_USERS_TAB_SLUG, page: 1, aiVerdict: 'abuse' });
    expect(usersViewFromSearch(search)).toMatchObject({
      page: DEFAULT_USERS_PARAMS.page,
      limit: DEFAULT_USERS_PARAMS.limit,
      aiVerdict: 'abuse',
      status: undefined,
    });
  });
});

describe('plan filter', () => {
  it('accepts the subscription plans', () => {
    expect(USERS_SEARCH_PARSERS.plan('paid')).toBe('paid');
    expect(USERS_SEARCH_PARSERS.plan('comped')).toBe('comped');
    expect(USERS_SEARCH_PARSERS.plan('free')).toBe('free');
  });

  it('opens an old level link or stored view as the matching plan, and drops the levels with none', () => {
    expect(usersViewFromSearch({ plan: 'PaidUser' })).toMatchObject({ plan: 'paid' });
    expect(migrateStoredUsersParams({ plan: 'DemoUser' }).plan).toBe('free');
    expect(USERS_SEARCH_PARSERS.plan('VIPUser')).toBeUndefined();
  });
});

describe('admin role filter', () => {
  const ROLE_ID = '0123456789ABCDEF01234567';

  it('accepts only an ObjectId, lowercased', () => {
    expect(USERS_SEARCH_PARSERS.role(ROLE_ID)).toBe(ROLE_ID.toLowerCase());
    expect(USERS_SEARCH_PARSERS.role('support')).toBeUndefined();
  });

  it('round-trips through the URL as `role` and counts as one filter', () => {
    const search = usersTabLinkSearch({ adminRole: ROLE_ID.toLowerCase() });
    expect(search).toMatchObject({ role: ROLE_ID.toLowerCase() });
    const view = usersViewFromSearch(search);
    expect(view).toMatchObject({ adminRole: ROLE_ID.toLowerCase() });
    expect(countActiveFilters(view!)).toBe(1);
    expect(CLEARED_FILTER_PARAMS).toHaveProperty('adminRole', undefined);
  });
});

describe('signup client filter', () => {
  const CLIENT_ID = 'b4m_my_app_0011aabb';

  it('accepts only a client-id shaped value, trimmed', () => {
    expect(USERS_SEARCH_PARSERS.signupClient(` ${CLIENT_ID} `)).toBe(CLIENT_ID);
    expect(USERS_SEARCH_PARSERS.signupClient('bad id')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.signupClient(42)).toBeUndefined();
  });

  it('round-trips through the URL and counts as one filter', () => {
    const search = usersTabLinkSearch({ signupClient: CLIENT_ID });
    expect(search).toMatchObject({ tab: 'users', signupClient: CLIENT_ID });
    const view = usersViewFromSearch(search);
    expect(view).toMatchObject({ signupClient: CLIENT_ID });
    expect(countActiveFilters(view!)).toBe(1);
    expect(CLEARED_FILTER_PARAMS).toHaveProperty('signupClient', undefined);
  });
});

describe('analytics drill-down params', () => {
  const drillDown = {
    createdFrom: '2026-10-01T00:00:00.000Z',
    createdTo: '2026-11-01T00:00:00.000Z',
    verdict: 'legit',
    funnelStep: 'cameBack',
    activeFrom: '2026-10-01',
    activeTo: '2026-10-07',
  } as const;

  it('accepts only known verdicts and funnel steps, and real UTC days', () => {
    expect(USERS_SEARCH_PARSERS.verdict('suspected')).toBe('suspected');
    expect(USERS_SEARCH_PARSERS.verdict('unclassified')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.funnelStep('paid')).toBe('paid');
    expect(USERS_SEARCH_PARSERS.funnelStep('bought')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.activeFrom('2026-10-03')).toBe('2026-10-03');
    expect(USERS_SEARCH_PARSERS.activeFrom('2026-02-30')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.activeTo('2026-10-03T00:00:00.000Z')).toBeUndefined();
    expect(USERS_SEARCH_PARSERS.activeTo(20261003)).toBeUndefined();
  });

  it('round-trips every key through the URL as part of the view', () => {
    const view = usersViewFromSearch(drillDown);
    expect(view).toMatchObject({ page: 1, ...drillDown });
    expect(usersViewToSearch({ ...DEFAULT_USERS_PARAMS, ...view })).toMatchObject(drillDown);
    for (const [key, value] of Object.entries(drillDown)) {
      expect(usersViewFromSearch({ [key]: value }), key).toMatchObject({ page: 1, [key]: value });
    }
  });

  it('counts the active window as one filter and clears every drill-down key', () => {
    const params = { ...DEFAULT_USERS_PARAMS, ...drillDown };
    // Created window, verdict, funnel step and active window.
    expect(countActiveFilters(params)).toBe(4);
    expect(countActiveFilters({ ...params, ...CLEARED_FILTER_PARAMS })).toBe(0);
  });

  it('restores the drill-down from a stored view', () => {
    expect(migrateStoredUsersParams({ ...DEFAULT_USERS_PARAMS, ...drillDown })).toMatchObject(drillDown);
  });
});

describe('combined acquisition and admin-role views', () => {
  it('roundtrips both filters and clears either without losing the other', () => {
    const role = 'ABCDEF0123456789ABCDEF01';
    const params = {
      ...DEFAULT_USERS_PARAMS,
      adminRole: role,
      createdFrom: '2026-06-01T00:00:00.000Z',
      createdTo: '2026-06-15T00:00:00.000Z',
      acqSource: 'Ads',
      acqMedium: 'cpc',
      acqCampaign: 'spring',
      acqTouch: 'last' as const,
      acqConverted: 'true' as const,
      acqWindow: '30' as const,
    };
    const search = usersViewToSearch(params);
    expect(search).toMatchObject({
      role: role.toLowerCase(),
      acqSource: 'Ads',
      acqTouch: 'last',
      acqConverted: 'true',
      acqWindow: '30',
    });
    const view = usersViewFromSearch(search);
    const { search: freeText, ...expectedView } = { ...params, adminRole: role.toLowerCase() };
    expect(view).toMatchObject(expectedView);
    expect(view).not.toHaveProperty('search');
    expect(migrateStoredUsersParams(params)).toMatchObject({ ...expectedView, search: freeText });
    expect(usersViewFromSearch(usersViewToSearch({ ...params, adminRole: undefined }))).toMatchObject({
      adminRole: undefined,
      acqSource: 'Ads',
    });
    expect(
      usersViewFromSearch(
        usersViewToSearch({
          ...params,
          acqTouch: undefined,
          acqSource: undefined,
          acqMedium: undefined,
          acqCampaign: undefined,
          acqConverted: undefined,
          acqWindow: undefined,
        })
      )
    ).toMatchObject({ adminRole: role.toLowerCase(), acqSource: undefined });
  });
});

describe('country filter', () => {
  it('accepts an alpha-2 code in any case, or unknown, and drops the rest', () => {
    expect(USERS_SEARCH_PARSERS.country('JP')).toBe('JP');
    expect(USERS_SEARCH_PARSERS.country(' jp ')).toBe('JP');
    expect(USERS_SEARCH_PARSERS.country('unknown')).toBe('unknown');
    for (const value of ['XX', 'zz', 'USA', 'Unknown', '', 5, null, undefined]) {
      expect(USERS_SEARCH_PARSERS.country(value)).toBeUndefined();
    }
  });

  it('round-trips through the URL, counts as one filter and clears with the rest', () => {
    const view = usersViewFromSearch({ country: 'jp' });
    expect(view.country).toBe('JP');
    expect(usersViewToSearch({ ...DEFAULT_USERS_PARAMS, ...view })).toMatchObject({ country: 'JP' });
    expect(countActiveFilters({ ...DEFAULT_USERS_PARAMS, ...view })).toBe(1);
    expect(countActiveFilters({ ...DEFAULT_USERS_PARAMS, ...view, ...CLEARED_FILTER_PARAMS })).toBe(0);
    expect(migrateStoredUsersParams({ ...DEFAULT_USERS_PARAMS, country: 'JP' }).country).toBe('JP');
  });
});

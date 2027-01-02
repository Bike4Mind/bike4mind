import { describe, it, expect } from 'vitest';
import {
  filterMembers,
  getMemberRole,
  memberRoleName,
  paginate,
  rosterGridColumns,
  RosterFilters,
  RosterMember,
  sortMembers,
} from './memberRosterView';

const usage = (used: number) => ({ tracked: true, used, cap: null, isOverride: false });

const row = (overrides: Partial<RosterMember> & { id: string }): RosterMember => ({
  name: overrides.id,
  email: `${overrides.id}@example.test`,
  role: 'member',
  creditUsage: null,
  ...overrides,
});

const allFilters: RosterFilters = { search: '', role: 'all' };
const ids = (members: RosterMember[]) => members.map(m => m.id);

describe('getMemberRole', () => {
  const org = {
    userId: 'owner',
    coOwnerUserIds: ['co'],
    adminUserIds: ['mgr', 'former'],
    billingManagerUserIds: ['bill'],
    users: ['co', 'mgr', 'bill', 'a'].map(userId => ({ userId })),
  };

  it.each([
    ['owner', 'owner'],
    ['co', 'coOwner'],
    ['mgr', 'manager'],
    ['bill', 'billingManager'],
    ['former', 'member'],
    ['a', 'member'],
  ])('maps %s to %s', (userId, expected) => {
    expect(getMemberRole(org, userId)).toEqual({ role: expected, customRole: null });
  });

  it('treats a missing manager list as no managers', () => {
    expect(getMemberRole({ userId: 'owner', adminUserIds: undefined }, 'mgr').role).toBe('member');
  });

  describe('custom roles', () => {
    const auditor = { id: 'r1', name: 'Auditor' };
    const custom = {
      userId: 'owner',
      adminUserIds: ['mgr'],
      users: [{ userId: 'mgr' }, { userId: 'aud' }, { userId: 'plain' }],
      customRoles: [{ ...auditor, permissions: ['viewAudit' as const], memberUserIds: ['aud', 'gone'] }],
    };

    it('names the custom role a member holds', () => {
      expect(getMemberRole(custom, 'aud')).toEqual({ role: 'custom', customRole: auditor });
      expect(getMemberRole(custom, 'plain').role).toBe('member');
      expect(getMemberRole(custom, 'gone').role).toBe('member');
    });

    it('takes the roster name when the organization withholds the holders', () => {
      expect(getMemberRole(custom, 'plain', auditor)).toEqual({ role: 'custom', customRole: auditor });
    });

    it('keeps a built-in role over a roster name', () => {
      expect(getMemberRole(custom, 'mgr', auditor)).toEqual({ role: 'manager', customRole: null });
    });

    it('labels a custom role by its name and a built-in through the label', () => {
      const label = (role: string) => `t:${role}`;
      expect(memberRoleName({ role: 'custom', customRole: auditor }, label)).toBe('Auditor');
      expect(memberRoleName({ role: 'manager', customRole: null }, label)).toBe('t:manager');
    });
  });
});

describe('filterMembers', () => {
  const members = [
    row({ id: 'ada', name: 'Ada Lovelace', email: 'ada@math.test', role: 'member' }),
    row({ id: 'bob', name: 'Bob', email: null }),
    row({ id: 'cy', name: 'Cy', email: undefined, role: 'manager' }),
  ];

  it('returns everything for empty filters', () => {
    expect(ids(filterMembers(members, allFilters))).toEqual(['ada', 'bob', 'cy']);
  });

  it('returns nothing for empty input', () => {
    expect(filterMembers([], { ...allFilters, search: 'x' })).toEqual([]);
  });

  it('matches the name case-insensitively and ignores surrounding space', () => {
    expect(ids(filterMembers(members, { ...allFilters, search: '  LOVE ' }))).toEqual(['ada']);
  });

  it('matches the email and skips rows without one', () => {
    expect(ids(filterMembers(members, { ...allFilters, search: 'MATH.test' }))).toEqual(['ada']);
  });

  it('filters by role', () => {
    expect(ids(filterMembers(members, { ...allFilters, role: 'manager' }))).toEqual(['cy']);
  });

  it('filters by one custom role', () => {
    const withCustom = [
      ...members,
      row({ id: 'aud', role: 'custom', customRole: { id: 'r1', name: 'Auditor' } }),
      row({ id: 'ops', role: 'custom', customRole: { id: 'r2', name: 'Ops' } }),
    ];
    expect(ids(filterMembers(withCustom, { ...allFilters, role: 'r1' }))).toEqual(['aud']);
  });

  it('combines every filter', () => {
    expect(filterMembers(members, { search: 'ada', role: 'manager' })).toEqual([]);
    expect(ids(filterMembers(members, { search: 'ada', role: 'member' }))).toEqual(['ada']);
  });
});

describe('sortMembers', () => {
  const members = [
    row({ id: 'c', name: 'Cy', role: 'member', creditUsage: usage(5) }),
    row({ id: 'a', name: 'Ada', role: 'manager', creditUsage: null }),
    row({ id: 'b', name: 'Bob', role: 'owner', creditUsage: usage(50) }),
    row({ id: 'd', name: 'Dee', role: 'member', creditUsage: usage(5) }),
    row({ id: 'e', name: 'Eve', role: 'member', creditUsage: null }),
  ];

  it('does not mutate its input', () => {
    sortMembers(members, 'name', 'desc');
    expect(ids(members)).toEqual(['c', 'a', 'b', 'd', 'e']);
  });

  it('sorts by name both ways', () => {
    expect(ids(sortMembers(members, 'name', 'asc'))).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(ids(sortMembers(members, 'name', 'desc'))).toEqual(['e', 'd', 'c', 'b', 'a']);
  });

  it('ranks custom roles, by name, between the built-in roles and members', () => {
    const mixed = [
      row({ id: 'm', name: 'Ann', role: 'member' }),
      row({ id: 'z', name: 'Bea', role: 'custom', customRole: { id: 'r2', name: 'Zone lead' } }),
      row({ id: 'a', name: 'Cal', role: 'custom', customRole: { id: 'r1', name: 'Auditor' } }),
      row({ id: 'b', name: 'Dee', role: 'billingManager' }),
    ];
    expect(ids(sortMembers(mixed, 'role', 'asc'))).toEqual(['b', 'a', 'z', 'm']);
  });

  it('sorts by role rank both ways, ties by name A-Z', () => {
    expect(ids(sortMembers(members, 'role', 'asc'))).toEqual(['b', 'a', 'c', 'd', 'e']);
    expect(ids(sortMembers(members, 'role', 'desc'))).toEqual(['c', 'd', 'e', 'a', 'b']);
  });

  it('sorts by usage both ways, ties by name and rows without usage last', () => {
    expect(ids(sortMembers(members, 'usage', 'asc'))).toEqual(['c', 'd', 'b', 'a', 'e']);
    expect(ids(sortMembers(members, 'usage', 'desc'))).toEqual(['b', 'c', 'd', 'a', 'e']);
  });

  it('returns an empty array for empty input', () => {
    expect(sortMembers([], 'usage', 'asc')).toEqual([]);
  });
});

describe('paginate', () => {
  const items = Array.from({ length: 5 }, (_, i) => i + 1);

  it('returns the requested page', () => {
    expect(paginate(items, 2, 2)).toEqual({ items: [3, 4], page: 2, pageCount: 3, first: 3, last: 4 });
  });

  it('returns a short last page', () => {
    expect(paginate(items, 3, 2)).toEqual({ items: [5], page: 3, pageCount: 3, first: 5, last: 5 });
  });

  it('clamps a page past the end and below the start', () => {
    expect(paginate(items, 9, 2).page).toBe(3);
    expect(paginate(items, 0, 2).page).toBe(1);
  });

  it('has one empty page for no items', () => {
    expect(paginate([], 4, 2)).toEqual({ items: [], page: 1, pageCount: 1, first: 0, last: 0 });
  });

  it('defaults to 50 rows a page', () => {
    const many = Array.from({ length: 1000 }, (_, i) => i);
    const result = paginate(many, 20);
    expect(result.pageCount).toBe(20);
    expect(result.items).toHaveLength(50);
    expect(result.first).toBe(951);
    expect(result.last).toBe(1000);
  });
});

describe('rosterGridColumns', () => {
  it('has six tracks, plus a leading selection track when selectable', () => {
    const tracks = (value: string) => value.split(/ (?=minmax|\d+px)/).length;
    expect(tracks(rosterGridColumns({ selectable: false, showEmails: true }))).toBe(6);
    expect(tracks(rosterGridColumns({ selectable: true, showEmails: true }))).toBe(7);
    expect(rosterGridColumns({ selectable: true, showEmails: true }).startsWith('32px ')).toBe(true);
  });

  it('drops the email track in a names-only roster', () => {
    const tracks = (value: string) => value.split(/ (?=minmax|\d+px)/).length;
    expect(tracks(rosterGridColumns({ selectable: false, showEmails: false }))).toBe(5);
    expect(tracks(rosterGridColumns({ selectable: true, showEmails: false }))).toBe(6);
  });
});

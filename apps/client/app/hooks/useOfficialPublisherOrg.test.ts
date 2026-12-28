import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

const state = vi.hoisted(() => ({
  account: null as { id: string; personal: boolean } | null,
  organizations: [] as unknown[],
  requestedFor: vi.fn(),
}));
vi.mock('@client/app/components/Credits/selectedAccountStore', () => ({
  useSelectedAccount: (select: (s: unknown) => unknown) => select({ selectedAccount: state.account }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (s: unknown) => unknown) => select({ currentUser: { id: 'me' } }),
}));
vi.mock('@client/app/hooks/data/organizations', () => ({
  useGetUserOrganizations: (userId?: string) => {
    state.requestedFor(userId);
    return { data: userId ? state.organizations : undefined };
  },
}));

import { useOfficialPublisherOrg } from './useOfficialPublisherOrg';

const ACME = {
  id: 'org-1',
  name: 'Acme',
  personal: false,
  slug: 'acme',
  userId: 'owner',
  users: [{ userId: 'me' }],
  publisherUserIds: ['me'],
  officialPublishing: { enabled: true },
};
const result = (enabled = true) => renderHook(() => useOfficialPublisherOrg(enabled)).result.current;

describe('useOfficialPublisherOrg', () => {
  beforeEach(() => {
    state.account = { id: 'org-1', personal: false };
    state.organizations = [ACME];
    state.requestedFor.mockClear();
  });

  it('returns the selected team for one of its publishers', () => {
    expect(result()).toMatchObject({ id: 'org-1', name: 'Acme', slug: 'acme' });
  });

  it.each([
    ['is not a publisher', { ...ACME, publisherUserIds: [] }],
    ['has official publishing off', { ...ACME, officialPublishing: { enabled: false } }],
  ])('returns nothing when the user or team %s', (_label, organization) => {
    state.organizations = [organization];
    expect(result()).toBeNull();
  });

  it('ignores a team the user has not selected', () => {
    state.account = { id: 'personal', personal: true };
    expect(result()).toBeNull();
    expect(state.requestedFor).toHaveBeenCalledWith(undefined);
  });

  it('loads nothing while the dialog is closed', () => {
    expect(result(false)).toBeNull();
    expect(state.requestedFor).toHaveBeenCalledWith(undefined);
  });
});

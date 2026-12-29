// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSelectedAccount, type Account } from '@client/app/components/Credits/selectedAccountStore';
import { useUser } from '@client/app/contexts/UserContext';
import { useTeamOrg } from './useTeamOrg';

const account = (overrides: Partial<Account> = {}): Account => ({
  id: 'team-1',
  name: 'Acme',
  personal: false,
  credits: 0,
  ...overrides,
});

const teamOrgFor = (selectedAccount: Account | null, organizationId: string | null) => {
  act(() => {
    useSelectedAccount.setState({ selectedAccount });
    useUser.setState({ currentUser: { id: 'u1', organizationId } as never });
  });
  return renderHook(() => useTeamOrg()).result.current;
};

describe('useTeamOrg', () => {
  afterEach(() => {
    act(() => {
      useSelectedAccount.setState({ selectedAccount: null });
      useUser.setState({ currentUser: null });
    });
  });

  it('is the active account when it is the team the server has for the user', () => {
    expect(teamOrgFor(account(), 'team-1')).toMatchObject({ id: 'team-1', name: 'Acme' });
  });

  it('is null for a personal account, a team the user no longer belongs to, or no account', () => {
    expect(teamOrgFor(account({ id: 'u1', personal: true }), 'team-1')).toBeNull();
    expect(teamOrgFor(account(), 'team-2')).toBeNull();
    expect(teamOrgFor(account(), null)).toBeNull();
    expect(teamOrgFor(null, 'team-1')).toBeNull();
  });
});

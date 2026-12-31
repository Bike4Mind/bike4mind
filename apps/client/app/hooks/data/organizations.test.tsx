import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import React from 'react';
import { organizationMemberRole } from '@bike4mind/common';
import { act, renderHook, waitFor } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@client/app/contexts/ApiContext';
import { fabFileKeys } from './fabFileKeys';
import { dataLakeKeys } from './dataLakeKeys';
import {
  removedMembersMessage,
  useDeleteOrganization,
  useGetOrganization,
  useOrganizationInviteLinks,
  useGetUserOrganizations,
  useMemberOffboardingInventory,
  useOrganizationInvites,
  useRemoveMemberFromOrganization,
  useSearchOrganizations,
  useSearchUserOrganizations,
  useSetMemberCreditDefault,
  useSetMemberCreditOverride,
  useSetOrganizationMemberRole,
  useStepDownOrganizationRole,
  useTransferOrganizationOwnership,
} from './organizations';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { put: vi.fn(), get: vi.fn(), delete: vi.fn(), post: vi.fn() },
}));

const put = api.put as unknown as Mock;
const del = api.delete as unknown as Mock;
const get = api.get as unknown as Mock;
const post = api.post as unknown as Mock;

const renderWithClient = <T,>(useHook: () => T) => {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(useHook, { wrapper });
  return { result, invalidateSpy, queryClient };
};

const seedInviteLinks = (queryClient: QueryClient) =>
  queryClient.setQueryData(['organizations', 'org1', 'invite-links'], {
    pages: [{ links: [], nextCursor: undefined }],
    pageParams: [undefined],
  });

describe('useStepDownOrganizationRole', () => {
  beforeEach(() => vi.clearAllMocks());

  it('gives up the role, refreshes the team and says so', async () => {
    put.mockResolvedValue({ data: { id: 'org1', name: 'Acme' } });
    const { result, invalidateSpy } = renderWithClient(useStepDownOrganizationRole);

    await result.current.mutateAsync({ organizationId: 'org1', userId: 'me' });

    expect(put).toHaveBeenCalledWith('/api/organizations/org1/members/me/role', { role: 'member' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['organizations'] });
    expect(toast.success).toHaveBeenCalledWith('You are now a Member of Acme.');
  });

  it("shows the server's message and rejects on failure", async () => {
    put.mockRejectedValue(new Error('Organization not found'));
    const { result } = renderWithClient(useStepDownOrganizationRole);

    await expect(result.current.mutateAsync({ organizationId: 'org1', userId: 'me' })).rejects.toThrow();

    expect(toast.error).toHaveBeenCalledWith('Organization not found');
  });
});

describe('credit budget mutations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    put.mockResolvedValue({ data: { id: 'org1' } });
  });

  it('useSetMemberCreditDefault PUTs maxCreditsPerMember and invalidates organizations', async () => {
    const { result, invalidateSpy } = renderWithClient(useSetMemberCreditDefault);

    await result.current.mutateAsync({ organizationId: 'org1', maxCreditsPerMember: 500 });

    expect(put).toHaveBeenCalledWith('/api/organizations/org1/member-credit-budget', { maxCreditsPerMember: 500 });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['organizations'] });
    expect(toast.success).toHaveBeenCalledWith('Monthly credit limit updated');
  });

  it('useSetMemberCreditDefault sends null to remove the limit', async () => {
    const { result } = renderWithClient(useSetMemberCreditDefault);

    await result.current.mutateAsync({ organizationId: 'org1', maxCreditsPerMember: null });

    expect(put).toHaveBeenCalledWith('/api/organizations/org1/member-credit-budget', { maxCreditsPerMember: null });
  });

  it('useSetMemberCreditOverride PUTs maxCredits for one member and invalidates organizations', async () => {
    const { result, invalidateSpy } = renderWithClient(useSetMemberCreditOverride);

    await result.current.mutateAsync({ organizationId: 'org1', userId: 'user1', maxCredits: 0 });

    expect(put).toHaveBeenCalledWith('/api/organizations/org1/members/user1/credit-budget', { maxCredits: 0 });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['organizations'] });
  });

  it.each([
    ['useSetMemberCreditDefault', useSetMemberCreditDefault, { organizationId: 'org1', maxCreditsPerMember: 5 }],
    [
      'useSetMemberCreditOverride',
      useSetMemberCreditOverride,
      { organizationId: 'org1', userId: 'user1', maxCredits: 5 },
    ],
  ] as const)(
    '%s rejects, toasts the failure and does not invalidate when the request fails',
    async (_name, useHook, variables) => {
      put.mockRejectedValue(new Error('boom'));
      const { result, invalidateSpy } = renderWithClient(useHook);

      await expect(result.current.mutateAsync(variables as never)).rejects.toThrow('boom');

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('boom')));
      expect(toast.success).not.toHaveBeenCalled();
      expect(invalidateSpy).not.toHaveBeenCalled();
    }
  );
});

describe('useGetUserOrganizations keepFresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    get.mockResolvedValue({ data: { data: [], hasMore: false, total: 0 } });
  });
  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  });

  const mount = async (keepFresh: boolean) => {
    const { queryClient } = renderWithClient(() => useGetUserOrganizations('user1', { keepFresh }));
    await waitFor(() => expect(get).toHaveBeenCalledOnce());
    return queryClient;
  };
  const refocus = async (afterMs: number) => {
    await act(async () => {
      focusManager.setFocused(false);
      await vi.advanceTimersByTimeAsync(afterMs);
      focusManager.setFocused(true);
      await vi.advanceTimersByTimeAsync(10);
    });
  };

  it.each([
    [true, 2],
    [false, 1],
  ])('refetches on focus after a minute only when asked (%s)', async (keepFresh, calls) => {
    const queryClient = await mount(keepFresh);
    await refocus(61_000);
    expect(get).toHaveBeenCalledTimes(calls);
    queryClient.clear();
  });

  it.each([
    [true, 2],
    [false, 1],
  ])('refetches every 5 minutes while the page stays open only when asked (%s)', async (keepFresh, calls) => {
    const queryClient = await mount(keepFresh);
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000 + 100));
    expect(get).toHaveBeenCalledTimes(calls);
    queryClient.clear();
  });
});

describe('cancelled organization refreshes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('finishes user organization fanout before returning, even with more than ten cached queries', async () => {
    const idleCallbacks: (() => void)[] = [];
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
      idleCallbacks.push(callback);
      return idleCallbacks.length;
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    for (let index = 0; index < 11; index += 1) {
      queryClient.setQueryData(['organizations', 'cached', index], { id: 'org1', currentCredits: 100 });
    }
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { data: [{ id: 'org1', currentCredits: 20 }], hasMore: false, total: 1 },
    });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const view = renderHook(() => useGetUserOrganizations('user1'), { wrapper });
    await waitFor(() => expect(view.result.current.isSuccess).toBe(true));
    const lastKey = ['organizations', 'cached', 10];
    expect(queryClient.getQueryData(lastKey)).toEqual({ id: 'org1', currentCredits: 20 });

    // A newer turn writes its balance after the old query completed. No old idle batch may undo it.
    queryClient.setQueryData(lastKey, { id: 'org1', currentCredits: 30 });
    await queryClient.cancelQueries({ queryKey: ['organizations'] });
    while (idleCallbacks.length > 0) idleCallbacks.shift()?.();
    expect(queryClient.getQueryData(lastKey)).toEqual({ id: 'org1', currentCredits: 30 });
    view.unmount();
    queryClient.clear();
  });

  it.each([
    ['single organization', () => useGetOrganization('org1')],
    ['user organizations', () => useGetUserOrganizations('user1')],
    ['organization search', () => useSearchOrganizations({ page: 1, limit: 16, search: '' })],
    ['user organization search', () => useSearchUserOrganizations('user1', '')],
  ] as const)('%s does not fan out a late response after cancellation', async (_name, useHook) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const organizationKey = ['organizations', 'org1'];
    queryClient.setQueryData(organizationKey, { id: 'org1', currentCredits: 100 }, { updatedAt: 0 });
    let resolveResponse!: (response: {
      data: { data: { id: string; currentCredits: number }[]; hasMore: boolean; total: number };
    }) => void;
    vi.mocked(api.get).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveResponse = resolve;
        })
    );
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const view = renderHook(useHook as () => unknown, { wrapper });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
    const requestOptions: unknown = vi.mocked(api.get).mock.calls[0]?.[1];

    await act(async () => {
      await queryClient.cancelQueries({ queryKey: ['organizations'] });
      resolveResponse({ data: { data: [{ id: 'org1', currentCredits: 20 }], hasMore: false, total: 1 } });
      await Promise.resolve();
    });

    expect(queryClient.getQueryData(organizationKey)).toEqual({ id: 'org1', currentCredits: 100 });
    expect(requestOptions).toEqual(expect.objectContaining({ signal: expect.any(AbortSignal) }));
    view.unmount();
    queryClient.clear();
  });
});

describe('manager and ownership mutations', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    put.mockResolvedValue({ data: { id: 'org1' } });
    del.mockResolvedValue({ data: { id: 'org1' } });
    post.mockResolvedValue({ data: { organizationId: 'org1', ownerId: 'u1' } });
  });

  it('useSetOrganizationMemberRole PUTs the role and never DELETEs', async () => {
    const { result, invalidateSpy } = renderWithClient(useSetOrganizationMemberRole);

    await result.current.mutateAsync({ organizationId: 'org1', userId: 'u1', role: 'billingManager' });

    expect(put).toHaveBeenCalledWith('/api/organizations/org1/members/u1/role', { role: 'billingManager' });
    expect(del).not.toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['organizations'] });
    expect(toast.success).toHaveBeenCalledWith('Role updated');
  });

  it('useSetOrganizationMemberRole toasts the server error', async () => {
    put.mockRejectedValueOnce(new Error('nope'));
    const { result } = renderWithClient(useSetOrganizationMemberRole);

    await expect(
      result.current.mutateAsync({ organizationId: 'org1', userId: 'u1', role: 'member' })
    ).rejects.toThrow();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Failed to update role:')));
  });

  it.each(['manager', 'member'] as const)(
    'useSetOrganizationMemberRole(role=%s) succeeds with an invite-links page cached',
    async role => {
      const { result, queryClient } = renderWithClient(useSetOrganizationMemberRole);
      seedInviteLinks(queryClient);

      await expect(result.current.mutateAsync({ organizationId: 'org1', userId: 'u1', role })).resolves.toEqual({
        id: 'org1',
      });

      expect(toast.success).toHaveBeenCalledWith('Role updated');
      expect(toast.error).not.toHaveBeenCalled();
    }
  );

  it('useTransferOrganizationOwnership POSTs the new owner and refetches the org and its roster', async () => {
    const { result, invalidateSpy } = renderWithClient(useTransferOrganizationOwnership);

    await result.current.mutateAsync({ organizationId: 'org1', newOwnerId: 'u1' });

    expect(post).toHaveBeenCalledWith('/api/organizations/org1/transfer-ownership', { newOwnerId: 'u1' });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['organizations'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['users', 'organization'] });
  });
});

describe('member removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('keeps the single-removal messages', () => {
    expect(removedMembersMessage([undefined])).toBe('Member removed successfully');
    expect(removedMembersMessage([0])).toBe('Member removed successfully');
    expect(removedMembersMessage([1])).toBe(
      'Member removed. 1 share on personal data lakes was kept; the lake owners are being notified.'
    );
    expect(removedMembersMessage([null])).toBe(
      'Member removed. Personal data lake shares could not be checked, so the lake owners were not notified.'
    );
  });

  it('sums a bulk removal into one message', () => {
    expect(removedMembersMessage([0, undefined])).toBe('2 members removed');
    expect(removedMembersMessage([2, 1, null])).toBe(
      '3 members removed. 3 shares on personal data lakes were kept; the lake owners are being notified. ' +
        'Personal data lake shares could not be checked for 1 of them, so those lake owners were not notified.'
    );
  });

  it('toasts each removal unless asked to stay quiet', async () => {
    del.mockResolvedValue({ data: { id: 'org1', personalLakeSharesKept: 0 } });
    const { result } = renderWithClient(useRemoveMemberFromOrganization);

    await expect(result.current.mutateAsync({ organizationId: 'org1', userId: 'u1' })).resolves.toBe(0);
    expect(del).toHaveBeenCalledWith('/api/organizations/org1/members/u1', undefined);
    expect(toast.success).toHaveBeenCalledWith('Member removed successfully');

    vi.mocked(toast.success).mockClear();
    await result.current.mutateAsync({ organizationId: 'org1', userId: 'u2', quiet: true });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('removes a member with an invite-links page cached', async () => {
    del.mockResolvedValue({ data: { id: 'org1', personalLakeSharesKept: 0 } });
    const { result, queryClient } = renderWithClient(useRemoveMemberFromOrganization);
    seedInviteLinks(queryClient);

    await expect(result.current.mutateAsync({ organizationId: 'org1', userId: 'u1' })).resolves.toBe(0);

    expect(toast.success).toHaveBeenCalledWith('Member removed successfully');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports a failed removal unless asked to stay quiet', async () => {
    del.mockRejectedValue(new Error('boom'));
    const { result } = renderWithClient(useRemoveMemberFromOrganization);

    await expect(result.current.mutateAsync({ organizationId: 'org1', userId: 'u1' })).rejects.toThrow('boom');
    expect(toast.error).toHaveBeenCalledWith('Failed to remove member: boom');

    vi.mocked(toast.error).mockClear();
    await expect(result.current.mutateAsync({ organizationId: 'org1', userId: 'u1', quiet: true })).rejects.toThrow(
      'boom'
    );
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe('useDeleteOrganization', () => {
  const get = api.get as unknown as Mock;

  beforeEach(() => {
    vi.clearAllMocks();
    del.mockResolvedValue({ data: {} });
    get.mockResolvedValue({ data: [] });
  });

  it('does not refetch org-scoped queries of the deleted org while its page is still mounted', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const view = renderHook(() => ({ invites: useOrganizationInvites('org1'), remove: useDeleteOrganization() }), {
      wrapper,
    });
    await waitFor(() => expect(view.result.current.invites.isSuccess).toBe(true));
    expect(get).toHaveBeenCalledTimes(1);

    await act(async () => {
      await view.result.current.remove.mutateAsync('org1');
    });

    await new Promise(resolve => setTimeout(resolve, 50));

    expect(get).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Team deleted successfully');
  });

  it('does not refetch the deleted org detail either while its page is still mounted', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    get.mockResolvedValue({ data: { id: 'org1' } });
    const view = renderHook(() => ({ org: useGetOrganization('org1'), remove: useDeleteOrganization() }), { wrapper });
    await waitFor(() => expect(view.result.current.org.isSuccess).toBe(true));
    expect(get).toHaveBeenCalledTimes(1);

    await act(async () => {
      await view.result.current.remove.mutateAsync('org1');
    });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(get).toHaveBeenCalledTimes(1);
  });

  it('cancels an in-flight fetch of the deleted org detail', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    let fetchSignal: AbortSignal | undefined;
    const pending = queryClient
      .fetchQuery({
        queryKey: ['organizations', 'org1'],
        queryFn: ({ signal }) => {
          fetchSignal = signal;
          return new Promise(() => undefined);
        },
      })
      .catch(() => undefined);
    await waitFor(() => expect(queryClient.getQueryState(['organizations', 'org1'])?.fetchStatus).toBe('fetching'));
    const view = renderHook(() => useDeleteOrganization(), { wrapper });

    await act(async () => {
      await view.result.current.mutateAsync('org1');
    });
    await pending;

    expect(fetchSignal?.aborted).toBe(true);
    expect(queryClient.getQueryState(['organizations', 'org1'])?.fetchStatus).toBe('idle');
  });

  it('drops the deleted org from the cached org list before any refetch lands', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    get.mockResolvedValueOnce({
      data: {
        data: [
          { id: 'org1', name: 'One' },
          { id: 'org2', name: 'Two' },
        ],
        hasMore: false,
        total: 2,
      },
    });
    get.mockImplementation(() => new Promise(() => undefined));
    const view = renderHook(() => ({ list: useGetUserOrganizations('u1'), remove: useDeleteOrganization() }), {
      wrapper,
    });
    await waitFor(() => expect(view.result.current.list.isSuccess).toBe(true));

    await act(async () => {
      await view.result.current.remove.mutateAsync('org1');
    });

    expect(queryClient.getQueryData<{ id: string }[]>(['organizations', 'user', 'u1'])?.map(o => o.id)).toEqual([
      'org2',
    ]);
  });

  it('still refetches other organization queries', async () => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(useDeleteOrganization, { wrapper });

    await act(async () => {
      await result.current.mutateAsync('org1');
    });

    const { predicate } = invalidateSpy.mock.calls[0][0] as { predicate: (q: { queryKey: unknown[] }) => boolean };
    expect(predicate({ queryKey: ['organizations'] })).toBe(true);
    expect(predicate({ queryKey: ['organizations', 'org2', 'invites'] })).toBe(true);
    expect(predicate({ queryKey: ['organizations', 'org1', 'invites'] })).toBe(false);
  });
});

describe('member offboarding ownership caches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    del.mockResolvedValue({ data: { id: 'org1', personalLakeSharesKept: 0 } });
  });

  it.each([false, true])('refreshes transferred content caches only when transfer is %s', async transferring => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity }, mutations: { retry: false } },
    });
    const contentKeys = [
      fabFileKeys.doc('file1'),
      ['projects', 'project1'],
      ['projects', 'search', { search: 'Roadmap' }],
      ['joined-projects', 'owner'],
      ['sessions', 'own', 'owner'],
      ['sessions', 'notebook1'],
      ['own-session-count'],
      ['agents'],
      ['session-agents', 'notebook1'],
      ['artifact', 'artifact1'],
      ['session-artifacts', 'notebook1'],
    ] as const;
    const membershipKeys = [['users', 'organization', 'org1'], ['organizations', 'org1'], dataLakeKeys.list] as const;
    for (const queryKey of [...contentKeys, ...membershipKeys, ['unrelated']]) {
      queryClient.setQueryData(queryKey, { id: 'cached' });
    }
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const view = renderHook(useRemoveMemberFromOrganization, { wrapper });
    try {
      await act(async () => {
        await view.result.current.mutateAsync({
          organizationId: 'org1',
          userId: 'member',
          ...(transferring ? { reassignTo: 'owner' } : {}),
        });
      });
      for (const queryKey of contentKeys) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated, JSON.stringify(queryKey)).toBe(transferring);
      }
      for (const queryKey of membershipKeys) {
        expect(queryClient.getQueryState(queryKey)?.isInvalidated, JSON.stringify(queryKey)).toBe(true);
      }
      expect(queryClient.getQueryState(['unrelated'])?.isInvalidated).toBe(false);
      expect(del).toHaveBeenCalledWith(
        '/api/organizations/org1/members/member',
        transferring ? { data: { reassignTo: 'owner' } } : undefined
      );
    } finally {
      view.unmount();
      queryClient.clear();
    }
  });
});

describe('member offboarding inventory after removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const removed = { id: 'org1', userId: 'owner', users: [{ userId: 'other', permissions: ['read'] }] };
    del.mockResolvedValue({ data: { ...removed, personalLakeSharesKept: 0 } });
    get.mockImplementation(async (url: string) => ({
      data: url === '/api/organizations/org1' ? removed : { files: { count: 0, sample: [] } },
    }));
  });

  it('suppresses removed-member reads and reloads a re-added member despite retained mutation history', async () => {
    const idleCallbacks: (() => void)[] = [];
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
      idleCallbacks.push(callback);
      return idleCallbacks.length;
    });
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    for (let index = 0; index < 11; index += 1) {
      queryClient.setQueryData(['organizations', 'cached', index], { id: 'org1' });
    }
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    queryClient.setQueryData(['organizations', 'org1'], {
      id: 'org1',
      userId: 'owner',
      users: [
        { userId: 'member', permissions: [] },
        { userId: 'other', permissions: ['read'] },
      ],
    });
    const view = renderHook(
      ({ userId }: { userId: string | null }) => {
        const organization = useGetOrganization('org1');
        return {
          inventory: useMemberOffboardingInventory('org1', userId, {
            enabled: !!userId && !!organization.data && organizationMemberRole(organization.data, userId) !== null,
          }),
          removeMember: useRemoveMemberFromOrganization(),
        };
      },
      { wrapper, initialProps: { userId: 'member' as string | null } }
    );
    const inventoryUrl = (userId: string) => `/api/organizations/org1/members/${userId}/offboarding`;
    const inventoryFetches = (userId: string) => get.mock.calls.filter(([url]) => url === inventoryUrl(userId)).length;
    try {
      await waitFor(() => expect(view.result.current.inventory.isSuccess).toBe(true));
      expect(inventoryFetches('member')).toBe(1);

      await act(async () => {
        await view.result.current.removeMember.mutateAsync({ organizationId: 'org1', userId: 'member' });
      });
      expect(idleCallbacks).toHaveLength(0);
      expect(queryClient.getQueryData(['organizations', 'org1'])).toMatchObject({
        users: [{ userId: 'other', permissions: ['read'] }],
      });
      view.rerender({ userId: 'member' });
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
      });

      expect(inventoryFetches('member')).toBe(1);
      expect(view.result.current.inventory.fetchStatus).toBe('idle');

      view.rerender({ userId: 'other' });
      await waitFor(() => expect(inventoryFetches('other')).toBe(1));
      view.rerender({ userId: null });
      await act(async () => {
        queryClient.setQueryData(['organizations', 'org1'], {
          id: 'org1',
          userId: 'owner',
          users: [
            { userId: 'member', permissions: [] },
            { userId: 'other', permissions: ['read'] },
          ],
        });
      });
      expect(
        queryClient.getMutationCache().findAll({ mutationKey: ['organizations', 'remove-member'], status: 'success' })
      ).toHaveLength(1);
      view.rerender({ userId: 'member' });
      await waitFor(() => expect(inventoryFetches('member')).toBe(2));
      await waitFor(() => expect(view.result.current.inventory.isSuccess).toBe(true));
    } finally {
      view.unmount();
      queryClient.clear();
      vi.unstubAllGlobals();
    }
  });
});

describe('organization invite link pages', () => {
  it('loads the next cursor and keeps earlier rows', async () => {
    get.mockReset();
    get.mockResolvedValueOnce({ data: [{ id: 'link-a' }], headers: { 'x-next-cursor': '000000000000000000000001' } });
    const { result } = renderWithClient(() => useOrganizationInviteLinks('org-pages'));
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'link-a' }]));
    expect(result.current.hasNextPage).toBe(true);
    get.mockResolvedValueOnce({ data: [{ id: 'link-b' }], headers: {} });
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.data).toEqual([{ id: 'link-a' }, { id: 'link-b' }]));
    expect(get).toHaveBeenLastCalledWith('/api/organizations/org-pages/invite-links', {
      params: { after: '000000000000000000000001' },
    });
    expect(result.current.hasNextPage).toBe(false);
  });
});

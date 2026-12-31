import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useAccounts, useSelectedAccount } from './AccountSelector';

const mockUseUser = vi.fn();
const mockSetLLM = vi.fn();
// Hoisted so the vi.mock factory (hoisted above imports) can reference it, yet stay
// reconfigurable per test - the reload-persistence test needs to flip its return value.
const { mockUseGetUserOrgs, mockPut } = vi.hoisted(() => ({
  mockUseGetUserOrgs: vi.fn(),
  mockPut: vi.fn(async (_url: string, _body: unknown) => ({})),
}));

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => mockUseUser(),
}));

vi.mock('@client/app/contexts/LLMContext', () => ({
  // useLLM is called as useLLM(s => s.setLLM)
  useLLM: (selector: (s: { setLLM: typeof mockSetLLM }) => unknown) => selector({ setLLM: mockSetLLM }),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { put: mockPut } }));

vi.mock('@client/app/hooks/data/organizations', () => ({
  useGetUserOrganizations: () => mockUseGetUserOrgs(),
}));

describe('useAccounts - name sync on profile rename', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset the persisted selected-account store between tests
    useSelectedAccount.setState({ selectedAccount: null });
    // Default: org list resolved with no orgs (matches a solo user).
    mockUseGetUserOrgs.mockReturnValue({ data: [], isSuccess: true, refetch: vi.fn() });
  });

  it('updates the selected account name when the user renames their profile (no reload)', async () => {
    mockUseUser.mockReturnValue({ currentUser: { id: 'user-1', name: 'Old Name', currentCredits: 10000 } });

    const { rerender } = renderHook(() => useAccounts());

    // Personal account is auto-selected.
    await waitFor(() => expect(useSelectedAccount.getState().selectedAccount?.name).toBe('Old Name (Personal)'));

    // Simulate a profile rename: currentUser.name changes, credits unchanged.
    mockUseUser.mockReturnValue({ currentUser: { id: 'user-1', name: 'New Name', currentCredits: 10000 } });
    rerender();

    await waitFor(() => expect(useSelectedAccount.getState().selectedAccount?.name).toBe('New Name (Personal)'));
  });
});

describe('useAccounts - active Team context survives reload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedAccount.setState({ selectedAccount: null });
    mockUseUser.mockReturnValue({ currentUser: { id: 'user-1', name: 'Owner', currentCredits: 10000 } });
  });

  it('does not reset a persisted Team selection to Personal while orgs are still loading', async () => {
    // Persisted Team account from a prior session (what Zustand persist restores on reload).
    useSelectedAccount.setState({
      selectedAccount: { id: 'org-1', name: 'Acme', personal: false, credits: 500 },
    });
    // Orgs not resolved yet - org accounts load after first paint, so the account list is
    // briefly just [Personal] and the persisted Team account looks "missing".
    mockUseGetUserOrgs.mockReturnValue({ data: undefined, isSuccess: false, refetch: vi.fn() });

    renderHook(() => useAccounts());

    // The guard must NOT wipe the Team selection during the loading window.
    await waitFor(() => expect(useSelectedAccount.getState().selectedAccount?.id).toBe('org-1'));
  });

  it('does reset to Personal once orgs resolve and the selected account is genuinely gone', async () => {
    useSelectedAccount.setState({
      selectedAccount: { id: 'org-gone', name: 'Left Org', personal: false, credits: 0 },
    });
    // Orgs resolved, and the persisted org is no longer among them (user left it).
    mockUseGetUserOrgs.mockReturnValue({ data: [], isSuccess: true, refetch: vi.fn() });

    renderHook(() => useAccounts());

    await waitFor(() => {
      const selected = useSelectedAccount.getState().selectedAccount;
      expect(selected?.personal).toBe(true);
      expect(selected?.id).toBe('user-1');
    });
  });
});

describe('useAccounts - LLM organizationId follows the selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseUser.mockReturnValue({ currentUser: { id: 'user-1', name: 'Owner', currentCredits: 10000 } });
    mockUseGetUserOrgs.mockReturnValue({
      data: [{ id: 'org-1', name: 'Acme', currentCredits: 500 }],
      isSuccess: true,
      refetch: vi.fn(),
    });
  });

  it('restores the persisted Team on mount and clears it when Personal is picked', async () => {
    useSelectedAccount.setState({
      selectedAccount: { id: 'org-1', name: 'Acme', personal: false, credits: 500 },
    });

    const { result } = renderHook(() => useAccounts());
    expect(mockSetLLM.mock.calls).toEqual([[{ organizationId: 'org-1' }]]);

    const personal = result.current.accounts.find(account => account.personal)!;
    act(() => result.current.chooseAccount(personal));
    expect(mockSetLLM).toHaveBeenLastCalledWith({ organizationId: null });

    const team = result.current.accounts.find(account => !account.personal)!;
    act(() => result.current.chooseAccount(team));
    expect(mockSetLLM).toHaveBeenLastCalledWith({ organizationId: 'org-1' });
  });
});

describe('useAccounts - team seats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedAccount.setState({ selectedAccount: null });
    mockUseUser.mockReturnValue({ currentUser: { id: 'user-1', name: 'Owner', currentCredits: 10000 } });
  });

  it('carries the org seat count onto the selected account and follows later changes', async () => {
    const orgs = (seats: number) => ({
      data: [{ id: 'o1', name: 'Acme', currentCredits: 500, seats }],
      isSuccess: true,
      refetch: vi.fn(),
    });
    useSelectedAccount.setState({
      selectedAccount: { id: 'o1', name: 'Acme', personal: false, credits: 500 },
    });
    mockUseGetUserOrgs.mockReturnValue(orgs(3));
    const { rerender } = renderHook(() => useAccounts());
    await waitFor(() => expect(useSelectedAccount.getState().selectedAccount?.seats).toBe(3));

    mockUseGetUserOrgs.mockReturnValue(orgs(5));
    rerender();
    await waitFor(() => expect(useSelectedAccount.getState().selectedAccount?.seats).toBe(5));
  });
});

describe('useAccounts - saving the pick as the payer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSelectedAccount.setState({ selectedAccount: null });
    mockUseUser.mockReturnValue({ currentUser: { id: 'user-1', name: 'Owner', currentCredits: 10000 } });
    mockUseGetUserOrgs.mockReturnValue({
      data: [{ id: 'org-1', name: 'Acme', currentCredits: 500 }],
      isSuccess: true,
      refetch: vi.fn(),
    });
  });

  it('saves nothing for the automatic Personal default', async () => {
    renderHook(() => useAccounts());
    await waitFor(() => expect(useSelectedAccount.getState().selectedAccount?.id).toBe('user-1'));
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('saves each pick, Personal included, and keeps the selection when a save fails', async () => {
    const { result } = renderHook(() => useAccounts());
    const team = result.current.accounts.find(account => !account.personal)!;
    const personal = result.current.accounts.find(account => account.personal)!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockPut.mockRejectedValueOnce(new Error('offline'));

    act(() => result.current.chooseAccount(team));
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(useSelectedAccount.getState().selectedAccount?.id).toBe('org-1');

    act(() => result.current.chooseAccount(personal));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut.mock.calls).toEqual([
      ['/api/users/user-1/organization', { organizationId: 'org-1' }],
      ['/api/users/user-1/organization', { organizationId: null }],
    ]);
    warn.mockRestore();
  });

  it.each([
    ['the user is in no organization', { data: [], isSuccess: true }],
    ['the organizations have not loaded', { data: undefined, isSuccess: false }],
  ])('selects Personal without saving it when %s', (_label, query) => {
    mockUseGetUserOrgs.mockReturnValue({ ...query, refetch: vi.fn() });
    const { result } = renderHook(() => useAccounts());
    act(() => result.current.chooseAccount(result.current.accounts[0]));
    expect(useSelectedAccount.getState().selectedAccount?.id).toBe('user-1');
    expect(mockPut).not.toHaveBeenCalled();
  });
});

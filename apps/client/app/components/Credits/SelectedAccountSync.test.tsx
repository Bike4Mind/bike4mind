import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  authenticated: true,
  user: { currentUser: { id: 'user-1', name: 'Me', currentCredits: 5 } as { id: string } | null },
  orgs: vi.fn(),
  setLLM: vi.fn(),
}));

vi.mock('@client/app/hooks/useAccessToken', () => ({ useIsFullyAuthenticated: () => h.authenticated }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector?: (state: typeof h.user) => unknown) => (selector ? selector(h.user) : h.user),
}));
vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (state: { setLLM: typeof h.setLLM }) => unknown) => selector({ setLLM: h.setLLM }),
}));
vi.mock('@client/app/hooks/data/organizations', () => ({ useGetUserOrganizations: h.orgs }));

import { billingAccountHeaders } from './billingAccountHeader';
import { SelectedAccountSync } from './SelectedAccountSync';
import { useSelectedAccount } from './selectedAccountStore';

const TEAM = { id: 'org-1', name: 'Team', personal: false, credits: 5 };
const sentAccount = () => Object.values(billingAccountHeaders())[0];
const resolved = (data: unknown[]) => ({ data, isSuccess: true, refetch: vi.fn() });

// Nothing here renders the profile menu, as on a phone with the sidebar closed.
describe('SelectedAccountSync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.authenticated = true;
    h.user.currentUser = { id: 'user-1', name: 'Me', currentCredits: 5 } as { id: string };
    useSelectedAccount.setState({ selectedAccount: null });
    h.orgs.mockReturnValue(resolved([]));
  });

  it('selects Personal for a member who never picked an account', async () => {
    render(<SelectedAccountSync />);
    await waitFor(() => expect(sentAccount()).toBe('personal'));
  });

  it('moves a member off an organization they no longer belong to', async () => {
    useSelectedAccount.setState({ selectedAccount: TEAM });
    render(<SelectedAccountSync />);
    await waitFor(() => expect(sentAccount()).toBe('personal'));
    expect(h.setLLM).toHaveBeenLastCalledWith({ organizationId: null });
  });

  it('keeps the selected organization while the organization list loads', () => {
    h.orgs.mockReturnValue({ data: undefined, isSuccess: false, refetch: vi.fn() });
    useSelectedAccount.setState({ selectedAccount: TEAM });
    render(<SelectedAccountSync />);
    expect(sentAccount()).toBe('org-1');
  });

  it('rechecks membership while an organization is selected, and moves to Personal when it is gone', async () => {
    h.orgs.mockReturnValue(resolved([{ id: 'org-1', name: 'Team', currentCredits: 5 }]));
    useSelectedAccount.setState({ selectedAccount: TEAM });
    const { rerender } = render(<SelectedAccountSync />);
    expect(h.orgs).toHaveBeenLastCalledWith('user-1', { keepFresh: true });

    h.orgs.mockReturnValue(resolved([]));
    rerender(<SelectedAccountSync />);
    await waitFor(() => expect(sentAccount()).toBe('personal'));
    expect(h.orgs).toHaveBeenLastCalledWith('user-1', { keepFresh: false });
  });

  it('gives chat the persisted organization after a reload', () => {
    h.orgs.mockReturnValue(resolved([{ id: 'org-1', name: 'Team', currentCredits: 5 }]));
    useSelectedAccount.setState({ selectedAccount: TEAM });
    render(<SelectedAccountSync />);
    expect(h.setLLM).toHaveBeenCalledWith({ organizationId: 'org-1' });
    expect(sentAccount()).toBe('org-1');
  });

  it.each([
    ['signed out', () => (h.user.currentUser = null)],
    ['not fully authenticated', () => (h.authenticated = false)],
  ])('does nothing while %s', (_label, arrange) => {
    arrange();
    render(<SelectedAccountSync />);
    expect(h.orgs).not.toHaveBeenCalled();
    expect(sentAccount()).toBeUndefined();
  });
});

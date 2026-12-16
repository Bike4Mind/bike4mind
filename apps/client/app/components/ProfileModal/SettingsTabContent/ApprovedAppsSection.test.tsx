// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const mockUseOAuthGrants = vi.fn();
const mockMutate = vi.fn();
const mockUseRevokeOAuthGrant = vi.fn(() => ({ mutate: mockMutate }));
const mockUseAccessToken = vi.fn(() => false);

vi.mock('@client/app/hooks/data/oauthGrants', () => ({
  useOAuthGrants: () => mockUseOAuthGrants(),
  useRevokeOAuthGrant: () => mockUseRevokeOAuthGrant(),
  useSetOAuthGrantSpendCap: () => ({ mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock('@client/app/hooks/useAccessToken', () => ({
  // The hook is called as useAccessToken(selector) -- pass the selector over the state object.
  useAccessToken: (selector: (s: { impersonating: boolean }) => boolean) =>
    selector({ impersonating: mockUseAccessToken() }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@client/app/routes/oauth/consentScopes', () => ({
  toConsentScopes: (scopes: string[]) => scopes.map(id => ({ id, label: id })),
}));

import ApprovedAppsSection from './ApprovedAppsSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderWithTheme = (ui: React.ReactElement) => render(<CssVarsProvider theme={appTheme}>{ui}</CssVarsProvider>);

const GRANT_A = {
  clientId: 'client-a',
  clientName: 'TestApp',
  scopes: ['openid', 'profile'],
  approvedAt: '2026-06-15T00:00:00.000Z',
};

const GRANT_B = {
  clientId: 'client-b',
  clientName: 'AnotherApp',
  scopes: ['email'],
  approvedAt: '2026-07-01T00:00:00.000Z',
};

describe('ApprovedAppsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseRevokeOAuthGrant.mockReturnValue({ mutate: mockMutate });
    mockUseAccessToken.mockReturnValue(false);
  });

  it('shows empty state when there are no grants', () => {
    mockUseOAuthGrants.mockReturnValue({ data: [], isLoading: false, isError: false });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.getByTestId('approved-apps-empty')).toBeTruthy();
  });

  it('shows loading text while fetching', () => {
    mockUseOAuthGrants.mockReturnValue({ data: undefined, isLoading: true, isError: false });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.getByText('Loading...')).toBeTruthy();
  });

  it('shows an error state when the first fetch fails (no cached data)', () => {
    mockUseOAuthGrants.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.getByTestId('approved-apps-error')).toBeTruthy();
    expect(screen.queryByTestId('approved-apps-empty')).toBeNull();
  });

  it('shows empty state when grants are empty and a background refetch fails', () => {
    // data: [] + isError: true -- the empty message should still show, not a blank card
    mockUseOAuthGrants.mockReturnValue({ data: [], isLoading: false, isError: true });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.getByTestId('approved-apps-empty')).toBeTruthy();
    expect(screen.queryByTestId('approved-apps-error')).toBeNull();
  });

  it('keeps showing a valid cached list when a background refetch fails', () => {
    // isError=true but grants is the stale cached value -- error branch must not replace the list
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A], isLoading: false, isError: true });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.queryByTestId('approved-apps-error')).toBeNull();
    expect(screen.getByText('TestApp')).toBeTruthy();
  });

  it('renders a row for each grant with name, scope chips, and revoke button', () => {
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A, GRANT_B], isLoading: false, isError: false });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.getByText('TestApp')).toBeTruthy();
    expect(screen.getByText('AnotherApp')).toBeTruthy();
    // scope chips
    expect(screen.getByTitle('openid')).toBeTruthy();
    expect(screen.getByTitle('email')).toBeTruthy();
    expect(screen.getByTestId('approved-app-revoke-btn-client-a')).toBeTruthy();
    expect(screen.getByTestId('approved-app-revoke-btn-client-b')).toBeTruthy();
  });

  it('calls revoke mutation with the correct clientId and all lifecycle callbacks', () => {
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A], isLoading: false, isError: false });
    renderWithTheme(<ApprovedAppsSection />);
    fireEvent.click(screen.getByTestId('approved-app-revoke-btn-client-a'));
    expect(mockMutate).toHaveBeenCalledWith(
      { clientId: 'client-a' },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
        onSettled: expect.any(Function),
      })
    );
  });

  it('shows a success toast after revoke succeeds', async () => {
    const { toast } = await import('sonner');
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A], isLoading: false, isError: false });
    mockMutate.mockImplementation((_vars: unknown, callbacks: any) => {
      callbacks.onSuccess();
      callbacks.onSettled();
    });
    renderWithTheme(<ApprovedAppsSection />);
    fireEvent.click(screen.getByTestId('approved-app-revoke-btn-client-a'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Access revoked for TestApp'));
  });

  it('shows an error toast when revoke fails', async () => {
    const { toast } = await import('sonner');
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A], isLoading: false, isError: false });
    mockMutate.mockImplementation((_vars: unknown, callbacks: any) => {
      callbacks.onError();
      callbacks.onSettled();
    });
    renderWithTheme(<ApprovedAppsSection />);
    fireEvent.click(screen.getByTestId('approved-app-revoke-btn-client-a'));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not revoke access for TestApp'));
  });

  it('only marks the clicked row as loading (aria-busy), not all rows', () => {
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A, GRANT_B], isLoading: false, isError: false });
    // mutate that never calls onSettled so the pending state stays
    mockMutate.mockImplementation(() => {});
    renderWithTheme(<ApprovedAppsSection />);
    fireEvent.click(screen.getByTestId('approved-app-revoke-btn-client-a'));
    const btnA = screen.getByTestId('approved-app-revoke-btn-client-a');
    const btnB = screen.getByTestId('approved-app-revoke-btn-client-b');
    expect(btnA.getAttribute('aria-busy')).toBe('true');
    expect(btnB.getAttribute('aria-busy')).toBeNull();
  });

  it('spinner clears after onSettled fires', async () => {
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A], isLoading: false, isError: false });
    let settle: () => void;
    mockMutate.mockImplementation((_vars: unknown, callbacks: any) => {
      callbacks.onSuccess();
      settle = callbacks.onSettled;
    });
    renderWithTheme(<ApprovedAppsSection />);
    fireEvent.click(screen.getByTestId('approved-app-revoke-btn-client-a'));
    const btn = screen.getByTestId('approved-app-revoke-btn-client-a');
    expect(btn.getAttribute('aria-busy')).toBe('true');
    await waitFor(() => {
      settle();
    });
    await waitFor(() => expect(btn.getAttribute('aria-busy')).toBeNull());
  });

  it('hides the Revoke button while impersonating', () => {
    mockUseAccessToken.mockReturnValue(true);
    mockUseOAuthGrants.mockReturnValue({ data: [GRANT_A], isLoading: false, isError: false });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.queryByTestId('approved-app-revoke-btn-client-a')).toBeNull();
  });

  const CONNECTOR = {
    clientId: 'https://claude.example/client.json',
    clientName: 'Claude',
    kind: 'connector',
    clientHost: 'claude.example',
    exposureCeiling: 'organization',
    lastUsedAt: '2026-12-14T10:00:00.000Z',
    scopes: ['me:read'],
    approvedAt: '2026-12-01T00:00:00.000Z',
    monthlySpendCap: null,
    monthSpentCredits: 0,
  };

  it('lists connectors under Connected apps with host, name, last use, ceiling, spend cap and revoke', () => {
    mockUseOAuthGrants.mockReturnValue({
      data: [{ ...GRANT_A, kind: 'app' }, CONNECTOR],
      isLoading: false,
      isError: false,
    });
    renderWithTheme(<ApprovedAppsSection />);

    const list = screen.getByTestId('connected-apps-list');
    expect(list).toHaveTextContent('Claude');
    expect(screen.getByTestId(`connected-app-host-${CONNECTOR.clientId}`)).toHaveTextContent('claude.example');
    // Formatted as the component formats it, so a raw ISO string or approvedAt in its place fails.
    const lastUsed = new Date(CONNECTOR.lastUsedAt).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    expect(screen.getByTestId(`connected-app-last-used-${CONNECTOR.clientId}`)).toHaveTextContent(
      `Last used ${lastUsed}`
    );
    expect(screen.getByTestId(`connected-app-ceiling-${CONNECTOR.clientId}`)).toHaveTextContent(
      'Publish ceiling: Organization'
    );
    expect(screen.getByTestId(`approved-app-revoke-btn-${CONNECTOR.clientId}`)).toBeTruthy();
    expect(screen.getByTestId(`approved-app-spend-cap-btn-${CONNECTOR.clientId}`)).toBeTruthy();
    expect(screen.getByTestId(`approved-app-spend-${CONNECTOR.clientId}`)).toHaveTextContent(
      '0 credits this month \u00b7 no monthly cap'
    );
    // The other app keeps its spend cap, outside the Connected apps list.
    expect(list).not.toHaveTextContent('TestApp');
    expect(screen.getByTestId('approved-app-spend-cap-btn-client-a')).toBeTruthy();
  });

  it("revokes a connector by its client id from the connector's row", () => {
    mockUseOAuthGrants.mockReturnValue({ data: [CONNECTOR], isLoading: false, isError: false });
    renderWithTheme(<ApprovedAppsSection />);
    fireEvent.click(screen.getByTestId(`approved-app-revoke-btn-${CONNECTOR.clientId}`));
    expect(mockMutate).toHaveBeenCalledWith({ clientId: CONNECTOR.clientId }, expect.any(Object));
  });

  it('says Never used for a connector with no recorded use', () => {
    mockUseOAuthGrants.mockReturnValue({
      data: [{ ...CONNECTOR, lastUsedAt: null }],
      isLoading: false,
      isError: false,
    });
    renderWithTheme(<ApprovedAppsSection />);
    expect(screen.getByTestId(`connected-app-last-used-${CONNECTOR.clientId}`)).toHaveTextContent('Never used');
  });
});

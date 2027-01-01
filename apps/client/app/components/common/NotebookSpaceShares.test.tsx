import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { SpaceSummary } from '@client/app/hooks/data/spaces';
import NotebookSpaceShares from './NotebookSpaceShares';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  shareMutate: vi.fn(),
  unshareMutate: vi.fn(),
  state: { spaces: [] as unknown[], enabled: true },
}));

vi.mock('@client/app/utils/sessionsAPICalls', () => ({ getSessionByIdFromServer: mocks.getSession }));
vi.mock('@client/app/hooks/data/spaces', () => ({
  useSpaces: () => ({ data: mocks.state.spaces }),
  useShareSessionWithSpace: () => ({ mutate: mocks.shareMutate, isPending: false }),
  useUnshareSessionFromSpace: () => ({ mutate: mocks.unshareMutate, isPending: false }),
}));
vi.mock('@client/app/hooks/useSpacesEnabled', () => ({
  useSpacesEnabled: () => ({ enabled: mocks.state.enabled, ready: true }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (children: ReactNode) => <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>;

const makeSpace = (over: Partial<SpaceSummary> = {}): SpaceSummary => ({
  id: 'sp1',
  name: 'Research Space',
  description: null,
  parentOrganizationId: 'orgA',
  memberCount: 4,
  isOwner: true,
  ...over,
});

const renderSection = () => render(wrap(<NotebookSpaceShares sessionId="s1" open />));

describe('NotebookSpaceShares', () => {
  let user: ReturnType<typeof userEvent.setup>;

  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();
    user = userEvent.setup();
    mocks.state.enabled = true;
    mocks.state.spaces = [makeSpace()];
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [] });
  });

  it('renders nothing with the flag off, without reading the notebook', () => {
    mocks.state.enabled = false;
    renderSection();
    expect(screen.queryByTestId('notebook-space-shares')).not.toBeInTheDocument();
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it('renders nothing with no Spaces and no shares', async () => {
    mocks.state.spaces = [];
    renderSection();
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalled());
    expect(screen.queryByTestId('notebook-space-shares')).not.toBeInTheDocument();
  });

  it('disables a Space outside the notebook organization and shows the reason', async () => {
    mocks.state.spaces = [makeSpace(), makeSpace({ id: 'sp2', name: 'Elsewhere', parentOrganizationId: 'orgB' })];
    mocks.getSession.mockResolvedValue({ id: 's1', organizationId: 'orgA', spaces: [] });
    renderSection();
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalled());
    await user.click(screen.getByTestId('notebook-space-share-select'));

    expect(screen.getByTestId('notebook-space-share-option-sp1')).not.toHaveAttribute('aria-disabled', 'true');
    const blocked = screen.getByTestId('notebook-space-share-option-sp2');
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked).toHaveTextContent("Only a Space in this notebook's organization can be given it");
  });

  it('enables every Space on a personal notebook', async () => {
    mocks.state.spaces = [makeSpace(), makeSpace({ id: 'sp2', name: 'Elsewhere', parentOrganizationId: 'orgB' })];
    renderSection();
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalled());
    await user.click(screen.getByTestId('notebook-space-share-select'));

    expect(screen.getByTestId('notebook-space-share-option-sp1')).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('notebook-space-share-option-sp2')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('adds a share by posting the chosen Space and shows the returned list', async () => {
    mocks.shareMutate.mockImplementation((_id: string, opts: { onSuccess: (s: unknown) => void }) =>
      opts.onSuccess([{ spaceId: 'sp1', permissions: ['read'] }])
    );
    renderSection();
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalled());
    await user.click(screen.getByTestId('notebook-space-share-select'));
    await user.click(screen.getByTestId('notebook-space-share-option-sp1'));
    await user.click(screen.getByTestId('notebook-space-share-add-btn'));

    expect(mocks.shareMutate).toHaveBeenCalledWith('sp1', expect.any(Object));
    expect(await screen.findByTestId('notebook-space-share-row-sp1')).toHaveTextContent('Research Space');
  });

  it('lists current shares by Space name and removes one with DELETE', async () => {
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    mocks.unshareMutate.mockImplementation((_id: string, opts: { onSuccess: (s: unknown) => void }) =>
      opts.onSuccess([])
    );
    renderSection();
    expect(await screen.findByTestId('notebook-space-share-row-sp1')).toHaveTextContent('Research Space');
    await user.click(screen.getByTestId('notebook-space-share-remove-sp1'));

    expect(mocks.unshareMutate).toHaveBeenCalledWith('sp1', expect.any(Object));
    await waitFor(() => expect(screen.queryByTestId('notebook-space-share-row-sp1')).not.toBeInTheDocument());
  });

  it('shows an error with Retry when the initial read fails, and recovers on retry', async () => {
    mocks.getSession.mockRejectedValueOnce(new Error('offline'));
    renderSection();
    expect(await screen.findByTestId('notebook-space-shares-error')).toBeInTheDocument();
    expect(screen.queryByTestId('notebook-space-share-add-btn')).not.toBeInTheDocument();

    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    await user.click(screen.getByTestId('notebook-space-shares-retry'));
    expect(await screen.findByTestId('notebook-space-share-row-sp1')).toBeInTheDocument();
    expect(screen.queryByTestId('notebook-space-shares-error')).not.toBeInTheDocument();
  });

  it('shows the error even when the caller has no Spaces', async () => {
    mocks.state.spaces = [];
    mocks.getSession.mockRejectedValue(new Error('offline'));
    renderSection();
    expect(await screen.findByTestId('notebook-space-shares-retry')).toBeInTheDocument();
  });

  it('keeps the controls disabled until the initial read settles', async () => {
    let resolveRead: (value: unknown) => void = () => {};
    mocks.getSession.mockReturnValue(new Promise(resolve => (resolveRead = resolve)));
    renderSection();
    expect(screen.getByTestId('notebook-space-share-select')).toBeDisabled();
    expect(screen.getByTestId('notebook-space-share-add-btn')).toBeDisabled();

    resolveRead({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    await waitFor(() => expect(screen.getByTestId('notebook-space-share-remove-sp1')).not.toBeDisabled());
    expect(screen.getByTestId('notebook-space-share-select')).not.toBeDisabled();
  });
});

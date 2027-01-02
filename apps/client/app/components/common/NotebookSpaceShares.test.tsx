import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { SpaceSummary } from '@client/app/hooks/data/spaces';
import NotebookSpaceShares from './NotebookSpaceShares';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  shareMutate: vi.fn(),
  unshareMutate: vi.fn(),
  refetch: vi.fn(),
  state: {
    spaces: [] as unknown[] | undefined,
    spacesError: false,
    removing: undefined as string | undefined,
    enabled: true,
  },
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('@client/app/utils/sessionsAPICalls', () => ({ getSessionByIdFromServer: mocks.getSession }));
vi.mock('@client/app/hooks/data/spaces', async () => {
  const { useState } = await import('react');
  return {
    useSpaces: () => ({ data: mocks.state.spaces, isError: mocks.state.spacesError, refetch: mocks.refetch }),
    useShareSessionWithSpace: () => {
      const [isPending, setPending] = useState(false);
      const mutate = (target: unknown, opts: { onSuccess: (shares: unknown) => void }) => {
        setPending(true);
        mocks.shareMutate(target, {
          onSuccess: (shares: unknown) => {
            setPending(false);
            opts.onSuccess(shares);
          },
        });
      };
      return { mutate, isPending };
    },
    useUnshareSessionFromSpace: () => ({
      mutate: mocks.unshareMutate,
      isPending: !!mocks.state.removing,
      variables: mocks.state.removing ? { spaceId: mocks.state.removing } : undefined,
    }),
  };
});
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
    mocks.state.spacesError = false;
    mocks.state.removing = undefined;
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [] });
  });

  it('renders nothing with the flag off, without reading the notebook', () => {
    mocks.state.enabled = false;
    renderSection();
    expect(screen.queryByTestId('notebook-space-shares')).not.toBeInTheDocument();
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it('says there are no Spaces and links to the Spaces page', async () => {
    mocks.state.spaces = [];
    const onNavigate = vi.fn();
    render(wrap(<NotebookSpaceShares sessionId="s1" open onNavigate={onNavigate} />));
    expect(await screen.findByTestId('notebook-space-shares-empty')).toHaveTextContent('You are not in any Space yet.');
    expect(screen.queryByTestId('notebook-space-share-select')).not.toBeInTheDocument();
    const link = screen.getByTestId('notebook-space-shares-empty-link');
    expect(link).toHaveAttribute('href', '/spaces');
    expect(link).not.toHaveAttribute('target');
    await user.click(link);
    expect(onNavigate).toHaveBeenCalled();
  });

  it('shows loading while the Spaces list loads, with no share rows', async () => {
    mocks.state.spaces = undefined;
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    renderSection();
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalled());
    expect(screen.getByTestId('notebook-space-shares-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('notebook-space-share-row-sp1')).not.toBeInTheDocument();
  });

  it('shows an error with Retry when the Spaces list fails', async () => {
    mocks.state.spaces = undefined;
    mocks.state.spacesError = true;
    renderSection();
    expect(screen.getByTestId('notebook-space-shares-load-error')).toBeInTheDocument();
    await user.click(screen.getByTestId('notebook-space-shares-load-retry'));
    expect(mocks.refetch).toHaveBeenCalled();
  });

  it('keeps unnamed shares removable when the Spaces list fails', async () => {
    mocks.state.spaces = undefined;
    mocks.state.spacesError = true;
    mocks.getSession.mockResolvedValue({
      id: 's1',
      spaces: [
        { spaceId: 'sp1', permissions: ['read'] },
        { spaceId: 'sp2', permissions: ['read'] },
      ],
    });
    mocks.unshareMutate.mockImplementation((_target: unknown, opts: { onSuccess: (s: unknown) => void }) =>
      opts.onSuccess([{ spaceId: 'sp1', permissions: ['read'] }])
    );
    renderSection();
    expect(await screen.findByTestId('notebook-space-share-row-sp1')).toHaveTextContent('Shared Space 1');
    await user.click(screen.getByRole('button', { name: 'Remove share with Shared Space 2' }));
    expect(screen.getByTestId('space-share-remove-summary')).toHaveTextContent('Every member of Shared Space 2');
    await user.click(screen.getByTestId('space-share-remove-confirm-btn'));

    expect(mocks.unshareMutate).toHaveBeenCalledWith(
      { spaceId: 'sp2', spaceName: 'Shared Space 2' },
      expect.any(Object)
    );
    await waitFor(() => expect(screen.queryByTestId('notebook-space-share-row-sp2')).not.toBeInTheDocument());
    expect(screen.getByTestId('notebook-space-share-row-sp1')).toHaveTextContent(/^Shared Space$/);
  });

  const startShare = async () => {
    let finish: () => void = () => {};
    mocks.shareMutate.mockImplementation((_target: unknown, opts: { onSuccess: (s: unknown) => void }) => {
      finish = () => act(() => opts.onSuccess([{ spaceId: 'sp1', permissions: ['read'] }]));
    });
    render(
      wrap(
        <>
          <input data-testid="outside-input" />
          <NotebookSpaceShares sessionId="s1" open />
        </>
      )
    );
    await waitFor(() => expect(screen.getByTestId('notebook-space-share-select')).not.toBeDisabled());
    await user.click(screen.getByTestId('notebook-space-share-select'));
    await user.click(screen.getByTestId('notebook-space-share-option-sp1'));
    await user.click(screen.getByTestId('notebook-space-share-add-btn'));
    return () => finish();
  };

  it('disables the picker while sharing, then focuses it', async () => {
    const finish = await startShare();
    const select = screen.getByTestId('notebook-space-share-select');
    expect(select).toBeDisabled();
    finish();
    expect(select).not.toBeDisabled();
    expect(select).toHaveFocus();
  });

  it('leaves focus on a control the user moved to while sharing', async () => {
    const finish = await startShare();
    await user.click(screen.getByTestId('outside-input'));
    finish();
    expect(screen.getByTestId('notebook-space-share-row-sp1')).toBeInTheDocument();
    expect(screen.getByTestId('outside-input')).toHaveFocus();
  });

  it('takes focus back from a surrounding container, where a focus trap leaves it', async () => {
    let finish: () => void = () => {};
    mocks.shareMutate.mockImplementation((_target: unknown, opts: { onSuccess: (s: unknown) => void }) => {
      finish = () => act(() => opts.onSuccess([]));
    });
    render(
      wrap(
        <div tabIndex={-1} data-testid="surrounding-dialog">
          <NotebookSpaceShares sessionId="s1" open />
        </div>
      )
    );
    await waitFor(() => expect(screen.getByTestId('notebook-space-share-select')).not.toBeDisabled());
    await user.click(screen.getByTestId('notebook-space-share-select'));
    await user.click(screen.getByTestId('notebook-space-share-option-sp1'));
    await user.click(screen.getByTestId('notebook-space-share-add-btn'));
    screen.getByTestId('surrounding-dialog').focus();
    finish();
    expect(screen.getByTestId('notebook-space-share-select')).toHaveFocus();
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

  it('lets the picker popup be narrower than its longest Space name', async () => {
    const user = userEvent.setup();
    renderSection();
    await waitFor(() => expect(screen.getByTestId('notebook-space-share-select')).not.toBeDisabled());
    await user.click(screen.getByTestId('notebook-space-share-select'));
    const listbox = screen.getByTestId('notebook-space-share-option-sp1').closest('[role="listbox"]')!;
    expect(getComputedStyle(listbox).minWidth).toMatch(/^0(px)?$/);
  });

  it('adds a share by posting the chosen Space and shows the returned list', async () => {
    mocks.shareMutate.mockImplementation((_target: unknown, opts: { onSuccess: (s: unknown) => void }) =>
      opts.onSuccess([{ spaceId: 'sp1', permissions: ['read'] }])
    );
    renderSection();
    await waitFor(() => expect(mocks.getSession).toHaveBeenCalled());
    await user.click(screen.getByTestId('notebook-space-share-select'));
    await user.click(screen.getByTestId('notebook-space-share-option-sp1'));
    await user.click(screen.getByTestId('notebook-space-share-add-btn'));

    expect(mocks.shareMutate).toHaveBeenCalledWith({ spaceId: 'sp1', spaceName: 'Research Space' }, expect.any(Object));
    await waitFor(() => expect(screen.getByTestId('notebook-space-share-select')).toHaveFocus());
    expect(await screen.findByTestId('notebook-space-share-row-sp1')).toHaveTextContent('Research Space');
  });

  it('asks before removing a share, then removes it and keeps focus in the section', async () => {
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    mocks.unshareMutate.mockImplementation((_target: unknown, opts: { onSuccess: (s: unknown) => void }) =>
      opts.onSuccess([])
    );
    renderSection();
    expect(await screen.findByTestId('notebook-space-share-row-sp1')).toHaveTextContent('Research Space');
    await user.click(screen.getByTestId('notebook-space-share-remove-sp1'));

    expect(mocks.unshareMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('space-share-remove-summary')).toHaveTextContent(
      'Every member of Research Space loses access to this notebook, unless they also have it another way.'
    );
    await user.click(screen.getByTestId('space-share-remove-confirm-btn'));

    expect(mocks.unshareMutate).toHaveBeenCalledWith(
      { spaceId: 'sp1', spaceName: 'Research Space' },
      expect.any(Object)
    );
    await waitFor(() => expect(screen.queryByTestId('notebook-space-share-row-sp1')).not.toBeInTheDocument());
    expect(screen.queryByTestId('space-share-remove-modal')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('notebook-space-share-select')).toHaveFocus());
  });

  it('keeps the share when the confirmation is cancelled', async () => {
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    renderSection();
    await user.click(await screen.findByTestId('notebook-space-share-remove-sp1'));
    await user.click(screen.getByTestId('space-share-remove-cancel-btn'));
    expect(mocks.unshareMutate).not.toHaveBeenCalled();
    expect(screen.getByTestId('notebook-space-share-row-sp1')).toBeInTheDocument();
  });

  it.each(['{Enter}', '{Delete}'])('opens the confirmation from the keyboard with %s', async key => {
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    renderSection();
    const remove = await screen.findByRole('button', { name: 'Remove share with Research Space' });
    await waitFor(() => expect(remove).not.toBeDisabled());
    remove.focus();
    await user.keyboard(key);
    expect(screen.getByTestId('space-share-remove-modal')).toBeInTheDocument();
  });

  it('puts the spinner on the share being removed, not on Share', async () => {
    mocks.state.removing = 'sp1';
    mocks.getSession.mockResolvedValue({ id: 's1', spaces: [{ spaceId: 'sp1', permissions: ['read'] }] });
    renderSection();
    expect(await screen.findByTestId('notebook-space-share-removing-sp1')).toBeInTheDocument();
    expect(screen.getByTestId('notebook-space-share-add-btn').querySelector('[role="progressbar"]')).toBeNull();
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

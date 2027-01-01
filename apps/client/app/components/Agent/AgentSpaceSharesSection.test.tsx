import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';

const h = vi.hoisted(() => ({
  enabled: true,
  spaces: [] as unknown[] | undefined,
  addAgentSpaceShare: vi.fn(),
  removeAgentSpaceShare: vi.fn(),
  refetch: vi.fn(),
  spacesError: false,
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...props }: { to: string; children: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
vi.mock('@client/app/hooks/useSpacesEnabled', () => ({
  useSpacesEnabled: () => ({ enabled: h.enabled, ready: true }),
}));
vi.mock('@client/app/hooks/data/spaces', () => ({
  useSpaces: () => ({ data: h.spaces, isError: h.spacesError, refetch: h.refetch }),
}));
vi.mock('@client/app/utils/agentsAPICalls', () => ({
  addAgentSpaceShare: h.addAgentSpaceShare,
  removeAgentSpaceShare: h.removeAgentSpaceShare,
}));
vi.mock('sonner', () => ({ toast: h.toast }));

import { AgentSpaceSharesSection, type AgentSpaceSharesSectionProps } from './AgentSpaceSharesSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);
const space = (id: string, parentOrganizationId: string | null = null) => ({
  id,
  name: `Space ${id}`,
  description: null,
  parentOrganizationId,
  memberCount: 2,
  isOwner: true,
});
const renderSection = (props: Partial<AgentSpaceSharesSectionProps> = {}) =>
  render(
    <Wrapper>
      <AgentSpaceSharesSection agentId="agent-1" isOwner {...props} />
    </Wrapper>
  );

describe('AgentSpaceSharesSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.enabled = true;
    h.spaces = [space('s1'), space('s2')];
    h.spacesError = false;
  });

  it('renders nothing when Spaces is off', () => {
    h.enabled = false;
    renderSection();
    expect(screen.queryByTestId('agent-space-shares-section')).toBeNull();
  });

  it('renders nothing for a non-owner', () => {
    renderSection({ isOwner: false });
    expect(screen.queryByTestId('agent-space-shares-section')).toBeNull();
  });

  const shared = { initialSpaces: [{ spaceId: 's1', permissions: ['read' as const] }] };

  it('asks before removing a share, then removes it and says so', async () => {
    h.removeAgentSpaceShare.mockResolvedValue([]);
    renderSection(shared);
    fireEvent.click(screen.getByRole('button', { name: 'Remove share with Space s1' }));
    expect(h.removeAgentSpaceShare).not.toHaveBeenCalled();
    expect(screen.getByTestId('space-share-remove-summary').textContent).toBe(
      'Every member of Space s1 loses access to this agent, unless they also have it another way.'
    );
    fireEvent.click(screen.getByTestId('space-share-remove-confirm-btn'));
    await waitFor(() => expect(h.removeAgentSpaceShare).toHaveBeenCalledWith('agent-1', 's1'));
    await waitFor(() => expect(screen.queryByTestId('agent-space-shares-row-s1')).toBeNull());
    expect(h.toast.success).toHaveBeenCalledWith('Agent is no longer shared with Space s1');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('agent-space-shares-select')));
  });

  it('names the failed removal and keeps the spinner off the Share button', async () => {
    let fail: (error: Error) => void = () => {};
    h.removeAgentSpaceShare.mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    renderSection(shared);
    fireEvent.click(screen.getByTestId('agent-space-shares-remove-s1'));
    fireEvent.click(screen.getByTestId('space-share-remove-confirm-btn'));

    const spinner = (id: string) => screen.getByTestId(id).querySelector('[role="progressbar"]');
    expect(spinner('agent-space-shares-remove-s1')).not.toBeNull();
    expect(spinner('space-share-remove-confirm-btn')).not.toBeNull();
    expect(spinner('agent-space-shares-add-btn')).toBeNull();

    fail(new Error('boom'));
    await waitFor(() =>
      expect(h.toast.error).toHaveBeenCalledWith('Could not stop sharing this agent with Space s1: boom')
    );
    expect(screen.getByTestId('agent-space-shares-row-s1')).toBeTruthy();
  });

  it('shows an already shared Space disabled in the picker', async () => {
    renderSection(shared);
    fireEvent.click(screen.getByTestId('agent-space-shares-select'));
    const option = await screen.findByTestId('agent-space-shares-option-s1');
    expect(option.getAttribute('aria-disabled')).toBe('true');
    expect(option.textContent).toContain('Already shared with this Space');
  });

  it('lets the picker popup be narrower than its longest Space name', async () => {
    renderSection();
    fireEvent.click(screen.getByTestId('agent-space-shares-select'));
    const listbox = (await screen.findByTestId('agent-space-shares-option-s1')).closest('[role="listbox"]')!;
    expect(getComputedStyle(listbox).minWidth).toMatch(/^0(px)?$/);
  });

  it('labels a share with a Space the owner is not in', () => {
    renderSection({ initialSpaces: [{ spaceId: 'gone', permissions: ['read'] }] });
    expect(screen.getByTestId('agent-space-shares-row-gone').textContent).toContain('A Space you are not in');
  });

  it('shows loading without claiming there are no Spaces or offering Remove', () => {
    h.spaces = undefined;
    renderSection(shared);
    expect(screen.getByTestId('agent-space-shares-loading')).toBeTruthy();
    expect(screen.queryByTestId('agent-space-shares-empty')).toBeNull();
    expect(screen.queryByTestId('agent-space-shares-remove-s1')).toBeNull();
  });

  it('shows an error with Retry when the Spaces list fails', () => {
    h.spaces = undefined;
    h.spacesError = true;
    renderSection(shared);
    expect(screen.getByTestId('agent-space-shares-row-s1').textContent).toContain('Shared Space');
    fireEvent.click(screen.getByTestId('agent-space-shares-load-retry'));
    expect(h.refetch).toHaveBeenCalled();
  });

  it('numbers unnamed shares and removes one while the Spaces list is failed', async () => {
    h.spaces = undefined;
    h.spacesError = true;
    h.removeAgentSpaceShare.mockResolvedValue([{ spaceId: 's1', permissions: ['read'] }]);
    renderSection({
      initialSpaces: [
        { spaceId: 's1', permissions: ['read'] },
        { spaceId: 's2', permissions: ['read'] },
      ],
    });
    expect(screen.getByTestId('agent-space-shares-row-s1').textContent).toContain('Shared Space 1');
    fireEvent.click(screen.getByRole('button', { name: 'Remove share with Shared Space 2' }));
    expect(screen.getByTestId('space-share-remove-summary').textContent).toContain('Every member of Shared Space 2');
    fireEvent.click(screen.getByTestId('space-share-remove-confirm-btn'));

    await waitFor(() => expect(screen.queryByTestId('agent-space-shares-row-s2')).toBeNull());
    expect(h.removeAgentSpaceShare).toHaveBeenCalledWith('agent-1', 's2');
    expect(h.toast.success).toHaveBeenCalledWith('Agent is no longer shared with Shared Space 2');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('agent-space-shares-section')));
  });

  const startShare = async () => {
    let finish: (shares: unknown[]) => void = () => {};
    h.addAgentSpaceShare.mockReturnValue(new Promise(resolve => (finish = resolve)));
    render(
      <Wrapper>
        <input data-testid="outside-input" />
        <AgentSpaceSharesSection agentId="agent-1" isOwner />
      </Wrapper>
    );
    fireEvent.click(screen.getByTestId('agent-space-shares-select'));
    fireEvent.click(await screen.findByTestId('agent-space-shares-option-s2'));
    const add = screen.getByTestId('agent-space-shares-add-btn');
    act(() => add.focus());
    fireEvent.click(add);
    return () => act(async () => finish([{ spaceId: 's2', permissions: ['read'] }]));
  };

  it('disables the picker while sharing, then focuses it', async () => {
    const finish = await startShare();
    const select = screen.getByTestId('agent-space-shares-select') as HTMLButtonElement;
    expect(select.disabled).toBe(true);
    await finish();
    await waitFor(() => expect(document.activeElement).toBe(select));
    expect(select.disabled).toBe(false);
  });

  it('leaves focus on a control the user moved to while sharing', async () => {
    const finish = await startShare();
    act(() => screen.getByTestId('outside-input').focus());
    await finish();
    expect(await screen.findByTestId('agent-space-shares-row-s2')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('outside-input'));
  });

  it('shows a link to the Spaces page instead of an empty picker', () => {
    h.spaces = [];
    renderSection();
    const link = screen.getByTestId('agent-space-shares-empty-link');
    expect(link.getAttribute('href')).toBe('/spaces');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener');
    expect(screen.queryByTestId('agent-space-shares-select')).toBeNull();
  });

  it('adds a share for the chosen Space', async () => {
    h.addAgentSpaceShare.mockResolvedValue([{ spaceId: 's2', permissions: ['read'] }]);
    renderSection();
    fireEvent.click(screen.getByTestId('agent-space-shares-select'));
    fireEvent.click(await screen.findByTestId('agent-space-shares-option-s2'));
    fireEvent.click(screen.getByTestId('agent-space-shares-add-btn'));
    await waitFor(() => expect(h.addAgentSpaceShare).toHaveBeenCalledWith('agent-1', 's2'));
    expect(await screen.findByTestId('agent-space-shares-row-s2')).toBeTruthy();
    expect(h.toast.success).toHaveBeenCalledWith('Agent shared with Space s2');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('agent-space-shares-select')));
  });

  it('disables a Space outside the organization of an org agent', async () => {
    h.spaces = [space('s1', 'org-1'), space('s2', 'org-2')];
    renderSection({ organizationId: 'org-1' });
    fireEvent.click(screen.getByTestId('agent-space-shares-select'));
    const blocked = await screen.findByTestId('agent-space-shares-option-s2');
    expect(blocked.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('agent-space-shares-option-s1').getAttribute('aria-disabled')).not.toBe('true');
  });
});

import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';

const h = vi.hoisted(() => ({
  enabled: true,
  spaces: [] as unknown[],
  addAgentSpaceShare: vi.fn(),
  removeAgentSpaceShare: vi.fn(),
}));
vi.mock('@client/app/hooks/useSpacesEnabled', () => ({
  useSpacesEnabled: () => ({ enabled: h.enabled, ready: true }),
}));
vi.mock('@client/app/hooks/data/spaces', () => ({ useSpaces: () => ({ data: h.spaces }) }));
vi.mock('@client/app/utils/agentsAPICalls', () => ({
  addAgentSpaceShare: h.addAgentSpaceShare,
  removeAgentSpaceShare: h.removeAgentSpaceShare,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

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

  it('lists existing shares and removes one', async () => {
    h.removeAgentSpaceShare.mockResolvedValue([]);
    renderSection({ initialSpaces: [{ spaceId: 's1', permissions: ['read'] }] });
    expect(screen.getByTestId('agent-space-shares-row-s1')).toBeTruthy();
    fireEvent.click(screen.getByTestId('agent-space-shares-remove-s1'));
    await waitFor(() => expect(h.removeAgentSpaceShare).toHaveBeenCalledWith('agent-1', 's1'));
    await waitFor(() => expect(screen.queryByTestId('agent-space-shares-row-s1')).toBeNull());
  });

  it('adds a share for the chosen Space', async () => {
    h.addAgentSpaceShare.mockResolvedValue([{ spaceId: 's2', permissions: ['read'] }]);
    renderSection();
    fireEvent.click(screen.getByTestId('agent-space-shares-select'));
    fireEvent.click(await screen.findByTestId('agent-space-shares-option-s2'));
    fireEvent.click(screen.getByTestId('agent-space-shares-add-btn'));
    await waitFor(() => expect(h.addAgentSpaceShare).toHaveBeenCalledWith('agent-1', 's2'));
    expect(await screen.findByTestId('agent-space-shares-row-s2')).toBeTruthy();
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

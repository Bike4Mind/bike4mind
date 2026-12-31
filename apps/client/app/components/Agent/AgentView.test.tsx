import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';
import type { IAgent } from '@bike4mind/common';

const h = vi.hoisted(() => ({ currentUser: { id: 'owner-1', currentCredits: 0 } as { id: string } | null }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: h.currentUser, setCurrentUser: vi.fn() }),
}));
vi.mock('@client/app/hooks/data/projects', () => ({ useGetProject: () => ({ data: undefined, isLoading: false }) }));
vi.mock('@client/app/hooks/data/teamPlanSettings', () => ({ useLowCreditsThreshold: () => 0 }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock('../DeepAgentConsole/MissionsSection', () => ({ default: () => <div data-testid="missions-section" /> }));
vi.mock('./AgentAvatar', () => ({ AgentAvatar: () => null }));
vi.mock('./AgentCreditManagement', () => ({ default: () => null }));

import AgentView from './AgentView';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderView = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AgentView
        agent={
          { id: 'agent-1', name: 'Alpha', userId: 'owner-1', triggerWords: [], personality: {} } as unknown as IAgent
        }
        title="Alpha"
      />
    </CssVarsProvider>
  );

describe('AgentView - missions', () => {
  it('shows the missions section to the agent owner', () => {
    h.currentUser = { id: 'owner-1' };
    renderView();
    expect(screen.getByTestId('missions-section')).toBeInTheDocument();
  });

  it('hides the missions section from a viewer who reaches the agent by a share', () => {
    h.currentUser = { id: 'member-2' };
    renderView();
    expect(screen.queryByTestId('missions-section')).toBeNull();
  });
});

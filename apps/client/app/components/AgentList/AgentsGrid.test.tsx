import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ListedAgent } from '@client/app/utils/agentsAPICalls';

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { id: 'me' } }) }));
vi.mock('@client/app/hooks/data/teamPlanSettings', () => ({ useLowCreditsThreshold: () => 100 }));
vi.mock('@client/app/components/Agent/AgentAvatar', () => ({ AgentAvatar: () => null }));
vi.mock('./AgentQuickActions', () => ({ default: () => null }));

import AgentsGrid from './AgentsGrid';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderGrid = (agent: Partial<ListedAgent>) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AgentsGrid
        agents={[{ id: 'a1', name: 'Alpha', ...agent } as ListedAgent]}
        currentUserCredits={500}
        onAgentDelete={vi.fn()}
      />
    </CssVarsProvider>
  );

describe('AgentsGrid credit balance', () => {
  it("shows it on the caller's own agent", () => {
    renderGrid({ userId: 'me' });
    expect(screen.getByText('Account credits')).toBeInTheDocument();
  });

  // The viewer payload has neither the owner id nor the balance.
  it("omits it on someone else's agent", () => {
    renderGrid({ useOwnCredits: true });
    expect(screen.queryByText('Agent credits')).toBeNull();
    expect(screen.queryByText('Account credits')).toBeNull();
  });
});

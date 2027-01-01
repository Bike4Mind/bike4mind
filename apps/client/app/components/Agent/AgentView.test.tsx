import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';
import { AxiosError } from 'axios';
import type { IAgent } from '@bike4mind/common';

const h = vi.hoisted(() => ({
  currentUser: { id: 'owner-1', currentCredits: 0 } as { id: string } | null,
  roster: { error: null } as { error: unknown },
}));
vi.mock('@client/app/hooks/data/deepAgents', () => ({ useAgentMissions: () => h.roster }));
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
const renderView = (extra: Record<string, unknown> = {}) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AgentView
        agent={
          {
            id: 'agent-1',
            name: 'Alpha',
            userId: 'owner-1',
            triggerWords: [],
            personality: {},
            ...extra,
          } as unknown as IAgent
        }
        title="Alpha"
      />
    </CssVarsProvider>
  );

const refusal = (status: number) =>
  new AxiosError('refused', 'ERR_BAD_REQUEST', undefined, undefined, { status } as never);

beforeEach(() => {
  h.currentUser = { id: 'owner-1' };
  h.roster = { error: null };
});

describe('AgentView - missions', () => {
  it('shows the missions section to the agent owner', () => {
    renderView();
    expect(screen.getByTestId('missions-section')).toBeInTheDocument();
  });

  it('keeps the section for the owner even if the roster request is refused', () => {
    h.roster = { error: refusal(403) };
    renderView();
    expect(screen.getByTestId('missions-section')).toBeInTheDocument();
  });

  it.each([403, 404])('hides the section from a viewer whose roster request returns %i', status => {
    h.currentUser = { id: 'member-2' };
    h.roster = { error: refusal(status) };
    renderView();
    expect(screen.queryByTestId('missions-section')).toBeNull();
    expect(screen.queryByText('Missions')).toBeNull();
  });

  it('shows the section to a non-owner whose roster request succeeds', () => {
    h.currentUser = { id: 'member-2' };
    renderView();
    expect(screen.getByTestId('missions-section')).toBeInTheDocument();
  });

  it('shows the section to a non-owner when the roster request fails with a 500', () => {
    h.currentUser = { id: 'member-2' };
    h.roster = { error: refusal(500) };
    renderView();
    expect(screen.getByTestId('missions-section')).toBeInTheDocument();
  });
});

describe('AgentView - credit settings', () => {
  it('shows the credit settings button to the owner', () => {
    renderView();
    expect(screen.getByTestId('agent-view-credit-settings-btn')).toBeInTheDocument();
  });

  it('hides the credit settings button from a non-owner', () => {
    h.currentUser = { id: 'member-2' };
    renderView();
    expect(screen.queryByTestId('agent-view-credit-settings-btn')).toBeNull();
  });
});

describe('AgentView - a viewer who does not own the agent', () => {
  it('shows no credit balance, and says it is shared and view only', () => {
    h.currentUser = { id: 'member-2' };
    renderView();
    expect(screen.queryByText('My credits')).toBeNull();
    expect(screen.getByTestId('agent-view-shared-note')).toHaveTextContent('Shared with you. View only.');
  });

  it('names the Space when the payload has it', () => {
    h.currentUser = { id: 'member-2' };
    renderView({ sharedViaSpace: { id: 'sp1', name: 'Research' } });
    expect(screen.getByTestId('agent-view-shared-note')).toHaveTextContent('Shared via Research. View only.');
  });

  it('shows the owner the balance and no shared note', () => {
    renderView();
    expect(screen.getByText('My credits')).toBeInTheDocument();
    expect(screen.queryByTestId('agent-view-shared-note')).toBeNull();
  });
});

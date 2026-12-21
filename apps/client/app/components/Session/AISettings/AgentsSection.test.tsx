import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IAgent } from '@bike4mind/common';
import AgentsSection from './AgentsSection';

const appTheme = extendTheme({ ...getThemeConfig() });

const mockSetWorkBenchAgents = vi.fn();
let agents: IAgent[] = [];
let workBenchAgents: IAgent[] = [];

const makeAgent = (id: string, name: string): IAgent =>
  ({ id, name, triggerWords: [`@${name}`], visual: {} }) as unknown as IAgent;

vi.mock('@client/app/hooks/data/agents', () => ({
  useGetAgents: () => ({ data: agents }),
  useGetSessionAgents: () => ({ data: [] }),
}));
vi.mock('@client/app/hooks/data/agentProactiveMessaging', () => ({
  useGetSessionAgentConfigs: () => ({ data: [] }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({ useGetSettingsValue: () => false }));
vi.mock('@client/app/hooks/useFeatureEnabled', () => ({
  useFeatureEnabled: () => ({ isFeatureEnabled: () => true }),
}));
// No active session: the section toggles the local workbench list, so no API call is needed.
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({
    currentSessionId: null,
    workBenchAgents,
    setWorkBenchAgents: mockSetWorkBenchAgents,
  }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: vi.fn(), delete: vi.fn() } }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock('@client/app/components/help/ContextHelpButton', () => ({ default: () => null }));
vi.mock('@client/app/components/organizations/OrganizationLibraryPicker', () => ({ default: () => null }));
vi.mock('./AgentProactiveMessagingModal', () => ({ default: () => null }));

const renderSection = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <AgentsSection />
    </CssVarsProvider>
  );

describe('AgentsSection attach switches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    agents = [makeAgent('a1', 'Research helper'), makeAgent('a2', 'Code reviewer')];
    workBenchAgents = [];
  });

  it('names each switch after its agent', () => {
    renderSection();

    expect(screen.getByRole('switch', { name: 'Attach Research helper to this chat' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Attach Code reviewer to this chat' })).toBeTruthy();
    expect(screen.getAllByRole('switch')).toHaveLength(2);
  });

  it('attaches the agent the named switch belongs to', () => {
    renderSection();

    fireEvent.click(screen.getByRole('switch', { name: 'Attach Code reviewer to this chat' }));

    expect(mockSetWorkBenchAgents).toHaveBeenCalledWith([agents[1]]);
  });

  it('keeps the name on an attached agent and detaches it on click', () => {
    workBenchAgents = [agents[0]];
    renderSection();

    const toggle = screen.getByRole('switch', { name: 'Attach Research helper to this chat' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);
    expect(mockSetWorkBenchAgents).toHaveBeenCalledWith([]);
  });
});

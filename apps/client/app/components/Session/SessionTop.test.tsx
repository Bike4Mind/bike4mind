import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import SessionTop from './SessionTop';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';

const { toggleState, sessionsState } = vi.hoisted(() => ({
  toggleState: { show: false },
  sessionsState: {
    currentSession: null as { id: string; retentionMode?: string } | null,
    currentSessionId: null as string | null,
  },
}));

vi.mock('@client/app/components/datalake/DataLakeToggle', () => ({
  default: () => (toggleState.show ? <div data-testid="datalake-mode-toggle" style={{ height: 32 }} /> : null),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => sessionsState,
}));
vi.mock('@client/app/hooks/data/projects', () => ({ useGetProject: () => ({ data: undefined }) }));
vi.mock('@client/app/hooks/data/sessions', () => ({ useGetSession: () => ({ data: undefined }) }));
vi.mock('@client/app/contexts/NotebookSearchContext', () => ({
  useNotebookSearch: () => ({ setSearch: vi.fn(), showPinnedOnly: false, setShowPinnedOnly: vi.fn() }),
}));
vi.mock('@tanstack/react-router', () => ({ useSearch: () => ({}) }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ getQueryData: vi.fn() }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('@client/app/utils/sessionMarkdownExport', () => ({ convertSessionToMarkdown: () => '' }));
vi.mock('./SessionOwnerBadge', () => ({ default: () => null }));
vi.mock('./AgentExecution/BackgroundAgentBadge', () => ({ default: () => null }));
vi.mock('./SessionHandoff', () => ({ SessionHandoffButton: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <SessionTop />
    </CssVarsProvider>
  );

describe('SessionTop row height', () => {
  beforeEach(() => {
    toggleState.show = false;
  });

  // The new-chat splash sits right under this row, so any change in the row's height moves it.
  it('reserves 32px on a new chat while the Data Lakes pill is not rendered', () => {
    wrap();
    expect(screen.queryByTestId('datalake-mode-toggle')).not.toBeInTheDocument();
    expect(getComputedStyle(screen.getByTestId('session-top-row')).minHeight).toBe('32px');
  });

  it('keeps the same reserve once the pill is rendered', () => {
    toggleState.show = true;
    wrap();
    expect(screen.getByTestId('datalake-mode-toggle')).toBeInTheDocument();
    expect(getComputedStyle(screen.getByTestId('session-top-row')).minHeight).toBe('32px');
  });
});

describe('SessionTop temporary chat marker', () => {
  beforeEach(() => {
    sessionsState.currentSession = null;
    sessionsState.currentSessionId = null;
    useTemporaryChat.getState().reset();
  });

  it('marks an open temporary chat and not a standard one', () => {
    sessionsState.currentSessionId = 's1';
    sessionsState.currentSession = { id: 's1', retentionMode: 'temporary' };
    const { unmount } = wrap();
    expect(screen.getByTestId('temporary-chat-marker')).toBeInTheDocument();
    unmount();
    sessionsState.currentSession = { id: 's1' };
    wrap();
    expect(screen.queryByTestId('temporary-chat-marker')).not.toBeInTheDocument();
  });

  it('marks a new chat only while the switch is on', () => {
    const { unmount } = wrap();
    expect(screen.queryByTestId('temporary-chat-marker')).not.toBeInTheDocument();
    unmount();
    useTemporaryChat.getState().setEnabled(true);
    wrap();
    expect(screen.getByTestId('temporary-chat-marker')).toBeInTheDocument();
  });
});

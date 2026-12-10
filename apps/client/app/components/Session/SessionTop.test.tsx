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
vi.mock('@tanstack/react-router', () => ({
  useSearch: () => ({}),
  useLocation: () => ({ pathname: sessionsState.currentSessionId ? '/notebooks/s1' : '/new', search: {} }),
}));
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

  // SessionContainer hides this row below 600px, so the marker lives in TemporaryChatMarker instead.
  it('never renders the marker itself', () => {
    sessionsState.currentSessionId = 's1';
    sessionsState.currentSession = { id: 's1', retentionMode: 'temporary' };
    const { unmount } = wrap();
    expect(screen.queryByTestId('temporary-chat-marker')).not.toBeInTheDocument();
    unmount();
    sessionsState.currentSessionId = null;
    sessionsState.currentSession = null;
    useTemporaryChat.getState().setEnabled(true);
    wrap();
    expect(screen.queryByTestId('temporary-chat-marker')).not.toBeInTheDocument();
  });
});

describe('SessionTop temporary chat button', () => {
  beforeEach(() => {
    sessionsState.currentSession = null;
    sessionsState.currentSessionId = null;
  });

  it('sits in the row on a new chat, opposite the Data Lakes pill', () => {
    wrap();
    expect(screen.getByTestId('temporary-chat-toggle-btn')).toBeInTheDocument();
  });

  // The choice is read once, by the send that creates the session, so an existing chat has no button.
  it('is not offered once the chat exists', () => {
    sessionsState.currentSessionId = 's1';
    sessionsState.currentSession = { id: 's1' };
    wrap();
    expect(screen.queryByTestId('temporary-chat-toggle-btn')).not.toBeInTheDocument();
  });
});

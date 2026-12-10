import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { ADMIN_ASSISTANT_SURFACE } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import TemporaryChatMarker from './TemporaryChatMarker';
import { TEMPORARY_CHAT_INTRO_TEXT } from './TemporaryChatIntro';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';
import { useTemporaryChatPillAnchor } from '@client/app/stores/useTemporaryChatPillAnchor';

const { sessionsState } = vi.hoisted(() => ({
  sessionsState: {
    currentSession: null as { id: string; retentionMode?: string; surface?: string } | null,
    currentSessionId: null as string | null,
  },
}));

vi.mock('@client/app/contexts/SessionsContext', () => ({ useSessions: () => sessionsState }));

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = (props: React.ComponentProps<typeof TemporaryChatMarker> = {}) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <TemporaryChatMarker {...props} />
    </CssVarsProvider>
  );

const openTemporaryChat = (extra: { surface?: string } = {}) => {
  sessionsState.currentSessionId = 's1';
  sessionsState.currentSession = { id: 's1', retentionMode: 'temporary', ...extra };
};

describe('TemporaryChatMarker', () => {
  beforeEach(() => {
    sessionsState.currentSession = null;
    sessionsState.currentSessionId = null;
    useTemporaryChat.getState().reset();
    useTemporaryChatPillAnchor.setState({ anchor: null });
  });

  it('marks an open temporary chat and not a standard one', () => {
    openTemporaryChat();
    const { unmount } = wrap();
    expect(screen.getByTestId('temporary-chat-pill')).toHaveTextContent('Temporary chat');
    unmount();
    sessionsState.currentSession = { id: 's1' };
    wrap();
    expect(screen.queryByTestId('temporary-chat-pill')).not.toBeInTheDocument();
  });

  // The admin assistant's chats are temporary too but keep their own retention, so the explanation
  // ("deleted as soon as you close it") would be wrong there.
  it('leaves out the admin assistant chat', () => {
    openTemporaryChat({ surface: ADMIN_ASSISTANT_SURFACE });
    wrap();
    expect(screen.queryByTestId('temporary-chat-pill')).not.toBeInTheDocument();
  });

  it('gives the full explanation in a tooltip', async () => {
    openTemporaryChat();
    wrap();
    fireEvent.mouseOver(screen.getByTestId('temporary-chat-pill'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent(TEMPORARY_CHAT_INTRO_TEXT);
  });

  it('shrinks to a named clock icon for the phone header', () => {
    openTemporaryChat();
    wrap({ variant: 'icon' });
    const pill = screen.getByTestId('temporary-chat-pill');
    expect(pill).toHaveAccessibleName('Temporary chat');
    expect(pill).not.toHaveTextContent('Temporary chat');
  });

  // On /new the splash explains the choice (TemporaryChatIntro), so the pill stays out of the way.
  it('leaves a new chat to the splash even while the button is on', () => {
    useTemporaryChat.getState().setEnabled(true);
    wrap();
    expect(screen.queryByTestId('temporary-chat-pill')).not.toBeInTheDocument();
  });

  // ClientOutdatedBanner drops below the top bar's pill while this anchor is set.
  it('reports where the top bar pill sits, and clears it when the pill goes', () => {
    openTemporaryChat();
    const rect = { left: 600, width: 140, top: 18, bottom: 46, right: 740, height: 28, x: 600, y: 18 };
    const spy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ ...rect, toJSON: () => rect });
    try {
      const { unmount } = wrap({ reportAnchor: true });
      expect(useTemporaryChatPillAnchor.getState().anchor).toEqual({ centerX: 670, bottom: 46 });
      unmount();
      expect(useTemporaryChatPillAnchor.getState().anchor).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('reports nothing unless asked, so only the top bar pill moves the banner', () => {
    openTemporaryChat();
    wrap();
    expect(useTemporaryChatPillAnchor.getState().anchor).toBeNull();
  });
});

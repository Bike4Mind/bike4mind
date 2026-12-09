import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import TemporaryChatMarker from './TemporaryChatMarker';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';

const { sessionsState } = vi.hoisted(() => ({
  sessionsState: {
    currentSession: null as { id: string; retentionMode?: string } | null,
    currentSessionId: null as string | null,
  },
}));

vi.mock('@client/app/contexts/SessionsContext', () => ({ useSessions: () => sessionsState }));

const appTheme = extendTheme({ ...getThemeConfig() });
const wrap = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <TemporaryChatMarker />
    </CssVarsProvider>
  );

describe('TemporaryChatMarker', () => {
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

  // SessionContainer pulls in the whole session provider tree, so pin the placement from source:
  // the SessionTop wrapper Box is display:none below 600px, and the marker must sit after it.
  it('is placed in SessionContainer outside the xs-hidden SessionTop wrapper', () => {
    const source = readFileSync(resolve(__dirname, 'SessionContainer.tsx'), 'utf8');
    const wrapperStart = source.indexOf("xs: project ? 'block' : 'none'");
    const sessionTop = source.indexOf('<SessionTop ', wrapperStart);
    const wrapperEnd = source.indexOf('</Box>', sessionTop);
    // One each for the main, floating and docked chat layouts.
    const markers = [...source.matchAll(/<TemporaryChatMarker\b/g)].map(m => m.index ?? -1);

    expect(wrapperStart).toBeGreaterThan(-1);
    expect(sessionTop).toBeGreaterThan(wrapperStart);
    expect(markers).toHaveLength(3);
    for (const at of markers) expect(at < wrapperStart || at > wrapperEnd).toBe(true);
  });
});

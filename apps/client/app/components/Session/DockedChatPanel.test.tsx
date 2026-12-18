import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';
import useSessionLayout, { setSessionLayout } from '@client/app/hooks/useSessionLayout';
import DockedChatPanel from './DockedChatPanel';

// The control cluster reaches SessionsContext/react-query through useCopySessionMarkdown,
// which is irrelevant to the header's Hide chat wiring. The stub records its props.
const { controlsProps } = vi.hoisted(() => ({
  controlsProps: { last: undefined as Record<string, unknown> | undefined },
}));
// Reads the open session, which these panel tests do not provide; covered in TemporaryChatMarker.test.tsx.
vi.mock('./TemporaryChatMarker', () => ({ default: () => null }));

vi.mock('./ChatPanelControls', () => ({
  default: (props: Record<string, unknown>) => {
    controlsProps.last = props;
    return null;
  },
  chatHeaderToolButtonSx: {},
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('DockedChatPanel', () => {
  beforeEach(() => {
    controlsProps.last = undefined;
    setSessionLayout({ layout: 'dockRight', floatingChatMinimized: false });
  });

  it('hides to the AI Chat launcher instead of switching to the floating window', () => {
    render(
      <Wrapper>
        <DockedChatPanel>chat</DockedChatPanel>
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('docked-chat-close'));

    const state = useSessionLayout.getState();
    expect(state.floatingChatMinimized).toBe(true);
    expect(state.layout).toBe('floatingChat');
  });

  // Hiding is a round trip, not a move: the pill has to know where to put the panel back,
  // and 'floatingChat' on its own is a layout the chat was never in.
  it.each(['dockRight', 'dockBottom'] as const)('remembers %s as the dock to come back to', dock => {
    setSessionLayout({ layout: dock });
    render(
      <Wrapper>
        <DockedChatPanel>chat</DockedChatPanel>
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('docked-chat-close'));

    expect(useSessionLayout.getState().hiddenFromLayout).toBe(dock);
  });

  it('forgets the dock once the user picks a layout themselves', () => {
    render(
      <Wrapper>
        <DockedChatPanel>chat</DockedChatPanel>
      </Wrapper>
    );
    fireEvent.click(screen.getByTestId('docked-chat-close'));

    // What the layout menu does - a deliberate choice, which ends the hide episode.
    setSessionLayout({ layout: 'floatingChat' });

    expect(useSessionLayout.getState().hiddenFromLayout).toBeUndefined();
  });

  it('passes getCopyMarkdown through to the copy button', () => {
    const getCopyMarkdown = () => 'OVERLAY CHAT';
    render(
      <Wrapper>
        <DockedChatPanel getCopyMarkdown={getCopyMarkdown}>chat</DockedChatPanel>
      </Wrapper>
    );

    expect(controlsProps.last?.getCopyMarkdown).toBe(getCopyMarkdown);
  });
});

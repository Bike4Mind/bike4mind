import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes/themePrimitives';
import useSessionLayout, { setSessionLayout } from '@client/app/hooks/useSessionLayout';
import FloatingChatWindow from './FloatingChatWindow';

// The control cluster reaches SessionsContext/react-query through useCopySessionMarkdown,
// which is irrelevant to the close-button wiring under test. The stub only reports its props.
const { controlsProps } = vi.hoisted(() => ({
  controlsProps: { last: undefined as Record<string, unknown> | undefined },
}));
// Reads the open session, which these panel tests do not provide; covered in TemporaryChatMarker.test.tsx.
vi.mock('./TemporaryChatMarker', () => ({ default: () => null }));

vi.mock('./ChatPanelControls', () => ({
  default: (props: { dockable?: boolean }) => {
    controlsProps.last = props;
    return <div data-testid="chat-panel-controls-stub" data-dockable={String(props.dockable)} />;
  },
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('FloatingChatWindow', () => {
  beforeEach(() => {
    controlsProps.last = undefined;
    setSessionLayout({ layout: 'floatingChat', floatingChatMinimized: false });
  });

  it('dismisses the window instead of re-docking when the close button is clicked', () => {
    render(
      <Wrapper>
        <FloatingChatWindow>chat</FloatingChatWindow>
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('floating-chat-close'));

    expect(useSessionLayout.getState().layout).toBe('hide');
  });

  it('offers the dock layouts by default', () => {
    render(
      <Wrapper>
        <FloatingChatWindow>chat</FloatingChatWindow>
      </Wrapper>
    );

    expect(screen.getByTestId('chat-panel-controls-stub')).toHaveAttribute('data-dockable', 'true');
  });

  it('passes getCopyMarkdown through to the copy button', () => {
    const getCopyMarkdown = () => 'OVERLAY CHAT';
    render(
      <Wrapper>
        <FloatingChatWindow getCopyMarkdown={getCopyMarkdown}>chat</FloatingChatWindow>
      </Wrapper>
    );

    expect(controlsProps.last).toHaveProperty('getCopyMarkdown', getCopyMarkdown);
  });

  it('passes getCopyMarkdown through when the dock layouts are off', () => {
    const getCopyMarkdown = () => 'OVERLAY CHAT';
    render(
      <Wrapper>
        <FloatingChatWindow dockable={false} getCopyMarkdown={getCopyMarkdown}>
          chat
        </FloatingChatWindow>
      </Wrapper>
    );

    expect(controlsProps.last).toHaveProperty('getCopyMarkdown', getCopyMarkdown);
  });

  it('withholds the dock layouts when dockable is off', () => {
    render(
      <Wrapper>
        <FloatingChatWindow dockable={false}>chat</FloatingChatWindow>
      </Wrapper>
    );

    expect(screen.getByTestId('chat-panel-controls-stub')).toHaveAttribute('data-dockable', 'false');
  });

  it('collapses to the pill instead of hiding when closeToPill is set', () => {
    render(
      <Wrapper>
        <FloatingChatWindow closeToPill>chat</FloatingChatWindow>
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('floating-chat-close'));

    const state = useSessionLayout.getState();
    expect(state.layout).toBe('floatingChat');
    expect(state.floatingChatMinimized).toBe(true);
    expect(screen.getByTestId('floating-chat-minimized')).toBeTruthy();
  });

  // The other half of DockedChatPanel's "Hide chat": the pill is a waypoint back to the
  // dock, so expanding it must not strand the chat in a floating window.
  it.each(['dockRight', 'dockBottom'] as const)('expands back into the %s that hid the chat here', dock => {
    setSessionLayout({ layout: 'floatingChat', floatingChatMinimized: true, hiddenFromLayout: dock });
    render(
      <Wrapper>
        <FloatingChatWindow>chat</FloatingChatWindow>
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('floating-chat-minimized'));

    const state = useSessionLayout.getState();
    expect(state.layout).toBe(dock);
    expect(state.floatingChatMinimized).toBe(false);
    expect(state.hiddenFromLayout).toBeUndefined();
  });

  it('stays floating when the pill was minimized rather than hidden from a dock', () => {
    setSessionLayout({ layout: 'floatingChat', floatingChatMinimized: true, hiddenFromLayout: undefined });
    render(
      <Wrapper>
        <FloatingChatWindow>chat</FloatingChatWindow>
      </Wrapper>
    );

    fireEvent.click(screen.getByTestId('floating-chat-minimized'));

    const state = useSessionLayout.getState();
    expect(state.layout).toBe('floatingChat');
    expect(state.floatingChatMinimized).toBe(false);
  });

  describe('resize limits', () => {
    afterEach(() => {
      document.documentElement.style.fontSize = '';
    });

    // Drags the given handle far enough to hit the minimum, and reports where it stopped.
    const shrinkPast = (handle: 'right' | 'bottom') => {
      setSessionLayout({ floatingChatSize: { width: 450, height: 600 } });
      const { unmount } = render(
        <Wrapper>
          <FloatingChatWindow>chat</FloatingChatWindow>
        </Wrapper>
      );
      fireEvent.pointerDown(screen.getByTestId(`resize-handle-${handle}`), { clientX: 0, clientY: 0 });
      fireEvent.pointerMove(window, { clientX: -2000, clientY: -2000 });
      fireEvent.pointerUp(window);
      unmount();
      return useSessionLayout.getState().floatingChatSize;
    };

    it.each([
      ['', 320, 400],
      ['24px', 480, 600],
    ])('stops at the minimum for its text size (root %s)', (rootFontSize, width, height) => {
      document.documentElement.style.fontSize = rootFontSize;
      expect(shrinkPast('right').width).toBe(width);
      expect(shrinkPast('bottom').height).toBe(height);
    });
  });
});

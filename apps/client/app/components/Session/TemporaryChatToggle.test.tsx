import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';
import useDataLakeMode from '@client/app/hooks/useDataLakeMode';
import { useTemporaryChatLifecycle } from '@client/app/hooks/useTemporaryChatLifecycle';
import TemporaryChatToggle from './TemporaryChatToggle';

let mockLocation: { pathname: string; search: Record<string, unknown> } = { pathname: '/new', search: {} };
vi.mock('@tanstack/react-router', () => ({ useLocation: () => mockLocation }));

const appTheme = extendTheme({ ...getThemeConfig() });

// The toggle as the app mounts it: the lifecycle lives in NotebookLayout, beside whichever header shows the button.
const Harness: React.FC = () => {
  useTemporaryChatLifecycle();
  return <TemporaryChatToggle />;
};
const ui = () => (
  <CssVarsProvider theme={appTheme}>
    <Harness />
  </CssVarsProvider>
);
const button = () => screen.queryByTestId('temporary-chat-toggle-btn');

describe('TemporaryChatToggle', () => {
  beforeEach(() => {
    mockLocation = { pathname: '/new', search: {} };
    useTemporaryChat.setState({ enabled: false, restored: false });
    useDataLakeMode.setState({ enabled: false });
  });

  it('turns the temporary choice on and off from /new, saying which it is', () => {
    render(ui());
    expect(button()).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(button()!);
    expect(useTemporaryChat.getState().enabled).toBe(true);
    expect(button()).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(button()!);
    expect(useTemporaryChat.getState().enabled).toBe(false);
  });

  it('is absent off /new and inside a project', () => {
    mockLocation = { pathname: '/notebooks/abc', search: {} };
    const { unmount } = render(ui());
    expect(button()).toBeNull();
    unmount();

    mockLocation = { pathname: '/new', search: { projectId: 'p1' } };
    render(ui());
    expect(button()).toBeNull();
  });

  it('hides and resets when Data Lake mode turns on, since that send creates an ordinary notebook', () => {
    render(ui());
    act(() => useTemporaryChat.getState().setEnabled(true));
    act(() => useDataLakeMode.setState({ enabled: true }));
    expect(button()).toBeNull();
    expect(useTemporaryChat.getState().enabled).toBe(false);
  });

  it('resets when the user leaves /new, so the next new chat starts as an ordinary notebook', () => {
    const { rerender } = render(ui());
    act(() => useTemporaryChat.getState().setEnabled(true));
    mockLocation = { pathname: '/projects', search: {} };
    rerender(ui());
    expect(useTemporaryChat.getState().enabled).toBe(false);

    mockLocation = { pathname: '/new', search: {} };
    rerender(ui());
    expect(button()).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps a choice restored by a failed creating send when it returns to /new', () => {
    mockLocation = { pathname: '/notebooks/tmp', search: {} };
    const { rerender } = render(ui());
    act(() => useTemporaryChat.getState().restore());
    mockLocation = { pathname: '/new', search: {} };
    rerender(ui());
    expect(useTemporaryChat.getState()).toMatchObject({ enabled: true, restored: false });
    expect(button()).toHaveAttribute('aria-pressed', 'true');
  });

  it('resets when the layout that owns the lifecycle unmounts', () => {
    const { unmount } = render(ui());
    act(() => useTemporaryChat.getState().setEnabled(true));
    unmount();
    expect(useTemporaryChat.getState().enabled).toBe(false);
  });
});

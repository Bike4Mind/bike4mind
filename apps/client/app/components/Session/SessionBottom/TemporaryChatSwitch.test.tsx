import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useTemporaryChat } from '@client/app/stores/useTemporaryChat';
import useDataLakeMode from '@client/app/hooks/useDataLakeMode';
import TemporaryChatSwitch from './TemporaryChatSwitch';

let mockLocation: { pathname: string; search: Record<string, unknown> } = { pathname: '/new', search: {} };
vi.mock('@tanstack/react-router', () => ({ useLocation: () => mockLocation }));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderSwitch = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <TemporaryChatSwitch />
    </CssVarsProvider>
  );

describe('TemporaryChatSwitch', () => {
  beforeEach(() => {
    mockLocation = { pathname: '/new', search: {} };
    useTemporaryChat.setState({ enabled: false, restored: false });
    useDataLakeMode.setState({ enabled: false });
  });

  it('turns the temporary choice on from /new', () => {
    renderSwitch();
    fireEvent.click(screen.getByTestId('temporary-chat-switch'));
    expect(useTemporaryChat.getState().enabled).toBe(true);
  });

  it('is absent off /new and inside a project', () => {
    mockLocation = { pathname: '/notebooks/abc', search: {} };
    const { unmount } = renderSwitch();
    expect(screen.queryByTestId('temporary-chat-switch')).toBeNull();
    unmount();
    mockLocation = { pathname: '/new', search: { projectId: 'p1' } };
    renderSwitch();
    expect(screen.queryByTestId('temporary-chat-switch')).toBeNull();
  });

  it('hides and resets when Data Lake mode turns on, since that send creates an ordinary notebook', () => {
    renderSwitch();
    act(() => useTemporaryChat.getState().setEnabled(true));
    act(() => useDataLakeMode.setState({ enabled: true }));
    expect(screen.queryByTestId('temporary-chat-switch')).toBeNull();
    expect(useTemporaryChat.getState().enabled).toBe(false);
  });

  it('resets when the user leaves /new', () => {
    const { rerender } = renderSwitch();
    act(() => useTemporaryChat.getState().setEnabled(true));
    mockLocation = { pathname: '/notebooks/abc', search: {} };
    rerender(
      <CssVarsProvider theme={appTheme}>
        <TemporaryChatSwitch />
      </CssVarsProvider>
    );
    expect(useTemporaryChat.getState().enabled).toBe(false);
  });

  it('starts off on a fresh visit but keeps a choice restored by a failed send', () => {
    useTemporaryChat.setState({ enabled: true, restored: false });
    const { unmount } = renderSwitch();
    expect(useTemporaryChat.getState().enabled).toBe(false);
    unmount();
    act(() => useTemporaryChat.getState().restore());
    renderSwitch();
    expect(useTemporaryChat.getState()).toMatchObject({ enabled: true, restored: false });
    expect(screen.getByTestId('temporary-chat-switch')).toBeChecked();
  });
});

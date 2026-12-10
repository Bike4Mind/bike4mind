import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import ChatSettingsMenu from './ChatSettingsMenu';

const appTheme = extendTheme({ ...getThemeConfig() });

const Harness = ({ onCopyMarkdown = vi.fn() }: { onCopyMarkdown?: () => void }) => {
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [fullWidth, setFullWidth] = useState(false);
  return (
    <CssVarsProvider theme={appTheme}>
      <ChatSettingsMenu
        onCopyMarkdown={onCopyMarkdown}
        showPinnedOnly={pinnedOnly}
        onShowPinnedOnlyChange={setPinnedOnly}
        fullWidth={fullWidth}
        onFullWidthChange={setFullWidth}
      />
      <button type="button">outside</button>
    </CssVarsProvider>
  );
};

const openMenu = () => fireEvent.click(screen.getByTestId('chat-settings-btn'));

describe('ChatSettingsMenu', () => {
  it('opens from the gear and closes on a click outside or Escape', () => {
    render(<Harness />);
    expect(screen.queryByTestId('chat-settings-menu')).toBeNull();

    openMenu();
    expect(screen.getByTestId('chat-settings-menu')).toBeInTheDocument();
    expect(screen.getByTestId('chat-settings-btn')).toHaveAttribute('aria-expanded', 'true');

    fireEvent.mouseDown(screen.getByText('outside'));
    expect(screen.queryByTestId('chat-settings-menu')).toBeNull();

    openMenu();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('chat-settings-menu')).toBeNull();
    expect(screen.getByTestId('chat-settings-btn')).toHaveFocus();
  });

  it('copies the chat and closes', () => {
    const onCopyMarkdown = vi.fn();
    render(<Harness onCopyMarkdown={onCopyMarkdown} />);
    openMenu();
    fireEvent.click(screen.getByTestId('chat-settings-copy-markdown-btn'));
    expect(onCopyMarkdown).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('chat-settings-menu')).toBeNull();
  });

  // Fixed labels: the switch, not the wording, says whether the setting is on.
  it.each([
    ['chat-settings-pinned-only', 'Show only pinned replies'],
    ['chat-settings-full-width', 'Expand chat width'],
  ])('flips %s from its switch or its row and stays open', (testId, label) => {
    render(<Harness />);
    openMenu();
    const toggle = screen.getByRole('switch', { name: label });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);
    expect(screen.getByRole('switch', { name: label })).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(screen.getByTestId(`${testId}-btn`));
    expect(screen.getByRole('switch', { name: label })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId(`${testId}-btn`)).toHaveTextContent(label);
    expect(screen.getByTestId('chat-settings-menu')).toBeInTheDocument();
  });
});

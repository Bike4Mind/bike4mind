import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { useNotebookSearch } from '@client/app/contexts/NotebookSearchContext';
import ChatSettingsMenu from './ChatSettingsMenu';

const h = vi.hoisted(() => ({ copyMarkdown: vi.fn(), updatePreferences: vi.fn() }));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: { textSize: 100 }, updatePreferences: h.updatePreferences }),
}));
vi.mock('./useCopySessionMarkdown', () => ({
  useCopySessionMarkdown: () => ({ copyMarkdown: h.copyMarkdown, copied: false }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const Harness = ({ compact = false }: { compact?: boolean }) => {
  const [fullWidth, setFullWidth] = useState(false);
  return (
    <CssVarsProvider theme={appTheme}>
      {compact ? (
        <ChatSettingsMenu compact />
      ) : (
        <ChatSettingsMenu fullWidth={fullWidth} onFullWidthChange={setFullWidth} />
      )}
      <button type="button">outside</button>
    </CssVarsProvider>
  );
};

const openMenu = () => fireEvent.click(screen.getByTestId('chat-settings-btn'));

describe('ChatSettingsMenu', () => {
  beforeEach(() => {
    h.copyMarkdown.mockReset();
    h.updatePreferences.mockReset();
    useNotebookSearch.setState({ showPinnedOnly: false });
  });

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
    render(<Harness />);
    openMenu();
    fireEvent.click(screen.getByTestId('chat-settings-copy-markdown-btn'));
    expect(h.copyMarkdown).toHaveBeenCalledTimes(1);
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

  it('lists copy, width, pinned only, then text size', () => {
    render(<Harness />);
    openMenu();
    const rows = screen.getAllByRole('listitem').map(row => row.textContent);
    expect(rows).toEqual([
      'Copy chat as Markdown',
      'Expand chat width',
      'Show only pinned replies',
      'Text sizeApplies to the whole app100%',
    ]);
  });

  it.each([false, true])('changes the account text size and stays open (phone: %s)', async compact => {
    render(<Harness compact={compact} />);
    openMenu();
    fireEvent.click(await screen.findByRole('button', { name: 'Larger text' }));
    expect(h.updatePreferences).toHaveBeenCalledWith({ textSize: 110 });
    expect(screen.getByTestId('chat-settings-text-size')).toBeInTheDocument();
  });

  it('drives the pinned-only filter the transcript reads', () => {
    render(<Harness />);
    openMenu();
    fireEvent.click(screen.getByRole('switch', { name: 'Show only pinned replies' }));
    expect(useNotebookSearch.getState().showPinnedOnly).toBe(true);
    expect(screen.getByTestId('chat-settings-btn')).toHaveAttribute(
      'aria-label',
      'Chat settings: showing only pinned replies'
    );
  });

  // On a phone the width row is left out and the menu opens as a bottom sheet, like the + menu.
  it('opens a sheet without the width row on a phone', async () => {
    render(<Harness compact />);
    openMenu();
    expect(await screen.findByTestId('chat-settings-sheet')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-settings-menu')).toBeNull();
    expect(await screen.findByRole('switch', { name: 'Show only pinned replies' })).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Expand chat width' })).toBeNull();
    expect(screen.getByTestId('chat-settings-copy-markdown-btn')).toBeInTheDocument();
  });
});

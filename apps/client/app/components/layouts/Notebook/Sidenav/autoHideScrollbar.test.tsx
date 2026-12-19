import { act, fireEvent, render, screen } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SCROLLBAR_HIDE_DELAY_MS, useAutoHideScrollbar } from './autoHideScrollbar';

const Shell = ({ portaled = false }: { portaled?: boolean }) => {
  const { ref, onScrollCapture } = useAutoHideScrollbar<HTMLDivElement>();
  return (
    <div data-testid="sidenav-scroll-shell" ref={ref} onScrollCapture={onScrollCapture}>
      <div data-testid="sidenav-scroll-list" />
      {portaled && createPortal(<div data-testid="outside" />, document.body)}
    </div>
  );
};

describe('useAutoHideScrollbar', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('marks the shell while an inner list scrolls and clears it after the delay', () => {
    render(<Shell />);
    const shell = screen.getByTestId('sidenav-scroll-shell');
    expect(shell.hasAttribute('data-scrolling')).toBe(false);

    fireEvent.scroll(screen.getByTestId('sidenav-scroll-list'));
    expect(shell.hasAttribute('data-scrolling')).toBe(true);

    act(() => vi.advanceTimersByTime(SCROLLBAR_HIDE_DELAY_MS));
    expect(shell.hasAttribute('data-scrolling')).toBe(false);
  });

  it('keeps the mark while scroll events keep coming', () => {
    render(<Shell />);
    const shell = screen.getByTestId('sidenav-scroll-shell');
    const list = screen.getByTestId('sidenav-scroll-list');

    fireEvent.scroll(list);
    act(() => vi.advanceTimersByTime(SCROLLBAR_HIDE_DELAY_MS - 100));
    fireEvent.scroll(list);
    act(() => vi.advanceTimersByTime(SCROLLBAR_HIDE_DELAY_MS - 100));
    expect(shell.hasAttribute('data-scrolling')).toBe(true);

    act(() => vi.advanceTimersByTime(100));
    expect(shell.hasAttribute('data-scrolling')).toBe(false);
  });

  it('ignores scrolls from outside the shell, such as a portaled panel', () => {
    render(<Shell portaled />);
    fireEvent.scroll(screen.getByTestId('outside'));
    expect(screen.getByTestId('sidenav-scroll-shell').hasAttribute('data-scrolling')).toBe(false);
  });

  it('drops its timer on unmount', () => {
    const { unmount } = render(<Shell />);
    fireEvent.scroll(screen.getByTestId('sidenav-scroll-list'));
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

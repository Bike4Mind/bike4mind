// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ArtifactListItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@tanstack/react-router', async () => {
  const ReactModule = await import('react');
  return {
    Link: ReactModule.forwardRef<HTMLAnchorElement, { to: string } & Record<string, unknown>>(
      ({ to, ...rest }, ref) => <a ref={ref} href={to} {...rest} />
    ),
  };
});

import { ArtifactLibraryTable } from './ArtifactLibraryTable';
import { placePeekCard } from './ArtifactPeekCard';
import type { ArtifactActions } from './useArtifactActions';

const appTheme = extendTheme({ ...getThemeConfig() });

const row = (index: number, live: boolean): ArtifactListItem =>
  ({
    rowKind: 'artifact',
    id: `artifact_html_item-${index}_1700000000000_${index}`,
    type: 'html',
    title: `Artifact ${index}`,
    version: 1,
    updatedAt: '2026-11-01T12:00:00.000Z',
    live: live
      ? {
          publicId: `pub-${index}`,
          url: `/p/u/user-1/page-${index}`,
          visibility: 'public',
          gateKind: null,
          access: 'public',
          viewCount: 12,
          viewsLast7Days: [0, 0, 0, 0, 0, 0, 0],
          lastViewedAt: null,
          thumbnailUrl: null,
          publishedAt: null,
          liveCount: 1,
        }
      : null,
    sourceExists: null,
    sourceName: null,
  }) as unknown as ArtifactListItem;

const ROWS = [row(1, true), row(2, false), row(3, true)];

const renderTable = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ArtifactLibraryTable artifacts={ROWS} actions={{} as unknown as ArtifactActions} />
    </CssVarsProvider>
  );

const thumb = (index: number) => screen.getByTestId(`artifact-library-thumb-${ROWS[index].id}`);
const titleLink = (index: number) =>
  screen.getByTestId(`artifact-library-row-${ROWS[index].id}`).querySelector<HTMLElement>('[data-row-link]')!;
const peekCard = () => screen.queryByTestId('artifact-library-peek');

const setReducedMotion = (reduce: boolean) => {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: reduce && query.includes('reduce'),
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      // Joy's color-scheme hook still uses the legacy listener API.
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }))
  );
};

describe('ArtifactLibraryTable thumbnail peek', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setReducedMotion(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens after a 250ms hover, zooming, and closes when the mouse leaves', () => {
    renderTable();
    fireEvent.mouseEnter(thumb(0));
    act(() => vi.advanceTimersByTime(249));
    expect(peekCard()).toBeNull();

    act(() => vi.advanceTimersByTime(1));
    const card = peekCard()!;
    expect(card).toHaveAttribute('aria-hidden', 'true');
    expect(card).toHaveAttribute('data-motion', 'zoom');
    expect(card).toHaveTextContent('Artifact 1');
    expect(card).toHaveTextContent('/p/u/\u2026/page-1');
    expect(card).toHaveTextContent('Space');
    expect(thumb(0)).toHaveAttribute('data-peeking', 'true');

    fireEvent.mouseLeave(thumb(0));
    expect(peekCard()).toBeNull();
  });

  it('never opens for a hover shorter than 250ms', () => {
    renderTable();
    fireEvent.mouseEnter(thumb(0));
    act(() => vi.advanceTimersByTime(100));
    fireEvent.mouseLeave(thumb(0));
    act(() => vi.advanceTimersByTime(500));
    expect(peekCard()).toBeNull();
  });

  it('pins with Space on a focused row, without taking focus, and closes with Space or Escape', () => {
    renderTable();
    titleLink(0).focus();
    fireEvent.keyDown(titleLink(0), { key: ' ' });

    expect(peekCard()).toHaveAttribute('data-pinned', 'true');
    expect(titleLink(0)).toHaveFocus();
    fireEvent.mouseLeave(thumb(0));
    expect(peekCard()).not.toBeNull();

    fireEvent.keyDown(titleLink(0), { key: ' ' });
    expect(peekCard()).toBeNull();

    fireEvent.keyDown(titleLink(0), { key: ' ' });
    expect(peekCard()).not.toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(peekCard()).toBeNull();
  });

  it('moves focus with the arrow keys, and a pinned card follows', () => {
    renderTable();
    titleLink(0).focus();
    fireEvent.keyDown(titleLink(0), { key: 'ArrowDown' });
    expect(titleLink(1)).toHaveFocus();
    expect(peekCard()).toBeNull();

    fireEvent.keyDown(titleLink(1), { key: ' ' });
    expect(peekCard()).toHaveTextContent('Artifact 2');
    expect(peekCard()).toHaveTextContent('Not published');

    fireEvent.keyDown(titleLink(1), { key: 'ArrowDown' });
    expect(titleLink(2)).toHaveFocus();
    expect(peekCard()).toHaveTextContent('Artifact 3');
    expect(thumb(2)).toHaveAttribute('data-peeking', 'true');

    fireEvent.keyDown(titleLink(2), { key: 'ArrowUp' });
    expect(titleLink(1)).toHaveFocus();
    expect(peekCard()).toHaveTextContent('Artifact 2');
  });

  it('keeps only one card open at a time', () => {
    renderTable();
    fireEvent.mouseEnter(thumb(0));
    act(() => vi.advanceTimersByTime(250));
    fireEvent.mouseLeave(thumb(0));
    fireEvent.mouseEnter(thumb(2));
    act(() => vi.advanceTimersByTime(250));
    expect(screen.getAllByTestId('artifact-library-peek')).toHaveLength(1);
    expect(peekCard()).toHaveTextContent('Artifact 3');
  });

  it('only fades under reduced motion', () => {
    setReducedMotion(true);
    renderTable();
    fireEvent.mouseEnter(thumb(0));
    act(() => vi.advanceTimersByTime(250));

    const card = peekCard()!;
    expect(card).toHaveAttribute('data-motion', 'fade');
    expect(getComputedStyle(card).transform).toBe('none');
    expect(getComputedStyle(card).transition).toBe('opacity 150ms');
  });
});

describe('placePeekCard', () => {
  const rect = (left: number, top: number, width = 56, height = 36) =>
    ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;
  const viewport = { width: 1280, height: 800 };

  it('sits to the right of the thumbnail, centred on it, zooming from its centre', () => {
    expect(placePeekCard(rect(100, 300), 360, viewport)).toEqual({
      left: 168,
      top: 138,
      width: 440,
      originX: -40,
      originY: 180,
    });
  });

  it('flips to the left when there is no room on the right', () => {
    expect(placePeekCard(rect(1000, 300), 360, viewport).left).toBe(1000 - 12 - 440);
  });

  it('shifts up to stay inside the viewport', () => {
    expect(placePeekCard(rect(100, 760), 360, viewport).top).toBe(800 - 8 - 360);
  });
});

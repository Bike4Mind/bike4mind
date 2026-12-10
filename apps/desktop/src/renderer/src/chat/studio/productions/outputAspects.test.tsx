// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUDIO_OUTPUT_ASPECT_RATIOS } from '@bike4mind/common';
import { AspectButton, aspectTooltip, OUTPUT_ASPECT_INFO } from './outputAspects';

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

describe('outputAspects', () => {
  it('names every output ratio the timeline offers', () => {
    for (const ratio of STUDIO_OUTPUT_ASPECT_RATIOS) {
      expect(OUTPUT_ASPECT_INFO[ratio].name).toBeTruthy();
      expect(aspectTooltip(ratio)).toContain(OUTPUT_ASPECT_INFO[ratio].uses);
    }
    expect(aspectTooltip('16:9')).toBe('Landscape 16:9 - YouTube, TV');
  });

  it('shows only the shape, labels it, explains it on hover and still toggles', async () => {
    const onClick = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root?.render(
        <CssVarsProvider>
          <AspectButton ratio="9:16" selected={false} onClick={onClick} testId="toggle" />
        </CssVarsProvider>
      )
    );
    const button = find('toggle');
    expect(button?.textContent).toBe('');
    expect(button?.getAttribute('aria-label')).toBe('Vertical 9:16');
    expect(button?.getAttribute('aria-pressed')).toBe('false');
    const glyph = button?.querySelector('[data-testid="aspect-glyph-9x16"]');
    expect(Number(glyph?.getAttribute('data-height'))).toBeGreaterThan(Number(glyph?.getAttribute('data-width')));

    await act(async () => {
      button?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 200));
    });
    expect(document.body.textContent).toContain('Vertical 9:16 - Reels, TikTok, Shorts');

    await act(async () => button?.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

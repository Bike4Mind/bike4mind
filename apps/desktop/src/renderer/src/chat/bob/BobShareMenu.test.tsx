// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BobApi } from '@shared/bob';
import { BobShareMenu } from './BobShareMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const COMPARISON_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

async function mount(node: React.ReactNode) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root?.render(<CssVarsProvider>{node}</CssVarsProvider>));
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = () => act(async () => {});

describe('BobShareMenu on a comparison', () => {
  it('shows the not-finished refusal, then publishes once both sides are done', async () => {
    const line = 'This comparison is not finished yet. Share it once both sides are done.';
    const publishComparison = vi
      .fn<BobApi['publishComparison']>()
      .mockResolvedValueOnce({ ok: false, kind: 'refused', error: line })
      .mockResolvedValueOnce({
        ok: true,
        share: { url: 'https://app.example.com/p/u/u1/bob-compare-x', visibility: 'private', republished: false },
      });
    await mount(<BobShareMenu publish={() => publishComparison(COMPARISON_ID)} testId="bob-compare-share" />);
    await act(async () => byTestId('bob-compare-share-btn')?.click());
    await flush();
    expect(byTestId('bob-compare-share-refused')?.textContent).toBe(line);

    await act(async () => byTestId('bob-compare-share-btn')?.click());
    await flush();
    expect(publishComparison).toHaveBeenCalledTimes(2);
    expect(publishComparison).toHaveBeenCalledWith(COMPARISON_ID);
    expect(byTestId('bob-compare-share-refused')).toBeNull();
    expect(byTestId('bob-compare-share-visibility')?.textContent).toBe('Private');
    expect(byTestId('bob-compare-share-open')?.getAttribute('href')).toBe(
      'https://app.example.com/p/u/u1/bob-compare-x'
    );
  });

  it('shows the link to copy by hand when the clipboard refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn(async () => Promise.reject(new Error('denied'))) },
      configurable: true,
    });
    const publish = vi.fn(async () => ({
      ok: true as const,
      share: { url: 'https://app.example.com/p/u/u1/c', visibility: 'private' as const, republished: false },
    }));
    await mount(<BobShareMenu publish={publish} testId="bob-compare-share" />);
    await act(async () => byTestId('bob-compare-share-btn')?.click());
    await flush();
    await act(async () => byTestId('bob-compare-share-copy-btn')?.click());
    await flush();
    expect(byTestId('bob-compare-share-copied')).toBeNull();
    expect((byTestId('bob-compare-share-manual-link') as HTMLInputElement | null)?.value).toBe(
      'https://app.example.com/p/u/u1/c'
    );
  });

  it('opens its actions from a Share icon button', async () => {
    const publish = vi.fn(async () => ({
      ok: true as const,
      share: { url: 'https://app.example.com/p/u/u1/c', visibility: 'private' as const, republished: false },
    }));
    await mount(<BobShareMenu publish={publish} testId="bob-compare-share" />);
    const trigger = byTestId('bob-compare-share-trigger');
    expect(trigger?.getAttribute('aria-label')).toBe('Share');
    await act(async () => trigger?.click());
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');
    expect(byTestId('bob-compare-share-btn')?.textContent).toBe('Prepare web copy');
    expect(byTestId('bob-compare-share-copy-btn')).toBeNull();
  });
});

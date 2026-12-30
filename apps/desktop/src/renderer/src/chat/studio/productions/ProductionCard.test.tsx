// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductionCard } from './ProductionCard';
import type { ProductionMedia } from '@shared/productions';

// jsdom ships no matchMedia, and Joy's colour-scheme provider asks for one on mount.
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

const ID = 'c'.repeat(24);

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

async function mount(poster: ProductionMedia | null = null) {
  const onOpen = vi.fn();
  const onDelete = vi.fn();
  const api = { poster: vi.fn(async () => ({ ok: true as const, value: poster })) };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <ProductionCard
          api={api}
          item={{ id: ID, title: 'Launch', template: 'ad_campaign', updatedAt: '2026-11-20T10:00:00.000Z' }}
          typeLabel="Ad campaign"
          onOpen={onOpen}
          onDelete={onDelete}
        />
      </CssVarsProvider>
    )
  );
  return { onOpen, onDelete };
}

const el = (testId: string) => {
  const found = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};

describe('ProductionCard', () => {
  it('opens the production from the card, including its poster and title', async () => {
    const { onOpen, onDelete } = await mount();
    await act(async () => el(`studio-productions-poster-${ID}`).click());
    await act(async () => el(`studio-productions-row-${ID}`).querySelector<HTMLElement>('[title="Launch"]')?.click());
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('deletes without opening, from a button that is not nested in another', async () => {
    const { onOpen, onDelete } = await mount();
    const button = el(`studio-productions-delete-btn-${ID}`);
    expect(button.parentElement?.closest('button')).toBeNull();
    await act(async () => button.click());
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('shows the placeholder if the poster cannot be loaded', async () => {
    await mount({ url: 'b4m-test://fixture/poster.png', mimeType: 'image/png' });
    await act(async () => el(`studio-productions-poster-img-${ID}`).dispatchEvent(new Event('error')));
    expect(el(`studio-productions-poster-placeholder-${ID}`)).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });

  it('shows the placeholder when there is no poster', async () => {
    await mount();
    expect(el(`studio-productions-poster-placeholder-${ID}`)).toBeTruthy();
    expect(document.querySelector('img')).toBeNull();
  });
});

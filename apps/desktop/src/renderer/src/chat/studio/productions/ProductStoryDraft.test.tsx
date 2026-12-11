// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketingApi } from '@shared/marketing';
import type { ProductionDetail, ProductionsApi } from '@shared/productions';
import { ProductStoryDraft } from './ProductStoryDraft';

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
const FILE_VERTICAL = 'a'.repeat(24);
const FILE_WIDE = 'b'.repeat(24);
const POSTER_VERTICAL = 'd'.repeat(24);
const NOW = '2026-11-20T10:00:00.000Z';

const draft = (overrides: Partial<ProductionDetail> = {}): ProductionDetail => ({
  id: ID,
  title: 'Launch clip',
  template: 'product_story',
  updatedAt: NOW,
  durationMs: 18_000,
  outputs: [],
  videoTracks: [],
  otherClipCount: 0,
  brief: {},
  brandKit: { colors: [], productFileIds: [], characters: [] },
  review: { status: 'needs_review' },
  source: {
    kind: 'repo',
    product: 'acme-notes',
    prNumber: 42,
    angle: 'launch_clip',
    footage: 'real',
    runId: 'r'.repeat(24),
    costCredits: 12,
  },
  deliverables: [
    { kind: 'video', aspectRatio: '16:9', fileId: FILE_WIDE, durationMs: 18_000 },
    { kind: 'video', aspectRatio: '9:16', fileId: FILE_VERTICAL, posterFileId: POSTER_VERTICAL, durationMs: 18_000 },
  ],
  socialCopy: { x: 'Acme Notes now syncs.', linkedin: 'A longer note about syncing.' },
  ...overrides,
});

const fakeProductions = () => ({
  media: vi.fn(async (ref: { fileId: string }) => ({
    ok: true as const,
    value: { url: `b4m-media://${ref.fileId}`, mimeType: 'video/mp4' },
  })),
});

const fakeMarketing = (overrides: Partial<MarketingApi> = {}) =>
  ({
    redo: vi.fn(async () => ({ ok: true as const })),
    decide: vi.fn(async () => ({ ok: true as const, value: { folder: '/Users/test/Downloads/Acme Notes' } })),
    ...overrides,
  }) as unknown as MarketingApi & { redo: ReturnType<typeof vi.fn>; decide: ReturnType<typeof vi.fn> };

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined) },
  });
});

async function mount(
  detail: ProductionDetail,
  marketing?: MarketingApi,
  onDecided?: () => void,
  productions = fakeProductions()
) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () =>
    root?.render(
      <CssVarsProvider>
        <ProductStoryDraft
          detail={detail}
          productions={productions as unknown as Pick<ProductionsApi, 'media'>}
          marketing={marketing}
          onDecided={onDecided}
        />
      </CssVarsProvider>
    )
  );
  return productions;
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const el = (testId: string) => {
  const found = find(testId);
  if (!found) throw new Error(`no ${testId}`);
  return found;
};
const click = (testId: string) => act(async () => el(testId).click());
const typeNote = (value: string) =>
  act(async () => {
    const field = el('product-draft-note') as HTMLTextAreaElement;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });

describe('ProductStoryDraft', () => {
  it('plays both cuts and copies the X caption', async () => {
    await mount(draft());
    const vertical = el('product-draft-player-9x16') as HTMLVideoElement;
    const wide = el('product-draft-player-16x9') as HTMLVideoElement;
    expect(vertical.getAttribute('src')).toBe(`b4m-media://${FILE_VERTICAL}`);
    expect(vertical.getAttribute('poster')).toBe(`b4m-media://${POSTER_VERTICAL}`);
    expect(vertical.controls).toBe(true);
    expect(vertical.autoplay).toBe(false);
    expect(wide.getAttribute('src')).toBe(`b4m-media://${FILE_WIDE}`);
    expect(vertical.getAttribute('aria-label')).toBe('9:16 cut');
    expect(wide.getAttribute('aria-label')).toBe('16:9 cut');

    expect(find('product-draft-copy-instagram')).toBeNull();
    await click('product-draft-copy-x');
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Acme Notes now syncs.');
    expect(el('product-draft-copy-x').textContent).toBe('Copied');
  });

  it('keeps each cut inside its tile so the wide cut cannot overflow the card', async () => {
    await mount(draft());
    for (const aspect of ['9x16', '16x9']) {
      const tile = getComputedStyle(el(`product-draft-player-${aspect}-tile`));
      expect(tile.minWidth).toBe('0px');
      expect(tile.maxWidth).toBe('100%');
      const video = getComputedStyle(el(`product-draft-player-${aspect}`));
      expect(video.width).toBe('100%');
      expect(video.maxWidth).toBe('100%');
    }
    expect(getComputedStyle(el('product-draft-player-16x9')).aspectRatio).toMatch(/^16 ?\/ ?9$/);
  });

  it('shows a cut of another aspect after the 9:16 and 16:9 cuts', async () => {
    const square = 'a'.repeat(24);
    const base = draft();
    await mount(
      draft({
        deliverables: [{ kind: 'video', aspectRatio: '1:1', fileId: square, durationMs: 18_000 }, ...base.deliverables],
      })
    );

    const players = [...document.querySelectorAll('video')].map(video => video.getAttribute('aria-label'));
    expect(players).toEqual(['9:16 cut', '16:9 cut', '1:1 cut']);
    expect((el('product-draft-player-1x1') as HTMLVideoElement).getAttribute('src')).toBe(`b4m-media://${square}`);
  });

  it('shows a single image post as 1:1 and 4:5 image tiles, with no video', async () => {
    const [square, portrait] = ['e'.repeat(24), 'f'.repeat(24)];
    await mount(
      draft({
        source: { ...draft().source!, format: 'image' },
        deliverables: [
          { kind: 'image', aspectRatio: '4:5', fileId: portrait },
          { kind: 'image', aspectRatio: '1:1', fileId: square },
        ],
      })
    );

    expect(document.querySelectorAll('video')).toHaveLength(0);
    const tiles = [...document.querySelectorAll('[data-testid^="product-story-image-tile-"][data-testid$="-image"]')];
    expect(tiles.map(tile => tile.getAttribute('src'))).toEqual([`b4m-media://${square}`, `b4m-media://${portrait}`]);
    expect(el('product-story-image-tile-1x1-image').tagName).toBe('IMG');
    expect(el('product-draft-cuts').textContent).toContain('Image post');
    expect(el('product-draft-source').textContent).toContain('Image post');
  });

  it('shows carousel frames as a numbered strip in their order', async () => {
    const files = ['1', '2', '3'].map(digit => digit.repeat(24));
    await mount(
      draft({
        source: { ...draft().source!, format: 'carousel' },
        deliverables: [
          { kind: 'image', aspectRatio: '4:5', fileId: files[2]!, order: 2 },
          { kind: 'image', aspectRatio: '4:5', fileId: files[0]!, order: 0 },
          { kind: 'image', aspectRatio: '4:5', fileId: files[1]!, order: 1 },
        ],
      })
    );

    const strip = el('product-story-carousel');
    const images = [...strip.querySelectorAll('img')].map(image => image.getAttribute('src'));
    expect(images).toEqual(files.map(file => `b4m-media://${file}`));
    expect(el('product-story-carousel-frame-1').textContent).toContain('Frame 1 of 3');
    expect(el('product-story-carousel-frame-3').textContent).toContain('Frame 3 of 3');
    expect(find('product-story-image-tile-4x5')).toBeNull();
  });

  it('says images, not videos, when an image draft has no deliverables', async () => {
    await mount(draft({ source: { ...draft().source!, format: 'carousel' }, deliverables: [] }));
    expect(el('product-draft-empty').textContent).toBe('This draft has no finished images.');

    act(() => root?.unmount());
    host?.remove();
    await mount(draft({ deliverables: [] }));
    expect(el('product-draft-empty').textContent).toBe('This draft has no finished videos.');
  });

  it('shows an error, never throws, when the clipboard refuses', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async () => {
          throw new Error('denied');
        }),
      },
    });
    await mount(draft());
    await click('product-draft-copy-linkedin');
    expect(el('product-draft-copy-error').textContent).toContain('Could not copy');
    expect(el('product-draft-copy-linkedin').textContent).not.toBe('Copied');
  });

  it('shows the PR number as text with the angle and cost', async () => {
    await mount(draft());
    const source = el('product-draft-source');
    expect(source.textContent).toContain('PR #42');
    expect(source.textContent).toContain('launch clip');
    expect(source.textContent).toContain('12 credits');
    expect(source.querySelector('a')).toBeNull();
    expect(find('product-draft-rebuilt-chip')).toBeNull();
  });

  it('labels rebuilt footage', async () => {
    const base = draft();
    await mount(draft({ source: { ...base.source!, footage: 'rebuilt' } }));
    expect(el('product-draft-rebuilt-chip').textContent).toBe('Rebuilt footage - not the real app');
  });

  it('Redo needs a note and calls marketing.redo', async () => {
    const marketing = fakeMarketing();
    const onDecided = vi.fn();
    await mount(draft(), marketing, onDecided);
    expect((el('product-draft-redo') as HTMLButtonElement).disabled).toBe(true);
    await typeNote('  Show the sync screen first  ');
    expect((el('product-draft-redo') as HTMLButtonElement).disabled).toBe(false);
    await click('product-draft-redo');
    expect(marketing.redo).toHaveBeenCalledWith({ productionId: ID, note: 'Show the sync screen first' });
    expect(onDecided).toHaveBeenCalledTimes(1);
    expect(find('product-draft-decided')?.textContent).toContain('Redo started');
  });

  it('shows the refusal a redo returns and keeps the actions', async () => {
    const message = 'This draft has already been redone 3 times, the most allowed.';
    const marketing = fakeMarketing({ redo: vi.fn(async () => ({ ok: false as const, message })) });
    const onDecided = vi.fn();
    await mount(draft(), marketing, onDecided);
    await typeNote('Again');
    await click('product-draft-redo');
    expect(el('product-draft-action-error').textContent).toBe(message);
    expect(find('product-draft-actions')).not.toBeNull();
    expect(onDecided).not.toHaveBeenCalled();
  });

  it('Approve reports the folder it saved to', async () => {
    const marketing = fakeMarketing();
    const onDecided = vi.fn();
    await mount(draft(), marketing, onDecided);
    await click('product-draft-approve');
    expect(marketing.decide).toHaveBeenCalledWith({ productionId: ID, decision: 'approve' });
    expect(el('product-draft-folder').textContent).toBe('Saved to /Users/test/Downloads/Acme Notes');
    expect(find('product-draft-approve')).toBeNull();
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  it('Reject sends the optional note', async () => {
    const marketing = fakeMarketing({ decide: vi.fn(async () => ({ ok: true as const })) });
    await mount(draft(), marketing);
    await typeNote('Off brand');
    await click('product-draft-reject');
    expect(marketing.decide).toHaveBeenCalledWith({ productionId: ID, decision: 'reject', note: 'Off brand' });
    expect(find('product-draft-decided')?.textContent).toContain('Rejected');
  });

  it('shows a rejected decide as an error and a thrown invoke without crashing', async () => {
    const marketing = fakeMarketing({
      decide: vi.fn(async () => {
        throw new Error("Error invoking remote method 'marketing:decide': Error: No such draft.");
      }),
    });
    await mount(draft(), marketing);
    await click('product-draft-approve');
    expect(el('product-draft-action-error').textContent).toContain('No such draft');
  });

  it('shows no actions without the experiment', async () => {
    await mount(draft());
    expect(find('product-draft-approve')).toBeNull();
    expect(find('product-draft-redo')).toBeNull();
    expect(find('product-draft-reject')).toBeNull();
    expect(find('product-draft-note')).toBeNull();
    expect(find('product-draft-player-9x16')).not.toBeNull();
  });

  it('shows no actions on a draft that was already decided', async () => {
    await mount(draft({ review: { status: 'approved' } }), fakeMarketing());
    expect(find('product-draft-approve')).toBeNull();
  });
});

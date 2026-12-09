// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProductionDirectApi,
  ProductionDirectState,
  ProductionsApi,
  ProductionsResult,
} from '@shared/productions';
import { DirectButton } from './DirectButton';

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

const ID = 'a'.repeat(24);
const PHOTO = 'e'.repeat(24);
const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });

const state = (overrides: Partial<ProductionDirectState> = {}): ProductionDirectState => ({
  session: null,
  brief: '',
  template: 'ad_campaign',
  durationMs: 15_000,
  steps: {},
  pricing: { imageCredits: 10, videoModelIds: null, musicModelIds: null },
  ...overrides,
});

const library: Pick<ProductionsApi, 'libraryImages' | 'image'> = {
  libraryImages: vi.fn(async () => ok([{ id: PHOTO, fileName: 'shoe.png', createdAt: '2026-01-01T00:00:00Z' }])),
  image: vi.fn(async () => ok(null)),
};

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function api(initial: ProductionDirectState) {
  return {
    state: vi.fn(async () => ok(initial)),
    start: vi.fn(async () => ok({ sessionId: 'fresh', prompt: 'Direct this production: shoe' })),
  } satisfies ProductionDirectApi;
}

async function render(directApi: ProductionDirectApi, onDirected = vi.fn()) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <CssVarsProvider>
        <DirectButton productionId={ID} onDirected={onDirected} api={directApi} library={library} />
      </CssVarsProvider>
    );
  });
  return onDirected;
}

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function click(id: string) {
  await act(async () => {
    byTestId(id)?.click();
  });
}

function type(id: string, value: string) {
  const input = byTestId(id) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const checkbox = (key: string) => byTestId(`studio-production-direct-step-${key}-checkbox`) as HTMLInputElement;

describe('DirectButton', () => {
  it('starts a directed session from the brief, steps and product photo', async () => {
    const directApi = api(state({ brief: 'Saved brief' }));
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    expect((byTestId('studio-production-direct-brief-input') as HTMLTextAreaElement).value).toBe('Saved brief');
    type('studio-production-direct-brief-input', 'A shoe ad');
    await click('studio-production-direct-step-music-checkbox');
    await click('studio-production-direct-product-btn');
    await click(`production-library-picker-item-${PHOTO}`);
    await click('production-library-picker-add-btn');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({
      id: ID,
      brief: 'A shoe ad',
      steps: { music: false },
      productFileId: PHOTO,
    });
    expect(onDirected).toHaveBeenCalledWith('fresh', 'Direct this production: shoe');
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
  });

  it('shows the steps with the always-on ones locked, and the saved choices', async () => {
    await render(api(state({ steps: { voiceover: false } })));
    await click('studio-production-direct-btn');
    for (const key of ['storyboard', 'images', 'timeline']) {
      expect(checkbox(key).checked).toBe(true);
      expect(checkbox(key).disabled).toBe(true);
    }
    for (const key of ['clips', 'music', 'soundEffects', 'captions']) expect(checkbox(key).checked).toBe(true);
    expect(checkbox('voiceover').checked).toBe(false);
  });

  it('updates the estimate as steps are toggled', async () => {
    await render(api(state()));
    await click('studio-production-direct-btn');
    const estimate = () => byTestId('studio-production-direct-estimate')?.textContent ?? '';
    const before = estimate();
    expect(before).toMatch(/^Estimated cost: about [\d,]+ credits/);
    expect(document.body.textContent).toContain('Based on about 4 shots');
    await click('studio-production-direct-step-voiceover-checkbox');
    expect(estimate()).not.toBe(before);
  });

  it('marks a step with no usable model as unavailable', async () => {
    await render(api(state({ pricing: { imageCredits: 10, videoModelIds: [], musicModelIds: null } })));
    await click('studio-production-direct-btn');
    expect(checkbox('clips').checked).toBe(false);
    expect(checkbox('clips').disabled).toBe(true);
    expect(document.body.textContent).toContain('Not available on your account');
  });

  it('offers no product photo for a short film', async () => {
    await render(api(state({ template: 'short_film', durationMs: 60_000 })));
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-product')).toBeNull();
  });

  it('offers to continue a production that is already being directed', async () => {
    const directApi = api(state({ session: { sessionId: 'live', title: 'Direct: shoe' } }));
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-existing')?.textContent).toContain('Direct: shoe');
    await click('studio-production-direct-continue-btn');
    expect(onDirected).toHaveBeenCalledWith('live');
    expect(directApi.start).not.toHaveBeenCalled();
  });

  it('shows why a start failed and keeps the dialog open', async () => {
    const directApi = {
      state: vi.fn(async () => ok(state({ brief: 'x' }))),
      start: vi.fn(async () => ({ ok: false as const, error: { kind: 'failed' as const, message: 'Nope' } })),
    };
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-submit-btn');
    expect(byTestId('studio-production-direct-error')?.textContent).toBe('Nope');
    expect(onDirected).not.toHaveBeenCalled();
  });
});

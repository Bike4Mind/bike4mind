// @vitest-environment jsdom
import { act, type MutableRefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProductionDetail,
  ProductionDirectSave,
  ProductionDirectState,
  ProductionsResult,
} from '@shared/productions';
import { BriefPanel } from './BriefPanel';

vi.mock('./templateSamples', () => ({
  templateSample: (id: string) => ({ video: `${id}.mp4`, poster: `${id}.jpg` }),
}));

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

const production = (overrides: Partial<ProductionDetail> = {}) =>
  ({
    id: ID,
    template: 'ad_campaign',
    brief: { summary: 'A shoe ad' },
    brandKit: { colors: [], productFileIds: [], characters: [] },
    ...overrides,
  }) as unknown as ProductionDetail;

const directState = (overrides: Partial<ProductionDirectState> = {}): ProductionDirectState => ({
  session: null,
  brief: 'A shoe ad',
  template: 'ad_campaign',
  durationMs: 15_000,
  steps: {},
  pricing: { imageCredits: 10, videoModelIds: null, musicModelIds: null },
  local: {
    images: { available: true },
    clips: { available: true },
    voiceover: { available: true },
    music: { available: true },
    soundEffects: { available: true },
  },
  ...overrides,
});

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});

type FlushRef = MutableRefObject<(() => Promise<string | null>) | null>;

async function render({
  detail = production(),
  state = directState(),
  paused = false,
  flushRef,
}: {
  detail?: ProductionDetail;
  state?: ProductionDirectState;
  paused?: boolean;
  flushRef?: FlushRef;
} = {}) {
  const api = {
    updateBrief: vi.fn(async ({ brief }: { brief: ProductionDetail['brief'] }) => ok({ ...detail, brief })),
    image: vi.fn(async () => ok(null)),
    addContext: vi.fn(async () => ok(null)),
    clearLinkedFolder: vi.fn(async () => ok(null)),
    linkedFolder: vi.fn(async () => ok<string | null>(null)),
  };
  const directApi = {
    state: vi.fn(async () => ok(state)),
    start: vi.fn(),
    save: vi.fn(async (_request: ProductionDirectSave): Promise<ProductionsResult<null>> => ok(null)),
  };
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <CssVarsProvider>
        <BriefPanel
          api={api}
          directApi={directApi}
          detail={detail}
          onSaved={() => {}}
          paused={paused}
          {...(flushRef ? { flushRef } : {})}
        />
      </CssVarsProvider>
    )
  );
  return { api, directApi };
}

const el = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const click = (testId: string) => act(async () => el(testId)!.click());
const settle = () => act(async () => vi.advanceTimersByTimeAsync(2000));

function type(testId: string, value: string) {
  const input = el(testId) as HTMLTextAreaElement;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('BriefPanel', () => {
  it('shows the Direct fields in order, without a cost estimate or a Direct button', async () => {
    await render();
    const order = ['summary-input', 'product', 'source', 'steps'].map(id => el(`production-brief-${id}`)!);
    order.slice(1).forEach((element, index) => {
      expect(order[index]!.compareDocumentPosition(element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });
    expect(document.body.textContent).not.toContain('Estimated cost');
    expect(el('studio-production-direct-submit-btn')).toBeNull();
  });

  it('saves the brief, steps, source and voice as they change', async () => {
    const { api, directApi } = await render();
    type('production-brief-summary-input', 'A new idea');
    await settle();
    expect(api.updateBrief).toHaveBeenCalledWith({ id: ID, brief: { summary: 'A new idea' } });
    await click('production-brief-steps-toggle-btn');
    await click('production-brief-step-music-checkbox');
    expect(directApi.save).toHaveBeenLastCalledWith({ id: ID, steps: { music: false } });
    await click('production-brief-source-local-radio');
    expect(directApi.save).toHaveBeenLastCalledWith({
      id: ID,
      modes: { images: 'local', clips: 'local', voiceover: 'local', music: 'local', soundEffects: 'local' },
      steps: { music: false },
    });
    expect(el('production-brief-voice-select')).not.toBeNull();
    await click('production-brief-source-cloud-radio');
    expect(directApi.save).toHaveBeenLastCalledWith({ id: ID, modes: {}, steps: { music: false } });
  });

  it('shows the saved look and saves a change, with null for none', async () => {
    const { directApi } = await render({ state: directState({ look: 'cinematic' }) });
    expect(el('production-brief-look-cinematic')?.getAttribute('aria-pressed')).toBe('true');
    await click('production-brief-look-bold-type');
    expect(directApi.save).toHaveBeenLastCalledWith({ id: ID, look: 'bold-type' });
    await click('production-brief-look-none');
    expect(directApi.save).toHaveBeenLastCalledWith({ id: ID, look: null });
  });

  it('sends a pending edit when flushed', async () => {
    const flushRef: FlushRef = { current: null };
    const { api } = await render({ flushRef });
    type('production-brief-summary-input', 'Not yet saved');
    await act(async () => expect(await flushRef.current!()).toBeNull());
    expect(api.updateBrief).toHaveBeenCalledTimes(1);
  });

  it('flushes a reverted summary behind an in-flight autosave', async () => {
    const flushRef: FlushRef = { current: null };
    const { api } = await render({ flushRef });
    let finish: (result: ProductionsResult<ProductionDetail>) => void = () => undefined;
    api.updateBrief.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));

    type('production-brief-summary-input', 'Temporary idea');
    await settle();
    type('production-brief-summary-input', 'A shoe ad');

    await act(async () => {
      const flushed = flushRef.current!();
      finish(ok(production({ brief: { summary: 'Temporary idea' } })));
      expect(await flushed).toBeNull();
    });
    expect(api.updateBrief.mock.calls.map(([request]) => request.brief.summary)).toEqual([
      'Temporary idea',
      'A shoe ad',
    ]);
  });

  it('reports a refused save at the next flush even after another save succeeds', async () => {
    const flushRef: FlushRef = { current: null };
    const { directApi } = await render({ flushRef });
    directApi.save.mockResolvedValueOnce({ ok: false, error: { kind: 'failed', message: 'Refused' } });
    await click('production-brief-source-local-radio');
    await click('production-brief-steps-toggle-btn');
    await click('production-brief-step-music-checkbox');
    expect(directApi.save).toHaveBeenCalledTimes(2);
    expect(el('production-brief-direct-error')?.textContent).toBe('Refused');
    await act(async () => expect(await flushRef.current!()).toBe('Refused'));
    await act(async () => expect(await flushRef.current!()).toBeNull());
  });

  it('shows the saved product photo and removes it from the brief and the production', async () => {
    const detail = production({ brief: { summary: 'A shoe ad', productFileId: PHOTO } });
    const { api, directApi } = await render({ detail });
    await click(`production-brief-context-remove-${PHOTO}-btn`);
    await settle();
    expect(api.updateBrief).toHaveBeenCalledWith({ id: ID, brief: { summary: 'A shoe ad' } });
    expect(directApi.save).toHaveBeenCalledWith({ id: ID, removeProductId: PHOTO });
    const removal = directApi.save.mock.calls.findIndex(([request]) => request.removeProductId === PHOTO);
    expect(api.updateBrief.mock.invocationCallOrder[0]).toBeLessThan(directApi.save.mock.invocationCallOrder[removal]!);
  });

  it('keeps only the extra fields that hold a value', async () => {
    await render({ detail: production({ brief: { audience: 'Runners' } }) });
    expect(el('production-brief-audience-input')).not.toBeNull();
    expect(el('production-brief-callToAction-input')).toBeNull();
    expect(el('production-brief-tone-input')).toBeNull();
  });

  it('keeps Tone, and no product context, for a short film', async () => {
    await render({
      detail: production({ template: 'short_film' }),
      state: directState({ template: 'short_film', durationMs: 60_000 }),
    });
    expect(el('production-brief-tone-input')).not.toBeNull();
    expect(el('production-brief-product')).toBeNull();
  });

  it('locks every field while the director runs', async () => {
    await render({ paused: true });
    expect((el('production-brief-summary-input') as HTMLTextAreaElement).disabled).toBe(true);
    expect((el('production-brief-source-cloud-radio') as HTMLInputElement).disabled).toBe(true);
    expect((el('production-brief-context-add-btn') as HTMLButtonElement).disabled).toBe(true);
  });
});

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProductionDirectApi, ProductionDirectState, ProductionsResult } from '@shared/productions';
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
const ok = <T,>(value: T): ProductionsResult<T> => ({ ok: true, value });

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

function api(state: ProductionDirectState) {
  return {
    state: vi.fn(async () => ok(state)),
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
        <DirectButton productionId={ID} onDirected={onDirected} api={directApi} />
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

describe('DirectButton', () => {
  it('starts a directed session from the brief and hands its first turn to the chat view', async () => {
    const directApi = api({ session: null, brief: 'Saved brief' });
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    expect((byTestId('studio-production-direct-brief-input') as HTMLTextAreaElement).value).toBe('Saved brief');
    type('studio-production-direct-brief-input', 'A shoe ad');
    await click('studio-production-direct-submit-btn');
    expect(directApi.start).toHaveBeenCalledWith({ id: ID, brief: 'A shoe ad' });
    expect(onDirected).toHaveBeenCalledWith('fresh', 'Direct this production: shoe');
    expect(byTestId('studio-production-direct-dialog')).toBeNull();
  });

  it('offers to continue a production that is already being directed', async () => {
    const directApi = api({ session: { sessionId: 'live', title: 'Direct: shoe' }, brief: '' });
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    expect(byTestId('studio-production-direct-existing')?.textContent).toContain('Direct: shoe');
    await click('studio-production-direct-continue-btn');
    expect(onDirected).toHaveBeenCalledWith('live');
    expect(directApi.start).not.toHaveBeenCalled();
  });

  it('shows why a start failed and keeps the dialog open', async () => {
    const directApi = {
      state: vi.fn(async () => ok<ProductionDirectState>({ session: null, brief: 'x' })),
      start: vi.fn(async () => ({ ok: false as const, error: { kind: 'failed' as const, message: 'Nope' } })),
    };
    const onDirected = await render(directApi);
    await click('studio-production-direct-btn');
    await click('studio-production-direct-submit-btn');
    expect(byTestId('studio-production-direct-error')?.textContent).toBe('Nope');
    expect(onDirected).not.toHaveBeenCalled();
  });
});
